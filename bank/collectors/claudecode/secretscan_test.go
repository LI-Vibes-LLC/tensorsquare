package main

import (
	"encoding/json"
	"math/rand"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

type corpusFile struct {
	Redact []struct {
		Text   string `json:"text"`
		Secret string `json:"secret"`
	} `json:"redact"`
	Keep []string `json:"keep"`
}

func encCommand(s string) string {
	raw, _ := json.Marshal(map[string]string{"command": s})
	return string(raw)
}

// The corpus the server's tests run too (apps/server/test/fixtures/secret-corpus.json).
func TestSharedSecretCorpus(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "apps", "server", "test", "fixtures", "secret-corpus.json"))
	if err != nil {
		t.Fatal(err)
	}
	var c corpusFile
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	if len(c.Redact) < 50 {
		t.Fatalf("corpus too small: %d", len(c.Redact))
	}
	for _, rc := range c.Redact {
		s := rc.Text
		for depth := 0; depth <= 4; depth++ {
			out, n := redact(s)
			if strings.Contains(out, rc.Secret) || n == 0 {
				t.Errorf("depth %d: %q -> %q (%d)", depth, s, out, n)
			}
			if again, _ := redact(out); strings.Contains(again, rc.Secret) {
				t.Errorf("depth %d second pass: %q", depth, again)
			}
			s = encCommand(s)
		}
	}
	for _, s := range c.Keep {
		for depth := 0; depth <= 4; depth++ {
			if out, _ := redact(s); out != s {
				t.Errorf("depth %d: kept text changed: %q -> %q", depth, s, out)
			}
			s = encCommand(s)
		}
	}
}

// Random literals in every style, written the way each language would, at JSON depths 0-3: the core never survives.
func TestGeneratedSecretLiterals(t *testing.T) {
	r := rand.New(rand.NewSource(20261026))
	names := []string{"DB_PASSWORD", "$env:API_TOKEN", "$cfg.Password", `cfg["password"]`, "cfg['apiKey']", "${env:DB-PASSWORD}", "apiKey", `"secret"`, "client_secret", "$global:authToken"}
	ops := []string{"=", " = ", ": ", " := ", " =\n", "\t=\t", " == "}
	chars := []rune("abcXYZ019 !#%&()*+,-./;<>?@[]^_{|}~\"'`\\$")
	esc := func(v, set string, with func(rune) string) string {
		var b strings.Builder
		for _, c := range v {
			if strings.ContainsRune(set, c) {
				b.WriteString(with(c))
			} else {
				b.WriteRune(c)
			}
		}
		return b.String()
	}
	bs := func(c rune) string { return `\` + string(c) }
	styles := []func(string) (string, bool){
		func(v string) (string, bool) { return `"` + esc(v, "\\\"$`", bs) + `"`, true },
		func(v string) (string, bool) { return "'" + v + "'", !strings.Contains(v, "'") },
		func(v string) (string, bool) { return "$'" + esc(v, `\'`, bs) + "'", true },
		func(v string) (string, bool) {
			return `"` + esc(v, "`\"$", func(c rune) string {
				if c == '"' {
					return `""`
				}
				return "`" + string(c)
			}) + `"`, true
		},
		func(v string) (string, bool) { return "'" + strings.ReplaceAll(v, "'", "''") + "'", true },
		func(v string) (string, bool) { return `"` + esc(v, `\"`, bs) + `"`, true },
		func(v string) (string, bool) {
			return "`" + strings.ReplaceAll(esc(v, "\\`", bs), "${", `\${`) + "`", true
		},
		func(v string) (string, bool) { return "@'\n" + v + "\n'@", !strings.Contains(v, "'@") },
		func(v string) (string, bool) {
			return "@\"\n" + esc(v, "`$", func(c rune) string { return "`" + string(c) }) + "\n\"@", !strings.Contains(v, `"@`)
		},
	}
	checked := 0
	for n := 0; n < 2000; n++ {
		core := "Q" + strconv.FormatInt(r.Int63n(1e9), 36) + "Z" + strconv.Itoa(n)
		noise := func() string {
			var b strings.Builder
			for range r.Intn(6) {
				b.WriteRune(chars[r.Intn(len(chars))])
			}
			return b.String()
		}
		value := noise() + core + noise()
		lit, ok := styles[r.Intn(len(styles))](value)
		if !ok {
			continue
		}
		line := []string{"", "echo start; ", "  "}[r.Intn(3)] + names[r.Intn(len(names))] + ops[r.Intn(len(ops))] + lit + []string{"", ";", " # done", "\nnext line"}[r.Intn(4)]
		s := line
		for depth := 0; depth <= 3; depth++ {
			if out, _ := redact(s); strings.Contains(out, core) {
				t.Fatalf("depth %d: %q -> %q", depth, s, out)
			}
			checked++
			s = encCommand(s)
		}
	}
	if checked < 5000 {
		t.Fatalf("only %d checked", checked)
	}
}

