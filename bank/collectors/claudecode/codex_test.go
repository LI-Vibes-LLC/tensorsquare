package main

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const codexSample = `{"timestamp":"2026-10-15T23:58:52.561Z","type":"session_meta","payload":{"id":"01a14201-208d-7641-94f0-2755a212cf86","timestamp":"2026-10-15T23:58:52.561Z","cwd":"C:\\Work\\Orbit","originator":"codex_work_desktop","thread_source":"user","source":"vscode","base_instructions":{"text":"You are Codex."}}}
{"timestamp":"2026-10-15T23:58:53.000Z","type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"<permissions instructions>sandboxed</permissions instructions>"}]}}
{"timestamp":"2026-10-15T23:58:53.100Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\n<cwd>C:\\Work\\Orbit</cwd>\n</environment_context>"}]}}
{"timestamp":"2026-10-15T23:58:53.200Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<external_codex_apps_open_page>{\"page_id\":null}</external_codex_apps_open_page>"},{"type":"input_text","text":"Please check the build and fix the failing test"}]}}
{"timestamp":"2026-10-15T23:58:54.000Z","type":"response_item","payload":{"type":"reasoning","summary":[],"encrypted_content":"gAAAAsecretreasoning"}}
{"timestamp":"2026-10-15T23:58:55.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"I will run the tests first."}],"phase":"commentary"}}
{"timestamp":"2026-10-15T23:58:56.000Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","namespace":"shell","arguments":"{\"cmd\":\"pnpm test\",\"password\":\"hunter2-mixed99\"}","call_id":"c1"}}
{"timestamp":"2026-10-15T23:58:57.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"1 failing test\nexpected 2 got 3"}}
{"timestamp":"2026-10-15T23:58:58.000Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","input":"text(await tools.exec_command({cmd:\"ls\"}))","call_id":"c2"}}
{"timestamp":"2026-10-15T23:58:59.000Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c2","output":[{"type":"input_text","text":"Script completed\nREADME.md"}]}}
{"timestamp":"2026-10-15T23:59:00.000Z","type":"compacted","payload":{"message":"","replacement_history":[{"type":"message","role":"user","content":[{"type":"input_text","text":"OLD HISTORY"}]}]}}
{"timestamp":"2026-10-15T23:59:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<send_user_message_question_reply>[{\"answer\":\"Yes, go ahead\"}]</send_user_message_question_reply>"},{"type":"input_image","image_url":"data:image/png;base64,AAAA"}]}}
{"timestamp":"2026-10-15T23:59:02.000Z","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"Done"}}
{"timestamp":"2026-10-15T23:59:03.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":{"type":"output_text","text":"Fixed the off-by-one; all tests pass."}}}
`

func TestParseCodex(t *testing.T) {
	s, err := ParseCodex(strings.NewReader(codexSample), "file-id", codexNames{})
	if err != nil {
		t.Fatal(err)
	}
	if s.Skip || s.ID != "01a14201-208d-7641-94f0-2755a212cf86" || s.Project != "Orbit" {
		t.Fatalf("meta: skip=%v id=%s project=%q", s.Skip, s.ID, s.Project)
	}
	if s.Title != "Please check the build and fix the failing test" {
		t.Errorf("title = %q", s.Title)
	}
	if s.Messages != 4 {
		t.Errorf("messages = %d", s.Messages)
	}
	for _, want := range []string{"### You · 2026-10-15 23:58 UTC", "### Codex", "I will run the tests first.", "**Tool: shell.exec_command**", "> Result: 1 failing test", "**Tool: exec**", "README.md", "*(answered)*", "Yes, go ahead", "*[image]*", "Fixed the off-by-one"} {
		if !strings.Contains(s.Body, want) {
			t.Errorf("body lacks %q:\n%s", want, s.Body)
		}
	}
	for _, not := range []string{"environment_context", "C:\\Work\\Orbit</cwd>", "page_id", "permissions", "sandboxed", "secretreasoning", "OLD HISTORY", "hunter2", "Done\n"} {
		if strings.Contains(s.Body, not) {
			t.Errorf("body contains %q:\n%s", not, s.Body)
		}
	}
	if s.Redactions < 1 {
		t.Errorf("redactions = %d", s.Redactions)
	}
	if !s.Started.Equal(time.Date(2026, 10, 15, 23, 58, 52, 561e6, time.UTC)) {
		t.Errorf("started = %v", s.Started)
	}
}

