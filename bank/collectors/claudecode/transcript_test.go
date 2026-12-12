package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestProjectName(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "Orbit")
	sub := filepath.Join(repo, "apps", "web")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	wt := filepath.Join(root, "worktrees", "feature-x")
	if err := os.MkdirAll(wt, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wt, ".git"), []byte("gitdir: "+filepath.ToSlash(repo)+"/.git/worktrees/feature-x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A worktree inside the repository whose .git file names the main repository relatively.
	rel := filepath.Join(repo, ".worktrees", "feature")
	if err := os.MkdirAll(rel, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rel, ".git"), []byte("gitdir: ../../.git/worktrees/feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	plain := filepath.Join(root, "notes-2026")
	if err := os.MkdirAll(plain, 0o755); err != nil {
		t.Fatal(err)
	}
	for in, want := range map[string]string{
		sub:                            "Orbit",
		wt:                             "Orbit",
		rel:                            "Orbit",
		plain:                          "notes-2026",
		`C:\Windows\System32`:          "",
		`C:\Windows\System32\drivers`:  "",
		filepath.Join(root, "Desktop"): "",
	} {
		if got := projectName(in); got != want {
			t.Errorf("projectName(%q) = %q, want %q", in, got, want)
		}
	}
	// The Codex app's scratch folder for a thread is no project; a project folder inside one is.
	for _, c := range [][2]string{
		{`C:\Users\x\Documents\Codex\2025-03-07\summarise-the-notes`, ""},
		{`C:\Users\x\Documents\Codex\2025-03-07\task-9\demo-build\APP-Build-Linux`, "APP-Build-Linux"},
	} {
		if got := projectName(c[0]); got != c[1] {
			t.Errorf("projectName(%q) = %q, want %q", c[0], got, c[1])
		}
	}
}

// escapedName is {"client_secret":"mixed16"} with the name fully \u-escaped, then quoted as a
// string `times` times (strconv.Quote escapes these characters as JSON does).
func escapedName(times int) string {
	name := ""
	for _, c := range "client_secret" {
		name += fmt.Sprintf(`\u%04x`, c)
	}
	s := `{"` + name + `":"mixed16"}`
	for i := 0; i < times; i++ {
		s = strconv.Quote(s)
	}
	return s
}

const sample = `{"type":"summary","summary":"Fix the deploy script"}
{"type":"user","sessionId":"abc-123","cwd":"C:\\Users\\tom\\projects\\TensorBank","gitBranch":"main","timestamp":"2026-10-20T10:00:00.000Z","message":{"role":"user","content":"Please fix deploy.sh<system-reminder>noise</system-reminder>"}}
{"type":"assistant","sessionId":"abc-123","timestamp":"2026-10-20T10:00:05.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"Looking now."},{"type":"tool_use","name":"Read","input":{"file_path":"deploy.sh"}}]}}
{"type":"user","sessionId":"abc-123","timestamp":"2026-10-20T10:00:06.000Z","message":{"role":"user","content":[{"type":"tool_result","content":"#!/bin/bash\nexport API_KEY=sk-proj-AAAABBBBCCCCDDDDEEEEFFFF1234"}]}}
{"type":"assistant","sessionId":"abc-123","isSidechain":true,"timestamp":"2026-10-20T10:00:07.000Z","message":{"role":"assistant","content":"side chain text"}}
not json
{"type":"assistant","sessionId":"abc-123","timestamp":"2026-10-20T10:01:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Fixed. The password = Sw0rdfish2026x is gone."}]}}
`

func TestParseTranscript(t *testing.T) {
	s, err := ParseTranscript(strings.NewReader(sample), "file-id")
	if err != nil {
		t.Fatal(err)
	}
	if s.ID != "abc-123" || s.Title != "Fix the deploy script" || s.Project != "TensorBank" || s.Branch != "main" {
		t.Fatalf("metadata: %+v", s)
	}
	if s.Started.Format("15:04:05") != "10:00:00" || s.Updated.Format("15:04:05") != "10:01:00" {
		t.Fatalf("times: %v %v", s.Started, s.Updated)
	}
	for _, want := range []string{"### You", "Please fix deploy.sh", "### Claude", "Looking now.", "**Tool: Read**", "### Tool", "> Result:", "[REDACTED:api-key]", "[REDACTED:secret-assignment]"} {
		if !strings.Contains(s.Body, want) {
			t.Errorf("body lacks %q:\n%s", want, s.Body)
		}
	}
	for _, unwanted := range []string{"noise", "private", "side chain text", "sk-proj-", "Sw0rdfish2026x"} {
		if strings.Contains(s.Body, unwanted) {
			t.Errorf("body contains %q", unwanted)
		}
	}
	if s.Redactions != 2 {
		t.Errorf("redactions = %d", s.Redactions)
	}
}

func TestRedactJSONLDecodesValues(t *testing.T) {
	raw := []byte(`{"type":"user","message":{"content":"set password = \"Sw0rdfish2026x\" now"}}` + "\n" + `{"type":"assistant","n":1}` + "\nnot json sk-proj-AAAABBBBCCCCDDDDEEEEFFFF1234\n")
	out, n := redactJSONL(raw)
	s := string(out)
	if strings.Contains(s, "Sw0rdfish2026x") || strings.Contains(s, "sk-proj-") || n != 2 {
		t.Fatalf("not redacted (%d): %s", n, s)
	}
	if !strings.Contains(s, `{"type":"assistant","n":1}`) {
		t.Fatalf("unchanged line was rewritten: %s", s)
	}
}

func TestToolInputsAreRedactedBeforeRendering(t *testing.T) {
	line := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","input":{"command":"login --password=\"SyntheticPass2026\"","password":"plainword"}}]}}`
	s, err := ParseTranscript(strings.NewReader(line+"\n"), "id")
	if err != nil {
		t.Fatal(err)
	}
	for _, leaked := range []string{"SyntheticPass2026", "plainword"} {
		if strings.Contains(s.Body, leaked) {
			t.Errorf("body leaks %q: %s", leaked, s.Body)
		}
	}
	out, _ := redactJSONL([]byte(line))
	if strings.Contains(string(out), "plainword") || strings.Contains(string(out), "SyntheticPass2026") {
		t.Errorf("original leaks: %s", out)
	}
}

func TestRedactsBeforeTruncating(t *testing.T) {
	key := "sk-proj-AAAABBBBCCCCDDDDEEEEFFFF1234"
	// The key straddles the tool-result cut and the 90-character title cut.
	result := strings.Repeat("x", toolResultMax-10) + " " + key
	prompt := strings.Repeat("p", 80) + " " + key
	lines := `{"type":"user","message":{"role":"user","content":"` + prompt + `"}}` + "\n" +
		`{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"` + result + `"}]}}` + "\n"
	s, err := ParseTranscript(strings.NewReader(lines), "id")
	if err != nil {
		t.Fatal(err)
	}
	for _, frag := range []string{"sk-proj", "AAAABBBB"} {
		if strings.Contains(s.Body, frag) || strings.Contains(s.Title, frag) {
			t.Errorf("fragment %q survived:\ntitle %q\n%s", frag, s.Title, s.Body)
		}
	}
	if s.Redactions != 2 {
		t.Errorf("redactions = %d", s.Redactions)
	}
}

func TestRetryDelayGrowsToADay(t *testing.T) {
	want := map[int]time.Duration{1: 15 * time.Minute, 2: 30 * time.Minute, 3: time.Hour, 7: 16 * time.Hour, 8: 24 * time.Hour, 50: 24 * time.Hour}
	for n, d := range want {
		if got := retryDelay(n); got != d {
			t.Errorf("retryDelay(%d) = %s, want %s", n, got, d)
		}
	}
}

func TestFailuresResetWhenFileChanges(t *testing.T) {
	dir := t.TempDir()
	p := dir + "/a.jsonl"
	if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(p)
	st := &state{Files: map[string]*fileState{p: {Size: info.Size(), ModTime: info.ModTime(), Meta: "m1", Failures: maxFailures}}}
	if failures(st, p, info, "m1") != maxFailures {
		t.Fatal("same version should keep its count")
	}
	// QC363-2: the same file rendered differently (new meta) is another version: a fresh allowance.
	if failures(st, p, info, "m2") != 0 {
		t.Fatal("a session rendered differently should start again")
	}
	if err := os.WriteFile(p, []byte("{}\n{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, _ = os.Stat(p)
	if failures(st, p, info, "m1") != 0 {
		t.Fatal("a changed file should start again")
	}
}

func TestRedactsCredentialKeys(t *testing.T) {
	key := "sk-proj-AAAABBBBCCCCDDDDEEEEFFFF1234"
	other := "sk-proj-ZZZZYYYYXXXXWWWWVVVVUUUU9876"
	raw := []byte(`{"tokens":{"` + key + `":{"scope":"all"},"` + other + `":{"scope":"read"}}}` + "\n")
	out, n := redactJSONL(raw)
	s := string(out)
	if strings.Contains(s, "sk-proj-") || n != 2 {
		t.Fatalf("key not redacted (%d): %s", n, s)
	}
	if !strings.Contains(s, `"[REDACTED:key-1]"`) || !strings.Contains(s, `"[REDACTED:key-2]"`) {
		t.Fatalf("entries merged: %s", s)
	}
	// Array values of secret-named fields are redacted too.
	arr, m := redactJSONL([]byte(`{"Authorization":["Bearer synthetic-example-value"],"password":["pw1",["pw2"]],"tags":["a"]}` + "\n"))
	if strings.Contains(string(arr), "synthetic-example") || strings.Contains(string(arr), "pw1") || strings.Contains(string(arr), "pw2") || !strings.Contains(string(arr), `"tags":["a"]`) || m != 3 {
		t.Fatalf("array values kept (%d): %s", m, arr)
	}
	// Numbers under secret-named fields too; other numbers keep their exact text.
	num, k := redactJSONL([]byte(`{"password":123456,"pin":[1],"token":[987654],"count":9007199254740993}` + "\n"))
	if strings.Contains(string(num), "123456") || strings.Contains(string(num), "987654") || !strings.Contains(string(num), "9007199254740993") || k != 2 {
		t.Fatalf("numeric secrets kept (%d): %s", k, num)
	}
	// A line repeating a member name is replaced whole (decoding would hide the first copy).
	dupe, d := redactJSONL([]byte(`{"password":123456,"password":null}` + "\n" + `{"list":[{"x":1},{"x":2}]}` + "\n"))
	if strings.Contains(string(dupe), "123456") || !strings.Contains(string(dupe), `{"list":[{"x":1},{"x":2}]}`) || d != 1 {
		t.Fatalf("duplicate keys kept (%d): %s", d, dupe)
	}
	// A last line cut short is replaced on its own; an invalid line anywhere else replaces the whole
	// document (it may be one value spread over lines).
	cut, c := redactJSONL([]byte(`{"ok":1}` + "\n" + `{"password":123456,"unfinished":` + "\n"))
	if string(cut) != `{"ok":1}`+"\n"+`"[REDACTED:unparseable-line]"`+"\n" || c != 1 {
		t.Fatalf("cut-off last line kept (%d): %s", c, cut)
	}
	for _, doc := range []string{"{\n\"password\":\n123456\n", `{"a":1} {"password":42}` + "\n" + `{"ok":1}` + "\n"} {
		whole, w := redactJSONL([]byte(doc))
		if string(whole) != `"[REDACTED:unparseable-line]"` || w != 1 {
			t.Fatalf("multi-line value kept (%d): %s", w, whole)
		}
	}
	// A tool result holding JSON: short and numeric secret-field values are redacted in the body.
	res := `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"{\"password\":\"hunter2\",\"token\":123456,\"pin\":\"1234\"}"}]}}`
	sess, err := ParseTranscript(strings.NewReader(res+"\n"), "id")
	if err != nil || strings.Contains(sess.Body, "hunter2") || strings.Contains(sess.Body, "123456") || !strings.Contains(sess.Body, "1234") {
		t.Fatalf("tool result secrets kept: %v %s", err, sess.Body)
	}
	if out, _ := redact(`{"password":"[REDACTED:field]"} {\"token\":\"x1\"}`); out != `{"password":"[REDACTED:field]"} {\"token\":\"[REDACTED:secret-assignment]\"}` {
		t.Fatalf("escaped or marked fields: %s", out)
	}
	// Secret-field values of any length and form (mirrors the server's tests).
	for _, text := range []string{
		`{"password":"can'tguess"}`,
		`{"password":"back\\slash\"quote"}`,
		`{"password":"` + strings.Repeat("a", 501) + `"}`,
		`{"token":123e4}`,
		`{\"api_key\":\"abc\\\"def\"}`,
		`{"password": 'mixedquote'}`,
		`{'password': "mixedquote"}`,
		`{\"password\": 'mixedquote'}`,
		`{"token":` + strings.Repeat("7", 450) + `}`,
		`{"password":["mixed1"]}`,
		`{"Authorization": [ "Basic mixedQ=" ]}`,
		`{\"token\":[[\"mixed2\"], 7777]}`,
		`{"password":[null,"mixed3"]}`,
		`{"password":[{"note":"mixed4"}, false, "mixed5"]}`,
		`{"token": {"value": "mixed6"}}`,
		"{\n  \"password\": [\n    \"mixed7\"\n  ]\n}",
		`{"password":` + strings.Repeat("[", 12) + `"mixed8"` + strings.Repeat("]", 12) + `}`,
		`{"password":[1, @@ "mixed9"]}`,
		`{"password":[1, @@ "]mixed10", "mixed11"]}`,
		`{"password":` + strings.Repeat("[", 10) + `"` + strings.Repeat("]", 10) + `mixed12"` + strings.Repeat("]", 10) + `}`,
		"{\"password\":[\"prefix\n]mixed13\"]}",
		`{"password":"mixed14"}`,
		`{\"api\\u005fkey\":\"mixed15\"}`,
		// A fully \u-escaped name, JSON-encoded inside a string up to three more times.
		escapedName(1), escapedName(2), escapedName(3),
		// Pretty-printed JSON inside a string: its whitespace is escaped (\n), around the colon too.
		`{"output":"{\n  \"password\"\n  :\n  \"mixed17\"\n}"}`,
		strconv.Quote(`{"output":"{\n  \"token\":\n  [\n    \"mixed18\"\n  ]\n}"}`),
		// A value that can't be read (a variable): the rest of its line goes.
		`{"password": mixedvar}`,
		// A value that runs on past what looks like a scalar or a string.
		`{"password": null-mixedA}`,
		`{"password": true-mixedB}`,
		`{'password': false/mixedC}`,
		`{"password": 123/mixedD}`,
		`{"password": "x"mixedE}`,
		`{\"token\": 77\\mixedF}`,
		// An unquoted marker (from an earlier version) doesn't excuse what follows it.
		`{"password": [REDACTED:field] mixedG}`,
		// Unterminated at the end of a line.
		"{\"password\": \"mixedH\nnext line",
		// A quote that isn't the end of the string the JSON sits in: another literal follows.
		`{"command":"config = {\"password\": '' 'mixedI'}"}`,
		`{\"password\": '' "mixedJ"}`,
	} {
		out, c := redact(text)
		if c < 1 {
			t.Errorf("%s -> %s (%d)", text, out, c)
		}
		for _, frag := range []string{"guess", "slash", "quote", "aaaa", "123e4", "abc", "def", "mixed", "7777"} {
			if strings.Contains(out, frag) {
				t.Errorf("%s kept %q: %s", text, frag, out)
			}
		}
		if again, c2 := redact(out); again != out || c2 != 0 {
			t.Errorf("%s: redacting again changed it (%d): %s -> %s", text, c2, out, again)
		}
	}
	if _, c := redact(`{"pin":"1234","tokens_used":5}`); c != 0 {
		t.Errorf("non-secret fields redacted: %d", c)
	}
	// HTTP Authorization headers, raw and inside commands (JSON-escaped too).
	for _, text := range []string{
		`curl -H "Authorization: Basic c3ludGhldGljOnBhc3N3b3Jk" https://example.test`,
		`Authorization: Bearer opaqueTokenValue123`,
		`{"command":"curl -H \"Proxy-Authorization: Basic c3ludGhldGlj\" x"}`,
		`authorization:token zzyyxxwwvv`,
		`Authorization: SSWS ExampleOpaqueCredential48`,
		`Authorization: ApiToken ExampleOpaqueCredential48`,
		`Authorization: Basic YTp4`,
		`curl -H 'Authorization: SSWS ExampleOpaqueCredential48' https://x.test`,
		"headers:\n  authorization: \"ApiToken ExampleOpaqueCredential48\"",
		`Authorization: YTp4`,
		`curl -H Authorization:\ Bearer\ opaqueTokenValue123 https://example.test`,
		"curl.exe -H Authorization:` Bearer` opaqueTokenValue123 https://example.test",
		"curl -H Authorization:^ Bearer^ opaqueTokenValue123",
		"curl -H \"Authorization: Bearer \"\"opaqueTokenValue123\" https://example.test",
		"curl -H \"Authorization: Bearer \"\\\n\"opaqueTokenValue123\" https://example.test",
		"curl -H \"Authorization: Bearer abc\\\ndef0123456789\" https://x.test",
		"curl -H \"Authorization: Bea\\\nrer opaqueTokenValue123\" x",
		"Authorization: Dig\\\nest username=\"review-user\", response=\"1234567890abcdef1234567890abcdef\"",
		"curl -H \"Authorization: Bearer \\\n  opaqueTokenValue123\" https://x.test",
		"Authorization: Bearer `\r\n  opaqueTokenValue123",
		"Authorization: \\\n  Bearer opaqueTokenValue123",
		"curl -H \"Authorization: SSWS ^\n zzyyxxwwvv00\"",
		"Authorization: Digest username=\"review-user\", \\\n  response=\"1234567890abcdef1234567890abcdef\"",
		`Authorization: \"Digest username=\"review-user\", response=\"1234567890abcdef1234567890abcdef\"\"`,
		`{\"msg\":\"curl -H authorization: \\\"AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/x, Signature=fe5f80f77d5fa3be\\\" x\"}`,
		`Authorization: \"Bearer opaqueTokenValue123\"`,
		`Authorization: 'Digest username="review-user", nonce="noncevalue123", response="1234567890abcdef1234567890abcdef"'`,
		`authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261023/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024"`,
		`Authorization: Digest username="review-user", nonce="noncevalue123", response="1234567890abcdef1234567890abcdef"`,
		`{"command":"curl -H \"Authorization: Digest username=\\\"c3ludGhl\\\", response=\\\"opaqueToken\\\"\" x"}`,
		`Authorization: Digest username*=UTF-8''review-user, nonce="noncevalue123", response="1234567890abcdef1234567890abcdef"`,
		`{"command":"curl -H \"Authorization: Digest username*=UTF-8''c3ludGhl, response=\\\"opaqueToken\\\"\" x"}`,
		`{"command":"curl -H 'Proxy-Authorization: Digest , nonce=\"noncevalue1\"' x"}`,
		`{"Proxy-Authorization": "Basic c3ludGhldGljOnBhc3N3b3Jk"}`,
		`{'proxy_authorization': 'zzyyxx-value'}`,
		`{\"Proxy-Authorization\":\"opaqueTokenValue\"}`,
	} {
		out, c := redact(text)
		if c < 1 || strings.Contains(out, "c3ludGhl") || strings.Contains(out, "opaqueToken") || strings.Contains(out, "zzyyxx") || strings.Contains(out, "review-user") || strings.Contains(out, "noncevalue") || strings.Contains(out, "ExampleOpaque") || strings.Contains(out, "YTp4") || strings.Contains(out, "AKIDEXAMPLE") || strings.Contains(out, "fe5f80f77d") || strings.Contains(out, "1234567890abcdef") || strings.Contains(out, "def0123456789") {
			t.Errorf("authorization header kept (%d): %s -> %s", c, text, out)
		}
		if again, c2 := redact(out); again != out || c2 != 0 {
			t.Errorf("%s: redacting again changed it (%d): %s", text, c2, again)
		}
	}
	for _, text := range []string{`curl -H "Authorization: Bearer $TOKEN"`, `Authorization: Bearer [REDACTED:jwt]`, `Authorization: Bearer`, `Step 2, authorization: ask Tom first`, `Authorization: Foo [REDACTED:authorization]`} {
		if out, c := redact(text); c != 0 || out != text {
			t.Errorf("left-alone header changed (%d): %s", c, out)
		}
	}
	// What follows a properly ended value is kept.
	for text, kept := range map[string]string{
		`{"password": "x", "keep": "kept1"}`: "kept1",
		"{\"token\":5}\nkept2":               "kept2",
		`{\"token\":\"x\"}\n kept3`:          "kept3",
		`"{\"password\": 42}" kept4`:         "kept4",
	} {
		if out, _ := redact(text); !strings.Contains(out, kept) {
			t.Errorf("%s lost %q: %s", text, kept, out)
		}
	}
	// A tool input that fails closed is redacted as decoded JSON and re-encoded, then the whole body
	// is redacted again: later lines and messages survive.
	tool := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","input":{"command":"config = {\"password\": mixedvar}\nls -la"}}]}}` + "\n" +
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"A later message that stays."}]}}` + "\n"
	ts, err := ParseTranscript(strings.NewReader(tool), "id")
	if err != nil || strings.Contains(ts.Body, "mixedvar") || !strings.Contains(ts.Body, "ls -la") || !strings.Contains(ts.Body, "A later message that stays.") {
		t.Fatalf("failed-closed tool input lost later text: %v %s", err, ts.Body)
	}
	// A secret container longer than the tool input limit is cut by shortening; the cut is closed
	// there, so later messages survive the whole-body pass (and a second one, as on the server).
	var creds []string
	for i := 0; i < 20; i++ {
		creds = append(creds, fmt.Sprintf(`"k%d":"secretvalue%d"`, i, i))
	}
	long := `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Login","input":{"credentials":{` + strings.Join(creds, ",") + `}}}]}}` + "\n" +
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"A later message that stays."}]}}` + "\n"
	ls, err := ParseTranscript(strings.NewReader(long), "id")
	if err != nil || strings.Contains(ls.Body, "secretvalue") || !strings.Contains(ls.Body, "A later message that stays.") {
		t.Fatalf("cut secret container lost later text: %v %s", err, ls.Body)
	}
	if again, c := redact(ls.Body); again != ls.Body || c != 0 {
		t.Fatalf("redacting the body again changed it (%d): %s", c, again)
	}
	// The same through a shortened title: from the first message, and from a summary.
	credsJSON := `{\"credentials\":{` + strings.ReplaceAll(strings.Join(creds, ","), `"`, `\"`) + `}}`
	for _, first := range []string{
		`{"type":"user","message":{"role":"user","content":"` + credsJSON + `"}}`,
		`{"type":"summary","summary":"` + credsJSON + `"}` + "\n" + `{"type":"user","message":{"role":"user","content":"hello"}}`,
	} {
		in := first + "\n" + `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"A later message that stays."}]}}` + "\n"
		ts, err := ParseTranscript(strings.NewReader(in), "id")
		if err != nil || strings.Contains(ts.Body, "secretvalue") || strings.Contains(ts.Title, "secretvalue") || !strings.Contains(ts.Body, "A later message that stays.") {
			t.Fatalf("cut title lost later text: %v %q %s", err, ts.Title, ts.Body)
		}
		if again, c := redact(ts.Body); again != ts.Body || c != 0 {
			t.Fatalf("redacting the body again changed it (%d): %s", c, again)
		}
	}
	// Decoded JSON: everything nested under a secret field is redacted.
	nested, nn := redactJSONL([]byte(`{"token":{"value":"hunter7"}}` + "\n" + `{"password":[{"note":"hunter7"}, 42]}` + "\n" + `{"auth":{"api_key":[{"v":[7777777]}]}}` + "\n"))
	if strings.Contains(string(nested), "hunter7") || strings.Contains(string(nested), "7777777") || strings.Contains(string(nested), ":42") || nn != 4 {
		t.Errorf("nested secrets kept (%d): %s", nn, nested)
	}
	// Numbers too large for float64 are still valid JSON lines.
	if big, b := redactJSONL([]byte(`{"measurement":1e400}` + "\n" + `{"ok":1}` + "\n")); string(big) != `{"measurement":1e400}`+"\n"+`{"ok":1}`+"\n" || b != 0 {
		t.Fatalf("valid line replaced (%d): %s", b, big)
	}
	// Only a complete marker is exempt from secret-field redaction.
	pre, p := redactJSONL([]byte(`{"password":"[REDACTED]hunter2","token":"[REDACTED:field]"}` + "\n"))
	if strings.Contains(string(pre), "hunter2") || p != 1 {
		t.Fatalf("marker prefix exempted a value (%d): %s", p, pre)
	}
	// An existing placeholder-shaped key is reserved, not overwritten.
	clash, _ := redactJSONL([]byte(`{"[REDACTED:key-1]":"kept","` + key + `":"x"}` + "\n"))
	if !strings.Contains(string(clash), `"[REDACTED:key-1]":"kept"`) || !strings.Contains(string(clash), `"[REDACTED:key-2]":"x"`) {
		t.Fatalf("placeholder collided: %s", clash)
	}
}