// Linear time on hostile input.
func TestSecretScannerLinear(t *testing.T) {
	for label, s := range map[string]string{
		"repeated unclosed double":               strings.Repeat(`password = "x`, 50000),
		"repeated sites":                         strings.Repeat("password password ", 50000),
		"here-string openers":                    strings.Repeat("$password = @'\n", 50000),
		"PowerShell comment openers":             strings.Repeat("password = <# ", 50000),
		"PowerShell shared closer, long value":   strings.Repeat("password = <# ", 50000) + "#> \"" + strings.Repeat("x", 50000) + "\"",
		"PowerShell shared closer, deep casts":   strings.Repeat("password = <# ", 20000) + "#> " + strings.Repeat("[string]", 20000) + "'x'",
		"PowerShell shared closer":               strings.Repeat("password = <# ", 50000) + "#>" + strings.Repeat(" ", 50000) + "\"x\"",
		"commented YAML headers, long body":      strings.Repeat("password: | # c ", 40000) + "\n  " + strings.Repeat("x", 1000000),
		"YAML headers on one line":               strings.Repeat("password: | ", 20000),
		"YAML headers with comments on one line": strings.Repeat("password: | # c ", 15000),
		"nested YAML block headers": func() string {
			var b strings.Builder
			for i := 0; i < 30000; i++ {
				b.WriteString(strings.Repeat(" ", i%300) + "password: |\n")
			}
			return b.String()
		}(),
		"PowerShell casts": strings.Repeat("password = [string]", 40000),
		"backtick run":     `password = "` + strings.Repeat("`", 100000),
		"backslash run":    `password = '` + strings.Repeat(`\`, 100000),
		"deep escapes":     strings.Repeat(`\`, 200000),
		"adjacent":         strings.Repeat(`password = "" `, 30000),
		"adjacent sites":   strings.Repeat(`"password = " `, 30000),
		"types":            strings.Repeat(`password: "a" `, 30000),
		"joined":           "PASSWORD=" + strings.Repeat(`a"b"`, 30000),
		"joined sites":     strings.Repeat(`PASSWORD=a"`, 30000),
	} {
		start := time.Now()
		secretAssignmentSpans(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%s: %v", label, d)
		}
	}
}

// QC252: spans stay inside the text, continuations, neighbours, long values.
func TestSecretScannerEdges(t *testing.T) {
	for _, s := range []string{`password=""abc\`, `password=''x\`, `password="\`, `PASSWORD=pre"x\`, `password: "a" =`, `password = r"" "`} {
		for depth := 0; depth <= 3; depth++ {
			for _, sp := range secretAssignmentSpans(s) {
				if sp.start < 0 || sp.end > len(s) || sp.end <= sp.start {
					t.Errorf("%q: span %v", s, sp)
				}
			}
			redact(s)
			s = encCommand(s)
		}
	}
	for _, cont := range []string{"\\\n", "`\n", "^\r\n"} {
		s := "password =" + strings.Repeat(" "+cont, 2100) + `"hunter2Q"`
		for _, in := range []string{s, encCommand(s)} {
			if out, _ := redact(in); strings.Contains(out, "hunter2Q") {
				t.Errorf("continuations %q: value kept", cont)
			}
		}
	}
	keep, _ := json.Marshal(map[string]string{"command": `DB_PASSWORD="$DB_PASS"`, "note": "keep me"})
	if out, _ := redact(string(keep)); out != string(keep) {
		t.Errorf("neighbours: %q -> %q", keep, out)
	}
	long := strings.Repeat("x", 6000)
	for _, s := range []string{`password = "` + long + `Qtail" and then`, `password = "` + long + `Qtail`} {
		if out, _ := redact(s); strings.Contains(out, "Qtail") {
			t.Errorf("long value kept its tail")
		}
	}
}

// QC253: joined contents past the limit, raw-literal openers, concatenation chains.
func TestSecretScannerQC253(t *testing.T) {
	for _, n := range []int{505, 506, 507, 508, 509, 510, 600} {
		p := "{{" + strings.Repeat("A", n) + "}}"
		for _, s := range []string{"PASSWORD='" + p + "'hunter2Q", `password = "` + p + `" "hunter2Q"`, "password = '" + p + "' + 'hunter2Q'"} {
			for depth := 0; depth <= 2; depth++ {
				if out, _ := redact(s); strings.Contains(out, "hunter2Q") {
					t.Errorf("%d depth %d: value kept", n, depth)
				}
				s = encCommand(s)
			}
		}
	}
	for label, s := range map[string]string{
		"rust raw":           strings.Repeat(`password = r#"`, 30000),
		"c++ raw":            strings.Repeat(`password = R"x(`, 30000),
		"concatenation":      "password = " + strings.Repeat(`"a" + `, 30000),
		"comments in parens": "password = (" + strings.Repeat("\"\" # c\n", 30000),
		"annotations":        strings.Repeat(`password: "a" = `, 30000),
	} {
		start := time.Now()
		redact(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%s: %v", label, d)
		}
	}
}

// QC254: distinct raw delimiters, escape hints, comments, annotations; exact raw closers.
func TestSecretScannerQC254(t *testing.T) {
	build := func(n int, f func(int) string) string {
		var b strings.Builder
		for k := range n {
			b.WriteString(f(k))
		}
		return b.String()
	}
	for label, s := range map[string]string{
		"distinct c++ delimiters": build(32000, func(n int) string { return `password = R"x` + strconv.Itoa(n) + `( ) ` }),
		"rust hashes":             build(2000, func(n int) string { return "password = r" + strings.Repeat("#", n%255) + `"a" ` }),
		"c# raw quotes":           build(2000, func(n int) string { return `password = $"` + strings.Repeat(`"`, 3+n%200) + "a " }),
		"escape hints":            strings.Repeat(`"pass\x77ord" \x41 `, 40000),
		"block comments":          strings.Repeat("password = /* ", 40000),
		"annotation brackets":     strings.Repeat("password: "+strings.Repeat("[", 100)+" ", 5000),
		"bare line breaks":        "password = \"\"\n" + strings.Repeat("\"a\"\n", 40000),
	} {
		start := time.Now()
		redact(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%s: %v", label, d)
		}
	}
	for _, n := range []int{1, 16, 17, 100, 255} {
		h := strings.Repeat("#", n)
		if out, _ := redact("let password = r" + h + `"a"` + strings.Repeat("#", n-1) + ` hunter2Q"` + h + "; ok"); strings.Contains(out, "hunter2Q") {
			t.Errorf("%d hashes: value kept", n)
		}
		if out, _ := redact("let password = r" + h + `"hunter2Q"` + h + "; keep me"); !strings.Contains(out, "; keep me") {
			t.Errorf("%d hashes: text after the closer lost: %q", n, out)
		}
	}
	if out, _ := redact(`var password = $$"""a"" hunter2Q"""; keep me`); strings.Contains(out, "hunter2Q") || !strings.Contains(out, "; keep me") {
		t.Errorf("c# raw: %q", out)
	}
}

// QC255: comment chains, escaped quotes after annotations, Go raw strings, C# runs past 256, non-ASCII names.
func TestSecretScannerQC255(t *testing.T) {
	n := 8000
	timed := func(label, s string) string {
		start := time.Now()
		out, _ := redact(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%s: %v", label, d)
		}
		return out
	}
	if out := timed("comment chain", strings.Repeat("password = /* ", n)+"*/"+strings.Repeat(" /* ok */", n)+` "hunter2Q"`); strings.Contains(out, "hunter2Q") {
		t.Errorf("comment chain: value kept")
	}
	timed("escaped quotes after annotations", strings.Repeat(`password: \" = `, n*4))
	timed("line comments after operators", strings.Repeat("password = // c\n", n*4))
	timed("nested parentheses", "password = "+strings.Repeat("(", n*4)+`"x"`)
	timed("interpolations", "password = `"+strings.Repeat("${`", n*2))
	timed("quoted names", strings.Repeat(`"pass\x77ord" `, n*4))
	if out, _ := redact("password := `hunter2Q\\`; fmt.Println(\"keep me\")"); strings.Contains(out, "hunter2Q") || !strings.Contains(out, `fmt.Println("keep me")`) {
		t.Errorf("go raw: %q", out)
	}
	q := func(n int) string { return strings.Repeat(`"`, n) }
	if out, _ := redact("var password = $" + q(258) + "a" + q(256) + " hunter2Q " + q(258) + "; keep me"); strings.Contains(out, "hunter2Q") || !strings.Contains(out, "; keep me") {
		t.Errorf("c# 258 quotes: %q", out)
	}
	if out, _ := redact("var password = " + strings.Repeat("$", 300) + `"""hunter2Q""";`); strings.Contains(out, "hunter2Q") {
		t.Errorf("c# 300 dollars: value kept")
	}
	if out, _ := redact(`cfg["` + strings.Repeat("é", 60) + `pass\x77ord"] = "hunter2Q"`); strings.Contains(out, "hunter2Q") {
		t.Errorf("non-ASCII name: value kept")
	}
}

// QC256: many nested assignment templates stay linear.
func TestSecretScannerQC256(t *testing.T) {
	for _, n := range []int{2000, 8000} {
		s := strings.Repeat("password = `${", n) + "'x'" + strings.Repeat("}`", n)
		start := time.Now()
		redact(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%d nested sites: %v", n, d)
		}
	}
	for _, p := range [][2]string{{`password = f"{`, `}"`}, {`password = $"{`, `}"`}, {`password = $@"{`, `}"`}} {
		s := strings.Repeat(p[0], 8000) + "'x'" + strings.Repeat(p[1], 8000)
		start := time.Now()
		redact(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%s nested sites: %v", p[0], d)
		}
	}
	start := time.Now()
	redact(strings.Repeat("password = `${", 16000))
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("unclosed nested sites: %v", d)
	}
}

