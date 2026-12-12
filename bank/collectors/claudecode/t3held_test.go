package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// t3Fixture is one Claude Code session (cc1) in projects/p, and a checkpoint file written from st.
func t3Fixture(t *testing.T, st func(path string) state) (projects, stateDir, path string) {
	dir := t.TempDir()
	projects = filepath.Join(dir, "projects")
	if err := os.MkdirAll(filepath.Join(projects, "p"), 0o700); err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(projects, "p", "cc1.jsonl")
	if err := os.WriteFile(path, []byte(`{"type":"user","sessionId":"cc1","message":{"role":"user","content":"hello there"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stateDir = filepath.Join(dir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(st(path))
	if err := os.WriteFile(filepath.Join(stateDir, "claude-code-state.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return projects, stateDir, path
}

// sentCount runs the collector dry (nothing saved) and counts the sessions it would send.
func sentCount(t *testing.T, projects, stateDir string, t3 map[string]*t3Thread) int {
	previewDir = t.TempDir()
	defer func() { previewDir = "" }()
	c := collectors("claude-code", projects, filepath.Join(filepath.Dir(projects), "codex"), stateDir, t3)[0]
	if err := run(c, Config{}, 0, true); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(previewDir)
	return len(entries)
}

var mapped = map[string]*t3Thread{"cc1": {Title: "Build", Project: "TensorBank"}}

// QC221-1: a session sent as a T3 thread's is held back when T3 no longer maps it (the database moved or removed), not
// sent again without its T3 project and tag; it goes once T3 maps it again, or when the owner allows reclassifying.
func TestT3SessionHeldWhenMappingDisappears(t *testing.T) {
	projects, stateDir, _ := t3Fixture(t, func(path string) state {
		// Sent before as a T3 thread's (1.4.12's mark; an older render, so due again).
		return state{Files: map[string]*fileState{path: {Size: 1, RecordID: "rec_x", Meta: "old", T3: true}}}
	})
	if n := sentCount(t, projects, stateDir, map[string]*t3Thread{}); n != 0 {
		t.Fatalf("a T3 session without its mapping was sent (%d)", n)
	}
	if n := sentCount(t, projects, stateDir, mapped); n != 1 {
		t.Fatalf("with T3's mapping back it should be sent, got %d", n)
	}
	reclassifyWithoutT3 = true
	defer func() { reclassifyWithoutT3 = false }()
	if n := sentCount(t, projects, stateDir, map[string]*t3Thread{}); n != 1 {
		t.Fatalf("the owner allowed reclassifying; it should be sent, got %d", n)
	}
}

// QC222-1: the hold goes by session, not file: the session moved (to archived_sessions, another folder) is still held.
func TestT3HoldFollowsAMovedSession(t *testing.T) {
	projects, stateDir, _ := t3Fixture(t, func(path string) state {
		old := filepath.Join(filepath.Dir(filepath.Dir(path)), "elsewhere", "cc1.jsonl")
		return state{Files: map[string]*fileState{old: {Size: 1, RecordID: "rec_x", Meta: "old", T3Known: true}}, T3Sessions: map[string]bool{"cc1": true}}
	})
	if n := sentCount(t, projects, stateDir, map[string]*t3Thread{}); n != 0 {
		t.Fatalf("a moved T3 session without its mapping was sent (%d)", n)
	}
	if n := sentCount(t, projects, stateDir, mapped); n != 1 {
		t.Fatalf("with T3's mapping it should be sent, got %d", n)
	}
}

// QC222-2: a checkpoint from before T3 was recorded is unknown, not "not T3": held while T3 doesn't map the session, unless
// its metadata shows it was sent without T3.
func TestLegacyCheckpointWithoutT3(t *testing.T) {
	legacy := func(meta string) func(string) state {
		return func(path string) state {
			return state{Files: map[string]*fileState{path: {Size: 1, RecordID: "rec_x", Meta: meta}}}
		}
	}
	// Its metadata isn't what a session without T3 had: it may have been a T3 thread's.
	projects, stateDir, _ := t3Fixture(t, legacy(metaDigest("Build\x00TensorBank\x00\x00render:11")))
	if n := sentCount(t, projects, stateDir, map[string]*t3Thread{}); n != 0 {
		t.Fatalf("a legacy session of unknown T3 affinity was sent without its mapping (%d)", n)
	}
	if n := sentCount(t, projects, stateDir, mapped); n != 1 {
		t.Fatalf("with T3's mapping it should be sent, got %d", n)
	}
	// Sent without T3 under an earlier rendering: known, and sent again (re-rendered) without it.
	projects, stateDir, _ = t3Fixture(t, legacy(metaDigest("\x00render:11")))
	if n := sentCount(t, projects, stateDir, map[string]*t3Thread{}); n != 1 {
		t.Fatalf("a legacy session sent without T3 should be sent, got %d", n)
	}
}

// QC223-1: pairing anew (a new destination clears what was delivered) keeps an unresolved legacy session's hold.
func TestNewDestinationKeepsLegacyHold(t *testing.T) {
	projects, stateDir, _ := t3Fixture(t, func(path string) state {
		return state{Destination: "ssh:old-bank", Files: map[string]*fileState{path: {Size: 1, RecordID: "rec_x", Meta: metaDigest("Build\x00TensorBank\x00\x00render:11")}}}
	})
	if n := sentCount(t, projects, stateDir, map[string]*t3Thread{}); n != 0 {
		t.Fatalf("after a new destination a legacy session of unknown T3 affinity was sent (%d)", n)
	}
}

// QC223-2: a T3 session is recorded as such before it is sent: a send whose answer is lost still leaves the hold.
func TestT3MarkedBeforeSending(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "cc1.jsonl")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(file)
	statePath := filepath.Join(dir, "state.json")
	st := &state{Files: map[string]*fileState{}}
	cfg := Config{SSHExe: filepath.Join(dir, "no-such-ssh"), Target: "nobody@nowhere"}
	sent := 0
	if err := sendBatch("claude-code", cfg, st, statePath, []pending{{path: file, info: info, id: "cc1", t3: true, line: []byte("{}")}}, &sent); err == nil {
		t.Fatal("the send should have failed")
	}
	if st, err := loadState(statePath); err != nil || !st.T3Sessions["cc1"] {
		t.Fatal("the T3 session wasn't recorded before sending")
	}
}

// QC223-3: once folded in, an old path's checkpoint no longer decides: a session the owner reclassified stays released.
func TestReclassifiedSessionStaysReleased(t *testing.T) {
	c := collectors("claude-code", t.TempDir(), t.TempDir(), t.TempDir(), map[string]*t3Thread{})[0]
	st := &state{Files: map[string]*fileState{"/old/cc1.jsonl": {RecordID: "rec_x", Meta: "x", T3: true}}}
	if !resolveT3(c, st) || !st.T3Sessions["cc1"] || st.Files["/old/cc1.jsonl"].T3 || !st.Files["/old/cc1.jsonl"].T3Known {
		t.Fatalf("1.4.12's mark not folded in: %+v %+v", st.T3Sessions, st.Files["/old/cc1.jsonl"])
	}
	delete(st.T3Sessions, "cc1") // sent with -reclassify-without-t3
	resolveT3(c, st)
	if st.T3Sessions["cc1"] || st.T3Unknown["cc1"] || t3Held(st, "cc1", false) {
		t.Fatal("an old checkpoint brought the hold back")
	}
}

// QC224-1: a checkpoint file that isn't one stops the run: nothing is sent and the file is left as it was (starting
// afresh would drop the T3 holds and send those sessions reclassified).
func TestDamagedCheckpointStopsTheRun(t *testing.T) {
	projects, stateDir, _ := t3Fixture(t, func(string) state { return state{} })
	p := filepath.Join(stateDir, "claude-code-state.json")
	damaged := []byte(`{"files": {"x": {"size": 1}}, "t3_sessions": {"cc1": tru`)
	if err := os.WriteFile(p, damaged, 0o600); err != nil {
		t.Fatal(err)
	}
	c := collectors("claude-code", projects, filepath.Join(filepath.Dir(projects), "codex"), stateDir, map[string]*t3Thread{})[0]
	if err := run(c, Config{}, 0, false); err == nil {
		t.Fatal("a damaged checkpoint should stop the run")
	}
	if raw, _ := os.ReadFile(p); string(raw) != string(damaged) {
		t.Fatal("the damaged checkpoint was overwritten")
	}
	if _, err := loadState(filepath.Join(stateDir, "none.json")); err != nil {
		t.Fatalf("a checkpoint not written yet is empty state: %v", err)
	}
}

// QC224-2: a legacy Codex checkpoint with its metadata in plain text (hashed by migrateMeta) is recognized as sent
// without T3 once hashed, and stays collectable.
func TestPlainLegacyCodexCheckpointNotHeld(t *testing.T) {
	dir := t.TempDir()
	codexHome := filepath.Join(dir, "codex")
	id := "01a14201-208d-7641-94f0-2755a212cf86"
	rollout := filepath.Join(codexHome, "archived_sessions", "rollout-2026-10-15T23-58-52-"+id+".jsonl")
	if err := os.MkdirAll(filepath.Dir(rollout), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rollout, []byte(codexSample), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexHome, "session_index.jsonl"), []byte(`{"id":"`+id+`","thread_name":"Plain session"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(dir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(state{Files: map[string]*fileState{rollout: {Size: 1, RecordID: "rec_x", Meta: "Plain session\x00"}}})
	if err := os.WriteFile(filepath.Join(stateDir, "codex-state.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	previewDir = t.TempDir()
	defer func() { previewDir = "" }()
	c := collectors("codex", filepath.Join(dir, "projects"), codexHome, stateDir, map[string]*t3Thread{})[0]
	if err := run(c, Config{}, 0, true); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(previewDir); len(entries) != 1 {
		t.Fatalf("a legacy plain-text checkpoint of a session sent without T3 was held (%d sent)", len(entries))
	}
}

// QC225-1: only a checkpoint is read as one: null, an empty or unrelated object, or a null entry is refused.
func TestDecodeStateStrict(t *testing.T) {
	for _, bad := range []string{`null`, `{}`, `{"other": 1}`, `{"files": null}`, `{"files": []}`, `{"files": {"x": null}}`, `{"files": {"x": 3}}`} {
		if _, err := decodeState([]byte(bad)); err == nil {
			t.Errorf("%s read as a checkpoint", bad)
		}
	}
	for _, good := range []string{`{"files": {}}`, `{"files": {"x": {"size": 1}}, "destination": "ssh:a", "t3_sessions": {"cc1": true}}`} {
		if st, err := decodeState([]byte(good)); err != nil || st.Files == nil {
			t.Errorf("%s refused: %v", good, err)
		}
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "claude-code-state.json"), []byte(`null`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := adoptLegacyCheckpoints(dir, "ssh:a"); err == nil {
		t.Fatal("pairing took null as a checkpoint")
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, "claude-code-state.json")); string(raw) != `null` {
		t.Fatal("pairing overwrote a file that isn't a checkpoint")
	}
}

// QC226-2: a checkpoint that isn't one stops pairing before the code is sent (no code spent, no device enrolled), and
// nothing is written.
func TestPairingChecksCheckpointsFirst(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++; w.WriteHeader(http.StatusCreated) }))
	defer srv.Close()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "codex-state.json"), []byte(`null`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(dir, "collector.json")
	if code := pairMain([]string{"--server", srv.URL, "--code", "AAAA-BBBB-CCCC", "--config", cfgPath, "--state-dir", dir}); code != 1 {
		t.Fatalf("pairing should stop, got %d", code)
	}
	if calls != 0 {
		t.Fatalf("the pairing code was sent (%d requests)", calls)
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, "codex-state.json")); string(raw) != `null` {
		t.Fatal("the checkpoint was changed")
	}
	if _, err := os.Stat(cfgPath); !os.IsNotExist(err) {
		t.Fatal("settings were written")
	}
}
