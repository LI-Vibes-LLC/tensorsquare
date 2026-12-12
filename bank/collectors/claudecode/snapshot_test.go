package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A transcript that grows after it was listed is refused without reading the grown file whole.
func TestParseSnapshotRefusesGrownFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.jsonl")
	if err := os.WriteFile(path, []byte("{\"a\":1}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(make([]byte, 1<<20)); err != nil {
		t.Fatal(err)
	}
	f.Close()
	raw, err := parseSnapshot(path, info, func(io.Reader) error { return nil })
	if err == nil || raw != nil {
		t.Fatalf("grown file accepted: %d bytes, %v", len(raw), err)
	}
}

// A password field JSON-encoded inside four more strings is still found.
func TestDeepJSONEscapedPassword(t *testing.T) {
	text := `{\\\\\\\\\\\\\\\"password\\\\\\\\\\\\\\\":\\\\\\\\\\\\\\\"hunter2\\\\\\\\\\\\\\\"}`
	if out, c := redact(text); c < 1 || strings.Contains(out, "hunter2") {
		t.Errorf("kept (%d): %s", c, out)
	}
}

// A fully \\u-escaped password key, JSON-encoded inside six more strings, is still found.
func TestUnicodeEscapedKeyAtDepth63(t *testing.T) {
	bs := strings.Repeat(`\`, 63)
	key := ""
	for _, ch := range "password" {
		key += bs + fmt.Sprintf("u%04x", ch)
	}
	text := "{" + bs + `"` + key + bs + `":` + bs + `"hunter2` + bs + `"}`
	if out, c := redact(text); c < 1 || strings.Contains(out, "hunter2") {
		t.Errorf("kept (%d): %.120s", c, out)
	}
}

// curl user:password arguments lose the password, on curl lines only.
func TestCurlUserPassword(t *testing.T) {
	for _, text := range []string{"curl --user 'owner:CobaltBridge73' https://x.test", "curl -u owner:CobaltBridge73 https://x.test", `curl -sSu"owner:CobaltBridge73" https://x.test`} {
		if out, c := redact(text); c < 1 || strings.Contains(out, "CobaltBridge73") || !strings.Contains(out, "owner:") {
			t.Errorf("kept (%d): %s", c, out)
		}
	}
	for _, text := range []string{"docker run -u 1000:1000 image", "curl -u owner https://x.test", "curl x\n-u owner:keepme1 docker"} {
		if out, c := redact(text); c != 0 {
			t.Errorf("changed (%d): %s", c, out)
		}
	}
}

// A continued curl command keeps its context on the next line.
func TestCurlUserContinued(t *testing.T) {
	for _, text := range []string{"curl \\\n  -u owner:CobaltBridge73 https://x.test", "curl.exe `\r\n    -u owner:CobaltBridge73 https://x.test"} {
		if out, _ := redact(text); strings.Contains(out, "CobaltBridge73") {
			t.Errorf("kept: %q", out)
		}
	}
}

// A tool result naming TensorBank records lists them as citations, even past the cut.
func TestRecordRefs(t *testing.T) {
	id := "rec_0123456789abcdefghjkmnpqrs"
	full := strings.Repeat("x", 100000) + `{"id":"` + id + `"}`
	if got := recordRefs(full); got != "\n> TensorBank records: ["+id+"]" {
		t.Errorf("refs: %q", got)
	}
	if recordRefs("no ids here") != "" {
		t.Error("refs without ids")
	}
}

// A record named in the middle of a session too long to keep whole is still listed after the cut.
func TestBodyBufferKeepsRefsOfOmittedMiddle(t *testing.T) {
	id := "rec_0123456789abcdefghjkmnpqrs"
	var b bodyBuffer
	b.WriteString(strings.Repeat("h", bodyHeadKeep))
	b.WriteString("> Result: {\"id\":\"" + id + "\"}\n")
	for i := 0; i < 8; i++ {
		b.WriteString(strings.Repeat("t", bodyTailKeep))
	}
	var n int
	out := b.finish("# T\n\n", &n)
	if !strings.Contains(out, "["+id+"]") {
		t.Errorf("reference lost: %q", out[len(out)-200:])
	}
}

// curl --oauth2-bearer tokens are redacted.
func TestCurlBearerArg(t *testing.T) {
	for _, text := range []string{"curl --oauth2-bearer CobaltBridge73opaque https://x.test", `curl --oauth2-bearer="CobaltBridge73opaque" https://x.test`} {
		if out, _ := redact(text); strings.Contains(out, "CobaltBridge73") {
			t.Errorf("kept: %s", out)
		}
	}
}