// QC258: unclosed regex classes and $ runs inside interpolations stay linear.
func TestSecretScannerQC258(t *testing.T) {
	for _, s := range []string{"password = `${" + strings.Repeat(" /[", 16000) + "}abc`", `var password = $"{` + strings.Repeat("$", 32000) + `}"`, `var password = $"{` + strings.Repeat(" $@", 16000) + `}"`} {
		start := time.Now()
		redact(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%.20s (%d bytes): %v", s, len(s), d)
		}
	}
}

// QC259: regex budget under nested sites, long C# raw delimiters, malformed \N{ runs.
func TestSecretScannerQC259(t *testing.T) {
	q := func(k int) string { return strings.Repeat(`"`, k) }
	var raw strings.Builder
	raw.WriteString("var password = $" + q(20000))
	for range 8 {
		raw.WriteString("a" + q(19999))
	}
	raw.WriteString("b")
	for _, s := range []string{strings.Repeat("password = `${", 4000) + strings.Repeat(" /[", 4000) + "}abc`", raw.String(), `cfg["` + strings.Repeat(`\N{`, 40000) + `"] = "x"`} {
		start := time.Now()
		redact(s)
		if d := time.Since(start); d > 3*time.Second {
			t.Errorf("%.20s (%d bytes): %v", s, len(s), d)
		}
	}
}

// QC260: closing-brace runs in C# raw interpolations stay linear.
func TestSecretScannerQC260(t *testing.T) {
	m := 32000
	s := "var password = " + strings.Repeat("$", m) + `"""` + strings.Repeat("{", m) + strings.Repeat(strings.Repeat("}", m-1)+"x", 4)
	start := time.Now()
	redact(s)
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("closing-brace runs (%d bytes): %v", len(s), d)
	}
}