func TestCodexNamesAndSubagents(t *testing.T) {
	id := "01a14201-208d-7641-94f0-2755a212cf86"
	named, _ := ParseCodex(strings.NewReader(codexSample), "x", codexNames{index: map[string]string{id: "Fix the build"}})
	if named.Title != "Fix the build" {
		t.Errorf("index name not used: %q", named.Title)
	}
	t3 := map[string]*t3Thread{id: {Title: "Orbit test fix", Project: "Orbit App", Branch: "fix/tests"}}
	viaT3, _ := ParseCodex(strings.NewReader(codexSample), "x", codexNames{index: map[string]string{id: "Fix the build"}, t3: t3})
	if viaT3.Title != "Orbit test fix" || viaT3.Project != "Orbit App" || viaT3.Branch != "fix/tests" || !strings.Contains(viaT3.Body, "in T3 Code") {
		t.Errorf("T3 thread not applied: %q %q %q", viaT3.Title, viaT3.Project, viaT3.Branch)
	}
	for _, meta := range []string{
		`{"type":"session_meta","payload":{"id":"a","parent_thread_id":"b","source":"vscode"}}`,
		`{"type":"session_meta","payload":{"id":"a","source":{"subagent":{"other":"guardian"}}}}`,
		`{"type":"session_meta","payload":{"id":"a","thread_source":"guardian_review"}}`,
	} {
		s, err := ParseCodex(strings.NewReader(meta+"\n"+`{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"review this"}]}}`+"\n"), "a", codexNames{})
		if err != nil || !s.Skip {
			t.Errorf("sub-agent session not skipped: %s", meta)
		}
	}
}

func TestCodexIndexAndFiles(t *testing.T) {
	home := t.TempDir()
	day := filepath.Join(home, "sessions", "2026", "10", "15")
	if err := os.MkdirAll(day, 0o755); err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(day, "rollout-2026-10-15T19-58-52-01a14201-208d-7641-94f0-2755a212cf86.jsonl")
	if err := os.WriteFile(f, []byte(codexSample), 0o644); err != nil {
		t.Fatal(err)
	}
	idx := `{"id":"01a14201-208d-7641-94f0-2755a212cf86","thread_name":"First name","updated_at":"x"}
{"id":"01a14201-208d-7641-94f0-2755a212cf86","thread_name":"Renamed","updated_at":"y"}
`
	if err := os.WriteFile(filepath.Join(home, "session_index.jsonl"), []byte(idx), 0o644); err != nil {
		t.Fatal(err)
	}
	files, err := codexSessions(home)
	if err != nil || len(files) != 1 || codexFileID(files[0]) != "01a14201-208d-7641-94f0-2755a212cf86" {
		t.Fatalf("files = %v, %v", files, err)
	}
	if got := codexIndex(home)["01a14201-208d-7641-94f0-2755a212cf86"]; got != "Renamed" {
		t.Errorf("index = %q", got)
	}
	if none, err := codexSessions(filepath.Join(home, "missing")); err != nil || len(none) != 0 {
		t.Errorf("missing Codex home: %v %v", none, err)
	}
	info, _ := os.Stat(f)
	line, err := renderCodex(f, info, codexNames{index: codexIndex(home)})
	if err != nil || !strings.Contains(string(line), `"source":"codex"`) || !strings.Contains(string(line), `"title":"Renamed"`) {
		t.Errorf("render: %v %s", err, line)
	}
}