// A session naming more records than the list may hold says so (sent lineage-incomplete).
func TestRefsOverflow(t *testing.T) {
	refs := make([]string, 0, 20000)
	for i := 0; i < 20000; i++ {
		refs = append(refs, fmt.Sprintf("rec_%026d", i))
	}
	out, over := withRefs("body", refs)
	if !over || len(out) > refsBudget+200 {
		t.Errorf("overflow %v, %d bytes", over, len(out))
	}
}

// A record id right after a JSON escape (as tool inputs are sent) is still listed.
func TestRecordRefsAfterEscape(t *testing.T) {
	id := "rec_01k8z3abcdefghjkmnpqrstvwx"
	for _, in := range []string{`{"text":"plan\n` + id + `"}`, `{"args":"{\"text\":\"plan\\n` + id + `\"}"}`, `xé` + id} {
		if got := recordRefs(in); !strings.Contains(got, "["+id+"]") {
			t.Fatalf("missed id after escape in %s: %q", in, got)
		}
	}
	if got := recordRefs("word" + id); got != "" {
		t.Fatalf("listed an id run into a word: %q", got)
	}
}

// A reference the kept body shows only run into a word (wordrec_…) is still listed.
func TestWithRefsWordPrefixed(t *testing.T) {
	id := "rec_01k8z3abcdefghjkmnpqrstvwx"
	body, over := withRefs("kept text word"+id+" more", []string{id})
	if over || !strings.Contains(body, "["+id+"]") {
		t.Fatalf("reference not listed: %q", body)
	}
}

