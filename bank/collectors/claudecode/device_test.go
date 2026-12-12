package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCheckServerURL(t *testing.T) {
	for _, ok := range []string{"http://100.101.1.2:7412", "http://bank.tail1234.ts.net:7412", "https://bank.example.com", "http://127.0.0.1:7412"} {
		if _, err := checkServerURL(ok); err != nil {
			t.Fatalf("%s refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"http://203.0.113.9:7412", "ftp://100.64.0.1", "not a url"} {
		if _, err := checkServerURL(bad); err == nil {
			t.Fatalf("%s accepted", bad)
		}
	}
}

// Pairing stores the token sealed and switches to device mode; due and send then go to the device listener with it.
func TestDevicePairAndSend(t *testing.T) {
	const token = "tbdv_" + "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"
	var sent string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/device/v1/pair":
			var b struct{ Code string }
			_ = json.NewDecoder(r.Body).Decode(&b)
			if b.Code != "ABCD-EFGH-JKMN" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"device_id":"dev_x","name":"Office PC","token":"` + token + `"}`))
		case r.Header.Get("Authorization") != "Bearer "+token:
			w.WriteHeader(http.StatusUnauthorized)
		case r.URL.Path == "/device/v1/due":
			_, _ = w.Write([]byte(`{"due":true}`))
		case r.URL.Path == "/device/v1/ingest":
			b, _ := io.ReadAll(r.Body)
			sent = string(b)
			_, _ = w.Write([]byte(`{"line":1,"status":"created","record_id":"rec_x"}` + "\n"))
		}
	}))
	defer srv.Close()
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "collector.json")
	tokenFile := filepath.Join(dir, "device.token")
	raw, _ := json.Marshal(Config{DeviceTokenFile: tokenFile})
	_ = os.WriteFile(cfgPath, raw, 0o600)
	if code := pairMain([]string{"--server", srv.URL, "--code", "ABCD-EFGH-JKMN", "--config", cfgPath, "--state-dir", dir}); code != 0 {
		t.Fatalf("pair exited %d", code)
	}
	var cfg Config
	raw, _ = os.ReadFile(cfgPath)
	_ = json.Unmarshal(raw, &cfg)
	if !cfg.device() || cfg.ServerURL != srv.URL {
		t.Fatalf("config not switched: %+v", cfg)
	}
	if !due("codex", cfg) {
		t.Fatal("not due")
	}
	res, err := send("codex", cfg, []pending{{line: []byte(`{"source":"codex"}`)}})
	if err != nil || res[1].Status != "created" || !strings.Contains(sent, `"source":"codex"`) {
		t.Fatalf("send: %v %+v %q", err, res, sent)
	}
	// A wrong code is refused and changes nothing.
	if code := pairMain([]string{"--server", srv.URL, "--code", "WRONG-CODE", "--config", cfgPath, "--state-dir", dir}); code == 0 {
		t.Fatal("bad code paired")
	}
	if b, _ := os.ReadFile(cfg.DeviceTokenFile); !bytes.Contains(b, []byte("tbdv_")) || filepath.Dir(cfg.DeviceTokenFile) != dir {
		t.Fatal("token changed")
	}
	// Pairing waits for a running collection (it holds the lock).
	unlock, _ := lockRun(filepath.Join(dir, "collector.lock"))
	if code := pairMain([]string{"--server", srv.URL, "--code", "ABCD-EFGH-JKMN", "--config", cfgPath, "--state-dir", dir}); code == 0 {
		t.Fatal("paired during a run")
	}
	unlock()
}

// QC102-14: a complete manifest naming no records is sent as "refs":[] (an omitted list wouldn't clear an overflow).
func TestEmptyCompleteManifestIsSent(t *testing.T) {
	p := filepath.Join(t.TempDir(), "s.jsonl")
	if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	out, err := sessionItem("codex", &Session{ID: "s1", Title: "T", Body: "B", RefsComplete: true}, nil, p, info, nil)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(bytes.TrimSpace(out), &m); err != nil {
		t.Fatal(err)
	}
	if string(m["refs"]) != "[]" || string(m["refs_complete"]) != "true" {
		t.Fatalf("refs=%s refs_complete=%s", m["refs"], m["refs_complete"])
	}
}

// QC109-4: the collector's folder (token, checkpoints, log) is absolute whatever the working directory.
func TestAppDataDirAbsolute(t *testing.T) {
	t.Setenv("LOCALAPPDATA", "")
	if d := appDataDir(); !filepath.IsAbs(d) {
		t.Fatalf("relative: %q", d)
	}
	if p := tokenPath(Config{}); !filepath.IsAbs(p) {
		t.Fatalf("relative token path: %q", p)
	}
}

// QC355-3: on Linux and macOS the package's settings folder (TB_STATE) is the collector's folder for every command,
// pairing included; a relative one is ignored.
func TestAppDataDirFollowsTBState(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("TB_STATE is the Unix package's")
	}
	dir := t.TempDir()
	t.Setenv("TB_STATE", dir)
	if d := appDataDir(); d != dir {
		t.Fatalf("appDataDir = %q, want %q", d, dir)
	}
	t.Setenv("TB_STATE", "relative/dir")
	if d := appDataDir(); d == "relative/dir" || !filepath.IsAbs(d) {
		t.Fatalf("relative TB_STATE used: %q", d)
	}
}

// QC114-2: device traffic never goes through an environment proxy.
func TestDeviceClientIgnoresProxy(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://proxy.example:3128")
	tr, ok := deviceClient.Transport.(*http.Transport)
	if !ok || tr.Proxy != nil {
		t.Fatal("device client would use a proxy")
	}
}

// QC120-1: sessions allowed back in (listed with the due answer) are sent again though unchanged.
func TestApplyReleased(t *testing.T) {
	st := &state{Files: map[string]*fileState{
		"a": {RecordID: "rec_a"},
		"b": {Deleted: true, DeletedID: "rec_b"},
		"c": {RecordID: "rec_c"},
	}}
	if n := applyReleased(st, map[string]bool{"rec_a": true, "rec_b": true}); n != 2 {
		t.Fatalf("reset %d", n)
	}
	if st.Files["a"].RecordID != "" || st.Files["b"].Deleted || st.Files["c"].RecordID != "rec_c" {
		t.Fatal("wrong checkpoints reset")
	}
}

// QC127-3: a new destination (pairing, another bank) delivers every checkpointed session again; legacy state adopts it.
func TestRebind(t *testing.T) {
	st := &state{Files: map[string]*fileState{"a": {RecordID: "rec_a"}}}
	if n := rebind(st, "ssh:bank"); n != 0 || st.Files["a"].RecordID != "rec_a" {
		t.Fatal("legacy state should adopt the destination")
	}
	if n := rebind(st, "device:http://100.64.0.1:7412#ab"); n != 1 || st.Files["a"].RecordID != "" {
		t.Fatal("new destination should reset checkpoints")
	}
}

// QC128-1: an adopted destination is saved, so a later change (after a reload) replays the sessions.
func TestRebindPersists(t *testing.T) {
	p := filepath.Join(t.TempDir(), "state.json")
	st := &state{Files: map[string]*fileState{"a": {RecordID: "rec_a"}}}
	rebind(st, "ssh:bank")
	if err := saveState(p, st); err != nil {
		t.Fatal(err)
	}
	again, err := loadState(p)
	if err != nil {
		t.Fatal(err)
	}
	if n := rebind(again, "device:http://100.64.0.1:7412#cd"); n != 1 {
		t.Fatalf("after reload, a new destination should replay; reset %d", n)
	}
}

// QC129-3: pairing before a legacy checkpoint adopted its destination still delivers everything to the new bank.
func TestPairAdoptsLegacyCheckpoints(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "codex-state.json")
	if err := saveState(p, &state{Files: map[string]*fileState{"a": {RecordID: "rec_a"}}}); err != nil {
		t.Fatal(err)
	}
	if err := adoptLegacyCheckpoints(dir, "ssh:old-bank"); err != nil {
		t.Fatal(err)
	}
	st, err := loadState(p)
	if err != nil {
		t.Fatal(err)
	}
	if n := rebind(st, "device:http://100.64.0.1:7412#ef"); n != 1 {
		t.Fatalf("legacy checkpoints should replay after pairing; reset %d", n)
	}
}

// QC130-1: a checkpoint that can't be saved stops pairing before anything changes.
func TestAdoptLegacyCheckpointsFails(t *testing.T) {
	dir := t.TempDir()
	// A directory where the checkpoint file would be replaced: saving fails.
	p := filepath.Join(dir, "claude-code-state.json")
	if err := os.WriteFile(p, []byte(`{"files":{"a":{"record_id":"rec_a"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(p+".tmp", 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p+".tmp", "x"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := adoptLegacyCheckpoints(dir, "ssh:old"); err == nil {
		t.Fatal("expected an error")
	}
}

// QC131-1: an unreadable or malformed checkpoint stops pairing; it is left as it was.
func TestAdoptLegacyCheckpointsMalformed(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "codex-state.json")
	if err := os.WriteFile(p, []byte(`{"files": {"a": `), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := adoptLegacyCheckpoints(dir, "ssh:old"); err == nil {
		t.Fatal("expected an error")
	}
	if b, _ := os.ReadFile(p); string(b) != `{"files": {"a": ` {
		t.Fatal("checkpoint replaced")
	}
}

// QC132-3: device requests never follow a redirect (the token and transcript stay with the configured server).
func TestDeviceClientNoRedirects(t *testing.T) {
	var hops int
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hops++ }))
	defer target.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/steal", http.StatusTemporaryRedirect)
	}))
	defer srv.Close()
	resp, err := deviceClient.Post(srv.URL+"/device/v1/ingest", "text/plain", strings.NewReader("transcript"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if hops != 0 || resp.StatusCode != http.StatusTemporaryRedirect {
		t.Fatalf("followed a redirect (hops %d, status %d)", hops, resp.StatusCode)
	}
}

// QC138-3: pairing never replaces settings it can't read.
func TestPairRefusesUnreadableConfig(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "collector.json")
	if err := os.WriteFile(cfgPath, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if code := pairMain([]string{"--server", "http://127.0.0.1:1", "--code", "ABCD-EFGH-JKMN", "--config", cfgPath, "--state-dir", dir}); code == 0 {
		t.Fatal("paired over unreadable settings")
	}
	if b, _ := os.ReadFile(cfgPath); string(b) != "{not json" {
		t.Fatal("settings replaced")
	}
}