func TestRedactKeepsCode(t *testing.T) {
	in := "const token: string = await getToken();\npassword = await ask('Password')"
	if out, n := redact(in); out != in || n != 0 {
		t.Fatalf("changed code: %q (%d)", out, n)
	}
}

func TestTitleFallsBackToFirstPrompt(t *testing.T) {
	s, _ := ParseTranscript(strings.NewReader(`{"type":"user","message":{"role":"user","content":"## Build the graph view please\nmore"}}`+"\n"), "id-1234567890")
	if s.Title != "Build the graph view please" {
		t.Fatalf("title %q", s.Title)
	}
	empty, _ := ParseTranscript(strings.NewReader(""), "id-1234567890")
	if empty.Title != "Claude Code session id-12345" || empty.Messages != 0 {
		t.Fatalf("empty: %+v", empty)
	}
}

func TestAWSCredentialSettings(t *testing.T) {
	for _, text := range []string{
		"export AWS_SECRET_ACCESS_KEY=abcdefghijABCDEFGHIJabcdefghijABCDEFGHIJ",
		`AWS_SESSION_TOKEN="FwoGZXIvYXdzEJrSyntheticSessionTokenValue0123456789abcdef"`,
		"[default]\naws_secret_access_key = abcdefghijABCDEFGHIJabcdefghijABCDEFGHIJ",
		`$env:AWS_SECRET_ACCESS_KEY = "abcdefghijABCDEFGHIJabcdefghijABCDEFGHIJ"`,
		"MY_APP_AWS_SESSION_TOKEN=FwoGZXIvYXdzEJrSyntheticSessionTokenValue",
		`{"AWS_SECRET_ACCESS_KEY": "shortval"}`,
		`{"Credentials": {"SecretAccessKey": "abcdefghijABCDEFGHIJabcd", "SessionToken": "tokval"}}`,
		`const c = { secretAccessKey: "abcdefghijABCDEFGHIJabcdefghij" }`,
	} {
		out, c := redact(text)
		if c < 1 || strings.Contains(out, "abcdefghijABCDEFGHIJ") || strings.Contains(out, "FwoGZX") || strings.Contains(out, "shortval") || strings.Contains(out, "tokval") {
			t.Errorf("AWS credential kept (%d): %s -> %s", c, text, out)
		}
		if again, c2 := redact(out); again != out || c2 != 0 {
			t.Errorf("%s: redacting again changed it (%d): %s", text, c2, again)
		}
	}
	for _, text := range []string{"sessionToken: process.env.SESSION", "const sessionToken: string = getToken();", "Set AWS_SECRET_ACCESS_KEY=$AWS_SECRET"} {
		if out, c := redact(text); c != 0 {
			t.Errorf("code changed (%d): %s", c, out)
		}
	}
	// Decoded JSON (originals are redacted value by value).
	red, c := redactJSON([]byte(`{"env":{"AWS_SECRET_ACCESS_KEY":"plainletterskeyvalue"}}`))
	if c < 1 || strings.Contains(red, "plainletterskeyvalue") {
		t.Errorf("JSON field kept (%d): %s", c, red)
	}
}