func TestLoadT3(t *testing.T) {
	path := filepath.Join(t.TempDir(), "statev2.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL)`,
		`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL)`,
		`CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL)`,
		`CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, resume_cursor_json TEXT)`,
		`CREATE TABLE auth_sessions (id TEXT, token TEXT)`,
		`INSERT INTO projection_projects VALUES ('p1', 'TensorBank')`,
		`INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'p1', 'Build the memory bank', NULL, '{"branch":"main"}')`,
		`INSERT INTO orchestration_v2_projection_threads VALUES ('t2', 'p1', 'Codex review', NULL, '{"branch":null}')`,
		`INSERT INTO orchestration_v2_projection_threads VALUES ('t3', 'p1', 'Gone', '2026-10-20', '{}')`,
		`INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt1', 't1', '{"nativeThreadRef":{"driver":"claudeAgent","nativeId":"claude-session-1"}}')`,
		`INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt3', 't3', '{"nativeThreadRef":{"nativeId":"claude-session-3"}}')`,
		`INSERT INTO provider_session_runtime VALUES ('t2', '{"threadId":"codex-thread-2"}')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	db.Close()
	before, _ := os.Stat(path)
	m, err := loadT3(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := m["claude-session-1"]; got == nil || got.Title != "Build the memory bank" || got.Project != "TensorBank" || got.Branch != "main" {
		t.Errorf("claude session: %+v", got)
	}
	if got := m["codex-thread-2"]; got == nil || got.Title != "Codex review" || got.Branch != "" {
		t.Errorf("codex thread: %+v", got)
	}
	// A deleted thread keeps classifying its session (still on disk, still collected): same project and tag as before.
	if got := m["claude-session-3"]; got == nil || got.Title != "Gone" || got.Project != "TensorBank" {
		t.Errorf("deleted thread's session: %+v", got)
	}
	if m["t2"] != nil {
		t.Errorf("a thread's own id mapped: %v", m)
	}
	after, _ := os.Stat(path)
	if !after.ModTime().Equal(before.ModTime()) || after.Size() != before.Size() {
		t.Errorf("the T3 database was written to")
	}
	if none, err := loadT3(filepath.Join(t.TempDir(), "missing.sqlite")); err != nil || len(none) != 0 {
		t.Errorf("missing T3 database: %v %v", none, err)
	}
}

func TestCodexAnswerRedactedBeforeShortening(t *testing.T) {
	// A token that straddles the 600-character cut of an answer.
	token := "ghp_" + strings.Repeat("A1b2C3d4E5", 4)[:36]
	answer := strings.Repeat("x", codexAnswerMax-10) + " " + token + " tail"
	line := `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<send_user_message_question_reply>` + answer + `</send_user_message_question_reply>"}]}}`
	s, err := ParseCodex(strings.NewReader(line+"\n"), "id", codexNames{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(s.Body, "ghp_") || strings.Contains(s.Body, token[:12]) {
		t.Errorf("token fragment survived the cut:\n%s", s.Body[len(s.Body)-200:])
	}
	if s.Redactions < 1 {
		t.Errorf("redactions = %d", s.Redactions)
	}
}

func TestCheckpointKeepsOnlyAMetadataHash(t *testing.T) {
	secret := "Fix sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd"
	d := metaDigest(secret)
	if d == secret || strings.Contains(d, "sk-proj") || len(d) != 32 {
		t.Errorf("metaDigest(%q) = %q", secret, d)
	}
	if metaDigest(secret) != d || metaDigest(secret+"x") == d {
		t.Error("digest not stable or not distinct")
	}
	if metaDigest("") != "" {
		t.Error("empty metadata should stay empty")
	}
	// An older checkpoint's plain metadata is hashed on load, for every entry, to the same digest.
	st := &state{Files: map[string]*fileState{"gone.jsonl": {Meta: secret}, "kept.jsonl": {Meta: d}}}
	if !migrateMeta(st) || st.Files["gone.jsonl"].Meta != d || st.Files["kept.jsonl"].Meta != d {
		t.Errorf("legacy metadata not migrated: %+v", st.Files)
	}
	if migrateMeta(st) {
		t.Error("migrating twice changed something")
	}
}

func TestOneRunAtATime(t *testing.T) {
	path := filepath.Join(t.TempDir(), "collector.lock")
	unlock, err := lockRun(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockRun(path); err == nil {
		t.Fatal("a second run took the lock")
	}
	unlock()
	again, err := lockRun(path)
	if err != nil {
		t.Fatal("lock not released:", err)
	}
	again()
	// A file left by a run that died (or by an older collector) holds no lock: it is taken.
	if err := os.WriteFile(path, []byte("1 old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if unlock, err := lockRun(path); err != nil {
		t.Fatal("left-over lock file not taken:", err)
	} else {
		unlock()
	}
	// Many at once: exactly one holds it.
	results := make(chan func(), 8)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if u, err := lockRun(path); err == nil {
				results <- u
			}
		}()
	}
	wg.Wait()
	close(results)
	held := 0
	for u := range results {
		held++
		defer u()
	}
	if held != 1 {
		t.Fatalf("%d runs held the lock at once", held)
	}
}

func TestClaudeSessionTakesT3Thread(t *testing.T) {
	line := `{"type":"user","sessionId":"claude-session-1","cwd":"C:\\x\\TensorBank","message":{"role":"user","content":"Build it"}}`
	s, err := ParseTranscriptWith(strings.NewReader(line+"\n"), "claude-session-1", map[string]*t3Thread{"claude-session-1": {Title: "Build the memory bank", Project: "TensorBank"}})
	if err != nil || s.Title != "Build the memory bank" || s.Project != "TensorBank" || !strings.Contains(s.Body, "in T3 Code") {
		t.Errorf("T3 thread not applied: %v %q %q", err, s.Title, s.Project)
	}
}

// QC165-1: a T3 database that is there but can't be read is an error, and the run sends nothing (sessions are never
// sent without their T3 project and tag because of a passing read failure).
func TestUnreadableT3DefersCollection(t *testing.T) {
	dir := t.TempDir()
	bad := filepath.Join(dir, "statev2.sqlite")
	if err := os.WriteFile(bad, []byte("this is not a database, just text that is long enough to have a header"), 0o600); err != nil {
		t.Fatal(err)
	}
	if m, err := loadT3(bad); err == nil {
		t.Fatalf("damaged T3 database read as %v", m)
	}
	projects := filepath.Join(dir, "projects")
	if err := os.MkdirAll(projects, 0o700); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(dir, "state")
	if code := collectAll("claude-code", projects, filepath.Join(dir, "codex"), filepath.Join(dir, "missing.sqlite"), state, "", 0, true); code != 0 {
		t.Fatalf("without T3 installed the run should go ahead, got %d", code)
	}
	if code := collectAll("claude-code", projects, filepath.Join(dir, "codex"), bad, state, "", 0, true); code != 1 {
		t.Fatalf("an unreadable T3 database should stop the run, got %d", code)
	}
}

// QC172-1: a call to a TensorBank tool whose answer no citation bounds is seen in the raw session, so the session is
// sent owner-only however much of its body a cut removes.
func TestUncitedToolMakesSessionPrivate(t *testing.T) {
	filler := strings.Repeat(`{"type":"user","message":{"role":"user","content":"`+strings.Repeat("filler text ", 400)+`"}}`+"\n", 400)
	call := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"mcp__tensorbank__tensorbank_watches","input":{}}]}}` + "\n"
	s, err := ParseTranscript(strings.NewReader(filler+call+filler), "s1")
	if err != nil {
		t.Fatal(err)
	}
	if !s.Private {
		t.Fatal("a session that called tensorbank_watches should be private")
	}
	if strings.Contains(s.Body, "tensorbank_watches") {
		t.Log("(the call survived the cut in this body; the flag doesn't depend on it)")
	}
	plain, err := ParseTranscript(strings.NewReader(filler), "s2")
	if err != nil {
		t.Fatal(err)
	}
	if plain.Private {
		t.Fatal("a session without such a call should not be private")
	}
}

// QC184-2: a T3 database in a folder whose name holds # or % is read (the file URI is escaped).
func TestLoadT3OddPath(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Anne#1 50%25 off")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "statev2.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL)`,
		`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL)`,
		`CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, resume_cursor_json TEXT)`,
		`INSERT INTO projection_projects VALUES ('p1', 'TensorBank')`,
		`INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'p1', 'Odd path thread', NULL, '{}')`,
		`INSERT INTO provider_session_runtime VALUES ('t1', '{"threadId":"codex-odd"}')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(q, err)
		}
	}
	db.Close()
	m, err := loadT3(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := m["codex-odd"]; got == nil || got.Title != "Odd path thread" {
		t.Fatalf("thread not read from %q: %+v", path, got)
	}
}