// A quoted literal assigned to a secret-named setting is redacted whatever its length (as on the server).
func TestQuotedAssignment(t *testing.T) {
	n := 0
	for _, s := range []string{`DB_PASSWORD='Lemon42!'`, `password: "correcthorsebatterystaple"`} {
		if got := redacted(s, &n); strings.Contains(got, "Lemon42") || strings.Contains(got, "correcthorse") || !strings.Contains(got, "[REDACTED:") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	for _, s := range []string{`DB_PASSWORD="$DB_PASS"`, `DB_PASSWORD="${DB_PASS}"`, `password: "%DB_PASS%"`, `password: "{{ vault.pass }}"`, `token: "<your token>"`} {
		if got := redacted(s, &n); got != s {
			t.Fatalf("placeholder redacted: %q", got)
		}
	}
	// QC229-1: PowerShell's quote escapes stay inside the literal.
	for s, word := range map[string]string{`$env:DB_PASSWORD = '''BlueSky42!7'`: "BlueSky42", `$env:DB_PASSWORD = 'Don''tForget42!'`: "Forget42", "$env:API_TOKEN = \"a`\"Sky42!7\"": "Sky42", `$env:API_TOKEN = "say ""Sky42!7"""`: "Sky42"} {
		if got := redacted(s, &n); strings.Contains(got, word) || !strings.Contains(got, "[REDACTED:") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC230-2: in a PowerShell assignment a backslash is an ordinary character, the last one too.
	for _, s := range []string{`$env:DB_PASSWORD = "Blue42!\"`, `$dbPassword = 'Blue42!\'`, `{"command": "$env:DB_PASSWORD = \"Blue42!\\\""}`} {
		if got := redacted(s, &n); strings.Contains(got, "Blue42") || !strings.Contains(got, "[REDACTED:") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC231: other languages' $variables, and scoped or braced PowerShell variables, go whole.
	for s, word := range map[string]string{
		`let $password = "abc\"Secret42!";`:                 "Secret42",
		`{"code": "let $password = \"abc\\\"Secret42!\";"}`: "Secret42",
		`$global:DB_PASSWORD = "Blue42!\"`:                  "Blue42",
		`${env:DB_PASSWORD} = "Blue42!\"`:                   "Blue42",
		`$script:apiToken = 'Blue42!\'`:                     "Blue42",
	} {
		if got := redacted(s, &n); strings.Contains(got, word) || !strings.Contains(got, "[REDACTED:") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC232: a setting inside another reading's match; braced names with any characters.
	for s, words := range map[string][]string{
		`$password = "Blue42!\"; @{token="Other42!"}`: {"Blue42", "Other42"},
		`${env:DB-PASSWORD} = "Blue42!"`:              {"Blue42"},
		`${db-password} = 'Blue42!'`:                  {"Blue42"},
	} {
		got := redacted(s, &n)
		for _, w := range words {
			if strings.Contains(got, w) {
				t.Fatalf("not redacted: %q", got)
			}
		}
	}
	// QC233: PowerShell here-strings, as written and JSON-escaped.
	for _, s := range []string{"$env:DB_PASSWORD = @'\nBlue42!\n'@", "$env:DB_PASSWORD = @\"\r\nBlue42!\r\n\"@", `{"command": "$env:DB_PASSWORD = @'\nBlue42!\n'@"}`, `{"command": "$env:DB_PASSWORD = @\"\nBlue42!\n\"@"}`} {
		if got := redacted(s, &n); strings.Contains(got, "Blue42") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC234: here-strings assigned to properties and hashtable keys; many openers sharing one closer stay linear.
	for _, s := range []string{"$cfg = @{ Password = @'\nBlue42!\n'@\n}", "$cfg.Password = @\"\nBlue42!\n\"@", `{"command": "$cfg.Password = @'\nBlue42!\n'@"}`} {
		if got := redacted(s, &n); strings.Contains(got, "Blue42") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC235: JSON-escaped quoted keys, and a literal backslash-n inside a here-string, in a JSON command.
	for command, word := range map[string]string{
		"$cfg = @{ \"Password\" = @'\nTestOnly42!\n'@\n}":      "TestOnly42",
		"$password = @'\nfirst\\n'@inside\nTestTail42!\n'@":    "TestTail42",
		"$password = @\"\nfirst\\n\"@inside\nTestTail42!\n\"@": "TestTail42",
	} {
		raw, _ := json.Marshal(map[string]string{"command": command})
		if got := redacted(string(raw), &n); strings.Contains(got, word) {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC236: spaces and tabs after a JSON-escaped here-string opener.
	for _, command := range []string{"$password = @' \nTestOnly42!\n'@", "$password = @'\t\nTestOnly42!\n'@", "$password = @\" \t \r\nTestOnly42!\r\n\"@"} {
		raw, _ := json.Marshal(map[string]string{"command": command})
		if got := redacted(string(raw), &n); strings.Contains(got, "TestOnly42") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC237: tabs around = in JSON-escaped assignments.
	for _, command := range []string{"$password =\t@'\nTestOnly42!\n'@", "$cfg = @{ Password\t=\t@\"\nTestOnly42!\n\"@ }", "$env:DB_PASSWORD\t=\t\"TestOnly42!\\\"", "DB_PASSWORD\t=\t\"TestOnly42!\""} {
		raw, _ := json.Marshal(map[string]string{"command": command})
		if got := redacted(string(raw), &n); strings.Contains(got, "TestOnly42") {
			t.Fatalf("not redacted: %q", got)
		}
	}
	// QC238: values on the line after =; PowerShell properties and hashtable keys with trailing backslashes.
	for _, command := range []string{"$password =\n@'\nTestOnly42!\n'@", "$password =\r\n\"TestOnly42!\"", "$cfg.Password = \"TestOnly42!\\\"", "$cfg = @{ \"Token\" = \"TestOnly42!\\\" }"} {
		raw, _ := json.Marshal(map[string]string{"command": command})
		for _, s := range []string{command, string(raw)} {
			if got := redacted(s, &n); strings.Contains(got, "TestOnly42") {
				t.Fatalf("not redacted: %q", got)
			}
		}
	}
	// QC239: literals over lines, and indexed keys.
	for _, s := range []string{"DB_PASSWORD=\"Blue\\\nSky42!\"", "password = \"Blue\nSky42!\"", "$cfg['Password'] = 'Sky42!'", "$cfg[\"Password\"] = \"Sky42!\\\""} {
		raw, _ := json.Marshal(map[string]string{"command": s})
		for _, v := range []string{s, string(raw)} {
			if got := redacted(v, &n); strings.Contains(got, "Sky42") {
				t.Fatalf("not redacted: %q", got)
			}
		}
	}
	// QC240: template literals and ANSI-C quoting.
	for _, s := range []string{"const password = `Sky42!`;", "DB_PASSWORD=$'Sky42!\\n'"} {
		raw, _ := json.Marshal(map[string]string{"command": s})
		for _, v := range []string{s, string(raw)} {
			if got := redacted(v, &n); strings.Contains(got, "Sky42") {
				t.Fatalf("not redacted: %q", got)
			}
		}
	}
	// QC241: escaped delimiters inside JSON-escaped template, ANSI-C and single-quoted literals.
	for _, s := range []string{"export DB_PASSWORD=$'\\'Sky42!'", "const password = `a\\`Sky42!`;", "password='it\\'s Sky42!'"} {
		raw, _ := json.Marshal(map[string]string{"command": s})
		for _, v := range []string{s, string(raw)} {
			if got := redacted(v, &n); strings.Contains(got, "Sky42") {
				t.Fatalf("not redacted: %q", got)
			}
		}
	}
	// QC242: any depth of JSON encoding.
	for _, s := range []string{"export DB_PASSWORD=$'\\'Sky42!'", "password='it\\'s Sky42!'", "const password = `a\\`Sky42!`;"} {
		for depth := 0; depth <= 4; depth++ {
			if got := redacted(s, &n); strings.Contains(got, "Sky42") {
				t.Fatalf("depth %d not redacted: %q", depth, got)
			}
			raw, _ := json.Marshal(map[string]string{"command": s})
			s = string(raw)
		}
	}
	// QC243: quoted names, whitespace and double-quoted values at any depth.
	for _, s := range []string{`cfg["password"] = 'Sky42!'`, `const password = "Sky42!";`, `const password = "a\"Sky42!";`, `$cfg.Password = "Sky42!"`, "DB_PASSWORD =\n\"Sky42!\"", `{"api_key": "Sky42!"}`} {
		for depth := 0; depth <= 4; depth++ {
			if got := redacted(s, &n); strings.Contains(got, "Sky42") {
				t.Fatalf("depth %d not redacted: %q", depth, got)
			}
			raw, _ := json.Marshal(map[string]string{"command": s})
			s = string(raw)
		}
	}
	// QC244: PowerShell's own escapes and here-strings at every depth.
	for _, s := range []string{`$cfg.Password = """Sky42!"`, `$cfg.Password = "a""Sky42!"`, "$cfg.Password = \"a`\"Sky42!\"", "$cfg.Password = @'\nSky42!\n'@", "$cfg.Password = @\"\nSky42!\n\"@", "$password = @' \t\r\nSky42!\r\n'@"} {
		for depth := 0; depth <= 4; depth++ {
			if got := redacted(s, &n); strings.Contains(got, "Sky42") {
				t.Fatalf("depth %d not redacted: %q", depth, got)
			}
			raw, _ := json.Marshal(map[string]string{"command": s})
			s = string(raw)
		}
	}
	// QC245: PowerShell values ending in a literal backslash, at every depth.
	for _, s := range []string{`$cfg.Password = "Sky42!\"`, "$cfg.Password = \"Sky42!`\\\"", `$env:DB_PASSWORD = "a\\Sky42!\"`} {
		for depth := 0; depth <= 4; depth++ {
			if got := redacted(s, &n); strings.Contains(got, "Sky42") {
				t.Fatalf("depth %d not redacted: %q", depth, got)
			}
			raw, _ := json.Marshal(map[string]string{"command": s})
			s = string(raw)
		}
	}
	// An indexed key whose closing quote falls just past the tool-input cut: redacted before the cut.
	cmd, _ := json.Marshal(map[string]any{"type": "assistant", "message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]string{"command": strings.Repeat(" ", 360) + "$cfg['Password'] = 'hunter2!'"}}}}})
	if sess, err := ParseTranscript(strings.NewReader(string(cmd)+"\n"), "s1"); err != nil || strings.Contains(sess.Body, "hunter2") {
		t.Fatalf("indexed key survived the cut: %v %q", err, sess.Body)
	}
	start := time.Now()
	redacted(strings.Repeat("$password = @'\n", 100000)+"x\n'@", &n)
	// Linear: each of the quoted patterns reads the 1.5 MB once (about 0.25 s each on a small server for 100,000 near-matches);
	// the quadratic pairing this guards against (QC234-2) took hours on this input.
	if time.Since(start) > 15*time.Second {
		t.Fatalf("here-string openers took %v", time.Since(start))
	}
	// QC228-1: a literal that only starts like a placeholder is a literal.
	for s, word := range map[string]string{`DB_PASSWORD='%blue42!'`: "blue42", `password: "$tr0ng!x"`: "tr0ng", `token: "<3hunter"`: "3hunter", `password: "${PASS:-hunter2}"`: "hunter2"} {
		if got := redacted(s, &n); strings.Contains(got, word) || !strings.Contains(got, "[REDACTED:") {
			t.Fatalf("not redacted: %q", got)
		}
	}
}

// A record a redacted value named is still listed: ids are read from each raw line before redaction.
func TestRawRefsBeforeRedaction(t *testing.T) {
	id := "rec_01k8z3abcdefghjkmnpqrstvwx"
	line := `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"{\"password\":\"x ` + id + `\"}"}]}}`
	sess, err := ParseTranscript(strings.NewReader(line+"\n"), "id")
	if err != nil || !strings.Contains(sess.Body, "["+id+"]") {
		t.Fatalf("dependency lost: %v %s", err, sess.Body)
	}
}

// Quoted passwords go whole: a narrower rule matching their start, or an escaped quote inside a JSON-escaped one.
func TestQuotedPasswordWhole(t *testing.T) {
	n := 0
	for in, leak := range map[string]string{
		`DB_PASSWORD='Abc123456789\privateTail'`:   "privateTail",
		`{"cmd":"DB_PASSWORD=\"p\\\"ass\" ./run"}`: `ass\`,
	} {
		if got := redacted(in, &n); strings.Contains(got, leak) || !strings.Contains(got, "[REDACTED:") {
			t.Fatalf("leaked %q: %q", leak, got)
		}
	}
}