func TestURLPasswordsAndPrefixedAWSFields(t *testing.T) {
	for _, text := range []string{
		"postgresql://dbuser:ExamplePass123456@db.example.test:5432/tensorbank",
		`DATABASE_URL="mongodb+srv://admin:hunterpass99@cluster0.example.net/db"`,
		"https://user:p%40ssw0rdvalue@host.example/path",
		"redis://:redispassvalue77@cache.example:6379",
		"psql 'postgresql://dbuser:$tr0ngPass123!@db.example.test/app'",
		"postgres://u:$lowercasepass@db.example.test/app",
	} {
		out, c := redact(text)
		if c != 1 || strings.Contains(out, "ExamplePass") || strings.Contains(out, "hunterpass") || strings.Contains(out, "ssw0rd") || strings.Contains(out, "redispass") || strings.Contains(out, "tr0ngPass") || strings.Contains(out, "lowercasepass") || !strings.Contains(out, "[REDACTED:url-password]@") {
			t.Errorf("URL password kept (%d): %s -> %s", c, text, out)
		}
		if again, c2 := redact(out); again != out || c2 != 0 {
			t.Errorf("%s: redacting again changed it (%d): %s", text, c2, again)
		}
	}
	for _, text := range []string{"https://example.com:8080/path?a=b", "postgres://user:$DB_PASS@host/db", "git@github.com:org/repo.git", "see http://a:b c@d"} {
		if out, c := redact(text); c != 0 {
			t.Errorf("changed (%d): %s", c, out)
		}
	}
	red, c := redactJSON([]byte(`{"env":{"MY_AWS_SECRET_ACCESS_KEY":"plainletterskeyvalue","MY_APP_AWS_SESSION_TOKEN":"tok"}}`))
	if c < 2 || strings.Contains(red, "plainletterskeyvalue") || strings.Contains(red, `"tok"`) {
		t.Errorf("prefixed AWS field kept (%d): %s", c, red)
	}
}

func TestPrefixedCredentialSettings(t *testing.T) {
	for _, text := range []string{
		"DATABASE_PASSWORD=examplePassword123",
		"export GOOGLE_CLIENT_SECRET=GOCSPX-AbCdEfGh1234567890abcdef",
		`STRIPE_API_KEY: "skExampleValue1234567"`,
		`{"dbPassword": "plainvalue"}`,
		`{"GOOGLE_CLIENT_SECRET": "plainvalue"}`,
		`{"github_token": "plainvalue"}`,
	} {
		out, c := redact(text)
		if c < 1 || strings.Contains(out, "examplePassword123") || strings.Contains(out, "AbCdEfGh") || strings.Contains(out, "skExampleValue") || strings.Contains(out, "plainvalue") {
			t.Errorf("credential kept (%d): %s -> %s", c, text, out)
		}
		if again, c2 := redact(out); again != out || c2 != 0 {
			t.Errorf("%s: redacting again changed it (%d): %s", text, c2, again)
		}
	}
	for _, text := range []string{"max_tokens: 4096", `const password = await ask("Password")`, `{"tokens_used": 5, "max_tokens": 100}`, "tokenizer = loadTokenizer()"} {
		if out, c := redact(text); c != 0 {
			t.Errorf("changed (%d): %s", c, out)
		}
	}
}

func TestDottedFieldNamesAndCookies(t *testing.T) {
	for _, text := range []string{
		`{"spring.datasource.password":"hunter2"}`,
		`{"msg":"{\"spring.datasource.password\":\"hunter2\"}"}`,
		`{"Database Password": "hunter2"}`,
		`{"db:password": "hunter2"}`,
		"Cookie: session=QC58exampleSessionCredential987654",
		"Set-Cookie: sid=hunter2value; Path=/; HttpOnly",
		"curl -b 'session=hunter2value' https://x.test",
		`curl --cookie "sid=hunter2value" https://x.test`,
		`{"command":"curl -H \"Cookie: sid=hunter2value\" x"}`,
		`{"headers":{"Cookie":"session=QC58exampleSessionCredential987654"}}`,
		"curl -b 'theme=light; session=hunter2value' https://x.test",
		`Cookie: sid="hunter2value"; theme=light`,
		`curl -H "Cookie: sid=\"hunter2value\"" x`,
		`{"c":"curl -b \"a=1; session=hunter2value\" x"}`,
		`curl --cookie="a=1; sid=hunter2value" https://x.test`,
		`curl -b "theme=dark; ""sid=hunter2value" https://x.test`,
		"curl -b \"theme=dark; \\\n sid=hunter2value\" https://x.test",
		`curl -H "Cookie: a=1; ""sid=hunter2value" https://x.test`,
		"Cookie: a=1; \\\n sid=hunter2value",
		"curl.exe -b sid=`\n    hunter2value https://x.test",
		"curl -b ^\n  sid=hunter2value https://x.test",
		"curl -b \\\n   'sid=hunter2value' https://x.test",
		"Cookie: $Version=1; sid=hunter2value",
		`curl -b "$EXTRA; sid=hunter2value" https://x.test`,
		"curl.exe -b theme=dark`;` sid=hunter2value https://x.test",
		"curl -b theme=dark;^ sid=hunter2value https://x.test",
		"curl -bsid=hunter2value https://x.test",
		`curl -b"sid=hunter2value" https://x.test`,
		`curl -sSb "sid=hunter2value" https://x.test`,
		"curl -sSbsid=hunter2value https://x.test",
		"curl -sSpbsid=hunter2value https://x.test",
		`curl -ab "sid=hunter2value" https://x.test`,
		"COOKIE: sid=hunter2value",
		`curl -sSb"sid=hunter2value" https://x.test`,
		`{"command":"curl -sSb\"sid=hunter2value\" https://x.test"}`,
		`{"command":"curl -b\"sid=hunter2value\" https://x.test"}`,
		"curl.exe -b \"theme=`\"dark`\"; sid=hunter2value\" https://x.test",
		"{\"command\":\"curl.exe -b \\\"theme=`\\\"dark mode`\\\"; sid=hunter2value\\\" https://x.test\"}",
		"{\"command\":\"curl.exe -H \\\"Cookie: theme=`\\\"dark mode`\\\"; sid=hunter2value\\\" https://x.test\"}",
		"curl -H \"Cookie: a=" + strings.Repeat("x", 3000) + "; b=" + strings.Repeat("y", 3000) + "; c=" + strings.Repeat("z", 3000) + "; sid=hunter2value\" https://x.test",
	} {
		out, c := redact(text)
		if c < 1 || strings.Contains(out, "hunter2") || strings.Contains(out, "QC58example") {
			t.Errorf("kept (%d): %s -> %s", c, text, out)
		}
		if again, c2 := redact(out); again != out || c2 != 0 {
			t.Errorf("%s: redacting again changed it (%d): %s", text, c2, again)
		}
	}
	for _, text := range []string{"cookie: chocolate chip", "git checkout -b feature-x", "Set the cookie: banner on", `{"cookie_consent": true}`, "mvn -Dbar=1 -Dmode=fast package", "git branch -verbose", "curl -obar=1 https://x.test"} {
		if out, c := redact(text); c != 0 {
			t.Errorf("changed (%d): %s", c, out)
		}
	}
}

// QC362-2: a bracket in the profile or project folder is part of its name; side-chain folders stay skipped.
func TestTranscriptsListsBracketedPaths(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Tom[work]", ".claude", "projects")
	proj := filepath.Join(root, "C--src-app[1]")
	if err := os.MkdirAll(filepath.Join(proj, "sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"a.jsonl", "b.jsonl", "notes.txt", filepath.Join("sub", "deep.jsonl")} {
		if err := os.WriteFile(filepath.Join(proj, name), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	got, err := transcripts(root)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{filepath.Join(proj, "a.jsonl"), filepath.Join(proj, "b.jsonl")}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("transcripts = %v, want %v", got, want)
	}
}

// CQ365-2: only the statuses the server sends count; anything else is retried, not checkpointed.
func TestKnownStatus(t *testing.T) {
	for _, s := range []string{"created", "updated", "unchanged", "held", "rejected", "error", "deleted", "skipped", "deferred"} {
		if !knownStatus(s) {
			t.Errorf("%s should be known", s)
		}
	}
	for _, s := range []string{"", "stored", "Created"} {
		if knownStatus(s) {
			t.Errorf("%q should not be known", s)
		}
	}
}
