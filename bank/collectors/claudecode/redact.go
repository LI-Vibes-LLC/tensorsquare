package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strings"
)

// Credentials are replaced before anything leaves the PC. The server applies the same rules
// again as a backstop (apps/server/src/ingest.ts); keep the two lists in step.

type redaction struct {
	name string
	re   *regexp.Regexp
}

var redactions = []redaction{
	{"private-key", regexp.MustCompile(`-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)`)},
	{"api-key", regexp.MustCompile(`\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}`)},
	{"aws-key", regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
	{"github-token", regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}`)},
	{"slack-token", regexp.MustCompile(`\bxox[abposr]-[A-Za-z0-9-]{10,}`)},
	{"google-key", regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}\b`)},
	{"stripe-key", regexp.MustCompile(`\b(?:sk|rk)_live_[0-9A-Za-z]{20,}`)},
	{"jwt", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`)},
	{"tensorbank-credential", regexp.MustCompile(`\btb(?:at|rt|ac|cs|dv|s)_[A-Za-z0-9_-]{20,}`)},
	// Standard Webhooks signing secrets (as secrets.ts).
	{"webhook-secret", regexp.MustCompile(`\bwhsec_[A-Za-z0-9+/]{32,}={0,2}`)},
}

// Go's RE2 has no lookahead, so assignments are matched broadly and the value is checked in code:
// it must be 12+ characters mixing letters and digits, like the server's rule.
// Quotes may be JSON-escaped (\"), as in tool inputs.
// awsAssignment matches AWS credential settings (AWS_SECRET_ACCESS_KEY=…, aws_session_token = …,
// secretAccessKey: "…"), inside longer names too. Mirrors AWS_ASSIGNMENT in the server's secrets.ts.
var awsAssignment = regexp.MustCompile(`(?i)((?:secret[_-]?access[_-]?key|session[_-]?token|security[_-]?token)\\?["']?\s*[:=]\s*\\?["']?)([^\s"'` + "`" + `,;()\\]{8,})`)

// urlPassword matches a password in a URL's user info (postgresql://user:password@host): the
// password goes, the scheme, user and host stay. Mirrors URL_PASSWORD in the server's secrets.ts.
var urlPassword = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]{1,30}://[^\s:/?#@"'<>\[\]]{0,256}:)([^\s/?#@"'<>]{1,512})@`)

// urlPasswordPlaceholder is a URL password left alone: a whole environment variable ($DB_PASS,
// ${db_pass}) or redaction marker; $tr0ngPass123 is a password that happens to start with $.
var urlPasswordPlaceholder = regexp.MustCompile(`^(?:\$(?:\{\w+\}|[A-Z_][A-Z0-9_]*)|\[REDACTED:[\w-]+\]|%5[Bb]REDACTED(?::|%3[Aa])[\w-]+%5[Dd])$`)

// cookieStart finds a Cookie or Set-Cookie header and curl's -b / --cookie argument. The whole value
// goes: a header inside a quoted argument up to that quote, else to the end of the line; curl's
// argument to its closing quote when quoted, else to the next space. Only values with name=value
// pairs count. Mirrors redactCookies in the server's secrets.ts.
// cookieStart: a Cookie or Set-Cookie header (any case); or curl's option, matched case-sensitively as
// curl parses it: --cookie, then a gap or =; or -b, alone or ending a cluster of curl's argument-less
// short options (-sSb, -sSpb, -ab), then a gap or its value attached (-bsid=…, -sSb"sid=…"). Options
// taking an argument can't come before b (-obar=1 is an output file; -Dbar=1 no curl option).
var cookieStart = regexp.MustCompile("(?i:\\b(?:set-)?cookie\\s*:)|(?:^|\\s)(?:--cookie(?:(?:[ \\t]|[\\\\`^]\\r?\\n)+|=)|-[0-9#:aBfgGhiIjJklLMnNOpqRsSvVZ]*b(?:[ \\t]|[\\\\`^]\\r?\\n)*)")

var cookieHeaderEnd = regexp.MustCompile(`(?i)cookie\s*:$`)

// cookiePlaceholder is a cookie value that is only a redaction marker or a single shell variable.
var cookiePlaceholder = regexp.MustCompile(`^[\s\\"']*(?:\[REDACTED:[\w-]+\]|\$(?:\{\w+\}|\w+))[\s\\"']*$`)

// openingQuote returns the quote (with the backslashes escaping it) just before at, if any.
func openingQuote(s string, at int) string {
	i := at - 1
	if i < 0 || (s[i] != '"' && s[i] != '\'') {
		return ""
	}
	j := i
	for j > 0 && s[j-1] == '\\' {
		j--
	}
	return s[j : i+1]
}

// cookieMax is how far a cookie value may run at least; it always may run to the end of its
// (continued) line, so a value is never cut short with its tail left in place.
const cookieMax = 8192

// closingQuote is where quote q (exactly that escaped) next closes from i, or -1 within the cap.
func closingQuote(s string, i int, q string, limit int) int {
	for j := i; j < len(s) && j < limit; j++ {
		// Inside PowerShell double quotes, ` escapes the next character (`" doesn't close them), at any
		// JSON-escaping depth too (`\" inside a JSON string).
		if strings.HasSuffix(q, `"`) && s[j] == '`' {
			j++
			for j < limit && s[j] == '\\' {
				j++
			}
			continue
		}
		if s[j] != q[len(q)-1] {
			continue
		}
		k := 0
		for j-k-1 >= i && s[j-k-1] == '\\' {
			k++
		}
		if k == len(q)-1 {
			return j - k
		}
	}
	return -1
}

// skipGap skips spaces, tabs and line continuations from i: what separates -b from its argument.
func skipGap(s string, i int) int {
	for {
		switch {
		case i < len(s) && (s[i] == ' ' || s[i] == '\t'):
			i++
		case continuationAt(s, i) > 0:
			i += continuationAt(s, i)
		default:
			return i
		}
	}
}

// shellWordEnd is where the shell word starting at i ends: at unquoted whitespace or a line break,
// taking in quoted pieces (JSON-escaped too), escaped characters and line continuations (with the
// indentation after them: PowerShell's ` and cmd's ^ too). Bounded by limit.
func shellWordEnd(s string, i, limit int) int {
	j := i
	for j < limit {
		if continuationAt(s, j) > 0 {
			j = skipGap(s, j)
			continue
		}
		ch := s[j]
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			return j
		}
		// PowerShell's ` and cmd's ^ escape the next character (an escaped space doesn't end the word).
		if (ch == '`' || ch == '^') && j+1 < limit {
			j += 2
			continue
		}
		k := j
		for k < limit && s[k] == '\\' {
			k++
		}
		switch {
		case k < limit && (s[k] == '"' || s[k] == '\''):
			q := s[j : k+1]
			c := closingQuote(s, k+1, q, limit)
			if c < 0 {
				return limit
			}
			j = c + len(q)
		case k > j:
			j = k + 1 // escaped characters
		default:
			j++
		}
	}
	return limit
}

// logicalLineEnd is the end of the line at i, continued lines included.
func logicalLineEnd(s string, i int) int {
	for j := i; j < len(s); j++ {
		if c := continuationAt(s, j); c > 0 {
			j += c - 1
			continue
		}
		if s[j] == '\r' || s[j] == '\n' {
			return j
		}
	}
	return len(s)
}

func redactCookies(s string, n *int) string {
	var out strings.Builder
	at, pos := 0, 0
	// The scan runs forward, so the end of the current logical line is found once per line.
	lineEnd := -1
	capAt := func(i int) int {
		if i >= lineEnd {
			lineEnd = logicalLineEnd(s, i)
		}
		return max(min(len(s), i+cookieMax), lineEnd)
	}
	for pos < len(s) {
		loc := cookieStart.FindStringIndex(s[pos:])
		if loc == nil {
			break
		}
		start, i := pos+loc[0], skipGap(s, pos+loc[1])
		var end int
		if cookieHeaderEnd.MatchString(s[start : pos+loc[1]]) {
			if q := openingQuote(s, start); q != "" {
				limit := capAt(i)
				c := closingQuote(s, i, q, limit)
				if c < 0 {
					end = limit
				} else if w := shellWordEnd(s, c+len(q), capAt(c+len(q))); w == c+len(q) {
					end = c
				} else {
					end = w
				}
			} else {
				end = logicalLineEnd(s, i)
			}
		} else {
			end = shellWordEnd(s, i, capAt(i))
		}
		pos = max(i, end)
		if pos == start {
			pos++
		}
		value := s[i:end]
		// Left alone: no name=value pair, or nothing but a redaction marker or one variable ($COOKIE).
		if !strings.Contains(value, "=") || cookiePlaceholder.MatchString(value) {
			continue
		}
		out.WriteString(s[at:i])
		out.WriteString("[REDACTED:cookie]")
		at = end
		*n++
	}
	if at == 0 {
		return s
	}
	out.WriteString(s[at:])
	return out.String()
}

var awsKeyLike = regexp.MustCompile(`^[A-Za-z0-9/+=]+$`)

// awsValue reports whether an AWS setting's value is a credential: key-like (16+ base64
// characters) or letters and digits mixed.
func awsValue(v string) bool {
	if strings.HasPrefix(v, "[REDACTED:") || strings.HasPrefix(v, "$") {
		return false
	}
	return (len(v) >= 16 && awsKeyLike.MatchString(v)) || (hasDigit.MatchString(v) && hasLetter.MatchString(v))
}

// A quoted literal assigned to a secret-named setting (DB_PASSWORD='Lemon42!') is taken whatever its length or mix, in
// any quoting style and at any depth of JSON encoding: secretscan.go (secretAssignmentSpans).

var assignment = regexp.MustCompile(`(?i)((?:api[_-]?key|secret|password|passwd|token|client[_-]?secret|auth[_-]?token)\\?["']?\s*(?:&&=|\|\|=|\?\?=|[?:!+.|]?=|:)\s*\\?["']?)([^\s"'` + "`" + `,;()\\]{12,})`)

// Object keys whose string values are credentials whatever they look like ({"password": "..."}).
// secretSuffixes are credential settings, which end the name whatever comes before it
// (DATABASE_PASSWORD, dbPassword, MY_AWS_SECRET_ACCESS_KEY), as in assignment and awsAssignment. Mirrors SECRET_SUFFIXES in the server's secrets.ts.
const secretSuffixes = `secret[_-]?access[_-]?key|session[_-]?token|security[_-]?token|password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|cookie`

var secretKey = regexp.MustCompile(`(?i)^(?:` + secretNames + `)$|(?:` + secretSuffixes + `)$`)
var redactionMarker = regexp.MustCompile(`^\[REDACTED:[a-z0-9-]{1,40}\]$`)

// bareMarker is an unquoted marker in a value's place.
var bareMarker = regexp.MustCompile(`^\[REDACTED:[a-z0-9-]{1,40}\]`)

// A quoted secret-named field inside text: JSON or a dict printed in a tool result or message
// ({"password": "hunter2"}, {'token': 123456}), also JSON-escaped once or more inside another
// string ({\"password\":\"hunter2\"}). Any length counts: the field name says what it is. The key
// is found by secretFieldKey (RE2 has no back-references, so the matching backslashes and quote
// are checked in code); the value is scanned by secretFields. Mirrors the server's secrets.ts.
const secretNames = `password|passwd|pass|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|api[_-]?key|apikey|(?:proxy[_-]?)?authorization|private[_-]?key|credentials?|cookie|set[_-]?cookie|(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:aws[_-]?)?session[_-]?token|(?:aws[_-]?)?security[_-]?token`

// Every quoted field name is matched (group 3: the name as written), then decoded (JSON escapes
// such as w included: {"password": ...} is a password) and checked against secretKey.
// Names may be fully \u-escaped at every supported depth, so the raw bound is generous; the decoded
// name must still be exactly a secret name. Whitespace around the colon may be real or escaped.
var secretFieldKey = regexp.MustCompile(`(\\{0,63})(["'])([\w\\.: -]+?)(\\{0,63})(["'])(?:\s|\\+[nrt])*:(?:\s|\\+[nrt])*`)
var unicodeEscape = regexp.MustCompile(`\\+u([0-9a-fA-F]{4})`)
var otherEscape = regexp.MustCompile(`\\+(.)`)

// decodeFieldName decodes a field name as written in (possibly escaped) JSON text.
func decodeFieldName(raw string) string {
	s := unicodeEscape.ReplaceAllStringFunc(raw, func(m string) string {
		var r rune
		fmt.Sscanf(m[len(m)-4:], "%04x", &r)
		return string(r)
	})
	return otherEscape.ReplaceAllString(s, "$1")
}

var fieldNumber = regexp.MustCompile(`^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?`)

// fieldSpan is one value to redact: a string's contents, a number, or (fail closed) a whole value and
// what follows. open and close are written around the marker so the text stays well formed: a number
// or a failed value becomes a string quoted like its key ("[REDACTED:field]", which later passes,
// and JSON decoding and re-encoding, read as a redacted string), an unterminated string gets its
// closing delimiter. Both empty for a string's contents, which are left alone if already a marker.
type fieldSpan struct {
	start, end  int
	open, close string
}

// secretFields replaces the values of quoted secret-named fields found in text. Each nesting level
// of JSON-escaping doubles the backslashes before quotes (0, 1, 3, 7, 15, 31, 63): at a level with L of them, a
// quote preceded by k backslashes ends the string when k % (2L+2) == L; any other count is an
// escaped character. An unterminated string runs to the end of the line (fail closed).
func secretFields(s string, n *int) string {
	var spans []fieldSpan
	last := 0 // end of the previous value: keys inside it were part of it
	for _, m := range secretFieldKey.FindAllStringSubmatchIndex(s, -1) {
		if m[0] < last {
			continue
		}
		keyBS, keyQ := s[m[2]:m[3]], s[m[4]:m[5]]
		// The name as written may be fully \u-escaped at depth 63 (68 characters a letter): at most 4,500.
		if m[7]-m[6] > 4500 || keyBS != s[m[8]:m[9]] || keyQ != s[m[10]:m[11]] || !escapeLevel(len(keyBS)) || !secretKey.MatchString(decodeFieldName(s[m[6]:m[7]])) {
			continue
		}
		wrap, mark := keyBS+keyQ, len(spans)
		end := scanFieldValue(s, m[1], wrap, &spans, 0)
		if end == -1 || !endsValue(s, end, len(keyBS), keyQ[0]) {
			// A value that can't be read (a variable, an unknown form) or that runs on past what was
			// read (null-secret, 123/abc): it and the rest of its line go.
			spans = spans[:mark]
			from := end
			if end == -1 {
				from = m[1]
			}
			end = len(s)
			if nl := strings.IndexByte(s[from:], '\n'); nl >= 0 {
				end = from + nl
			}
			if end > m[1] {
				spans = append(spans, fieldSpan{m[1], end, wrap, wrap})
			}
		}
		if end > m[1] {
			last = end
		}
	}
	var out strings.Builder
	pos := 0
	for _, sp := range spans {
		if sp.open == "" && sp.close == "" && redactionMarker.MatchString(s[sp.start:sp.end]) {
			continue // already redacted
		}
		out.WriteString(s[pos:sp.start] + sp.open + "[REDACTED:field]" + sp.close)
		pos = sp.end
		*n++
	}
	out.WriteString(s[pos:])
	return out.String()
}

// endsValue reports whether a field's value really ends at i, in text whose keys have L backslashes
// before their quote q: at the end of the line or text, at a separator or closing bracket, at
// whitespace escaped for this level (\n inside a string), or at the end of the string this JSON
// sits in. That string is delimited by the key's own quote at a lower level, and the outer text
// must carry on after it: a different quote, or another literal, is not its end (an empty
// single-quoted value followed by 'hunter2').
func endsValue(s string, i, L int, q byte) bool {
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	if i >= len(s) || strings.IndexByte("\r\n,}]);`", s[i]) >= 0 {
		return true
	}
	k := 0
	for i+k < len(s) && s[i+k] == '\\' {
		k++
	}
	if i+k >= len(s) {
		return false
	}
	c := s[i+k]
	n := (L + 1) / 2 // backslashes that escape a character at this level
	if L > 0 && k > 0 && (c == 'n' || c == 'r' || c == 't') && k%(2*n) == n {
		return true
	}
	if c != q || k >= L || !escapeLevel(k) {
		return false
	}
	j := i + k + 1
	for j < len(s) && (s[j] == ' ' || s[j] == '\t') {
		j++
	}
	return j >= len(s) || strings.IndexByte("\r\n,}]);`", s[j]) >= 0
}

// scanString reads a quoted string at `at` with its own delimiter (0/1/3/7 backslashes and a quote,
// independent of the key's: {"password": 'x'}): the contents' span and the index after it; ok is
// false if no string starts there. Unterminated (closed false): the contents and next run to the end of
// the line.
func scanString(s string, at int) (start, stop, next int, ok, closed bool) {
	vb := 0
	for at+vb < len(s) && s[at+vb] == '\\' {
		vb++
	}
	if at+vb >= len(s) || (s[at+vb] != '"' && s[at+vb] != '\'') || !escapeLevel(vb) {
		return 0, 0, 0, false, false
	}
	L, q := vb, s[at+vb]
	start = at + L + 1
	for j := start; j < len(s) && s[j] != '\n'; j++ {
		if s[j] != q {
			continue
		}
		k := 0
		for j-1-k >= start && s[j-1-k] == '\\' {
			k++
		}
		if k%(2*L+2) == L {
			return start, j - L, j + 1, true, true
		}
	}
	stop = len(s)
	if nl := strings.IndexByte(s[start:], '\n'); nl >= 0 {
		stop = start + nl
	}
	return start, stop, stop, true, false
}

// scanFieldValue scans one value of a secret field at `at`, appends the spans to redact, and
// returns the index just after the value, or -1 if no value starts there. Strings and numbers are
// redacted; null, true and false hold nothing; inside an array or object (up to 8 deep) every value
// is secret too ({"Authorization": ["Basic ..."]}, {"password": [null, "x"]}, {"token": {"v": "x"}}).
// A container that is too deep or not well formed is redacted from its start to the end of the
// text (fail closed).
func scanFieldValue(s string, at int, keyWrap string, spans *[]fieldSpan, depth int) int {
	if start, stop, next, ok, closed := scanString(s, at); ok {
		// Inside a container an unfinished string means its end can't be found: the container fails closed.
		if !closed && depth > 0 {
			return -1
		}
		if !closed {
			// Unterminated: its contents (to the end of the line) go, and the string is closed with its own delimiter.
			*spans = append(*spans, fieldSpan{start, stop, "", s[at:start]})
		} else if stop > start {
			*spans = append(*spans, fieldSpan{start, stop, "", ""})
		}
		return next
	}
	if num := fieldNumber.FindString(s[at:]); num != "" {
		after := at + len(num)
		if after >= len(s) || !isWordOrDot(s[after]) {
			*spans = append(*spans, fieldSpan{at, after, keyWrap, keyWrap})
			return after
		}
		return -1
	}
	for _, lit := range []string{"null", "true", "false"} {
		if strings.HasPrefix(s[at:], lit) && (at+len(lit) >= len(s) || !isWordOrDot(s[at+len(lit)])) {
			return at + len(lit)
		}
	}
	// A marker left unquoted by an earlier version of this redactor holds nothing (and isn't a broken
	// array, which would fail closed again, to the end of the text). What follows it is still checked.
	if m := bareMarker.FindString(s[at:]); m != "" {
		return at + len(m)
	}
	if at >= len(s) || (s[at] != '[' && s[at] != '{') {
		return -1
	}
	open := s[at]
	mark := len(*spans)
	// Where a container that couldn't be parsed ends can't be known safely (brackets inside its
	// strings would fool any count), so the rest of the text goes.
	failClosed := func() int {
		*spans = (*spans)[:mark] // one span replaces what was found inside
		*spans = append(*spans, fieldSpan{at, len(s), keyWrap, keyWrap})
		return len(s)
	}
	if depth >= 8 {
		return failClosed()
	}
	// Pretty-printed JSON spans lines; inside a string its whitespace is escaped (\n, \t).
	space := func(i int) int {
		for i < len(s) {
			if strings.IndexByte(" \t\r\n", s[i]) >= 0 {
				i++
				continue
			}
			j := i
			for j < len(s) && s[j] == '\\' {
				j++
			}
			if j > i && j < len(s) && (s[j] == 'n' || s[j] == 'r' || s[j] == 't') {
				i = j + 1
				continue
			}
			return i
		}
		return i
	}
	closeCh := byte(']')
	if open == '{' {
		closeCh = '}'
	}
	i := space(at + 1)
	if i < len(s) && s[i] == closeCh {
		return i + 1
	}
	for {
		if open == '{' {
			_, _, next, ok, closed := scanString(s, i) // member names are kept; their values are secret
			if !ok || !closed {
				return failClosed()
			}
			i = space(next)
			if i >= len(s) || s[i] != ':' {
				return failClosed()
			}
			i = space(i + 1)
		}
		next := scanFieldValue(s, i, keyWrap, spans, depth+1)
		if next == -1 {
			return failClosed()
		}
		i = space(next)
		if i < len(s) && s[i] == ',' {
			i = space(i + 1)
			continue
		}
		if i < len(s) && s[i] == closeCh {
			return i + 1
		}
		return failClosed()
	}
}
func isWordOrDot(c byte) bool {
	return c == '.' || c == '_' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// escapeLevel reports whether n backslashes before a quote is a JSON-escaping level: 0, 1, 3, 7, 15, 31 or
// 63 (2^d - 1, six levels deep).
func escapeLevel(n int) bool {
	return n >= 0 && n <= 63 && (n+1)&n == 0
}

var hasDigit = regexp.MustCompile(`\d`)
var hasLetter = regexp.MustCompile(`[A-Za-z]`)

const unparseable = `"[REDACTED:unparseable-line]"`

// atEOF reports whether nothing but whitespace follows the decoded value.
func atEOF(dec *json.Decoder) bool {
	_, err := dec.Token()
	return err == io.EOF
}

// isOneJSONValue reports whether the line is exactly one JSON value (syntax only, so numbers too
// large for float64, such as 1e400, are still valid).
func isOneJSONValue(line []byte) bool {
	return json.Valid(line)
}

// redactJSONL redacts a JSON Lines document value by value. Raw-text redaction would miss values
// whose quotes are escaped inside JSON (password = \"...\"). Lines that change are re-encoded;
// unchanged lines keep their exact bytes; a line that isn't exactly one JSON value is replaced
// whole (fail closed).
func redactJSONL(raw []byte) ([]byte, int) {
	var out bytes.Buffer
	total := 0
	lines := bytes.Split(raw, []byte("\n"))
	// Only a last line cut short (a crash mid-write) is replaced on its own. An invalid line
	// anywhere else means the text may be one value spread over lines, whose valid-looking lines
	// would lose their field ({\n"password":\n123456\n): the whole document is replaced.
	lastNonblank, badCount, badLast := -1, 0, false
	for i, line := range lines {
		if len(bytes.TrimSpace(line)) > 0 {
			lastNonblank = i
		}
	}
	for i, line := range lines {
		if len(bytes.TrimSpace(line)) > 0 && !isOneJSONValue(line) {
			badCount++
			badLast = i == lastNonblank
		}
	}
	if badCount > 1 || (badCount == 1 && !badLast) {
		return []byte(unparseable), 1
	}
	for i, line := range lines {
		if i > 0 {
			out.WriteByte('\n')
		}
		if len(bytes.TrimSpace(line)) == 0 {
			out.Write(line)
			continue
		}
		dec := json.NewDecoder(bytes.NewReader(line))
		dec.UseNumber()
		var v any
		if dec.Decode(&v) != nil || !atEOF(dec) {
			// Fail closed: a line that isn't exactly one JSON value (cut short by a crash, nested
			// too deeply, trailing text) can't be redacted field by field, and plain-text rules miss
			// {"password":123456.
			total++
			out.WriteString(unparseable)
			continue
		}
		// A line that repeats a member name is replaced whole: decoding keeps only the last copy, so
		// the others would never be redacted while the original bytes keep them all.
		if hasDuplicateKeys(line) {
			total++
			out.WriteString(`"[REDACTED:duplicate-keys]"`)
			continue
		}
		n := 0
		v = redactValue(v, &n, "")
		if n == 0 {
			out.Write(line)
			continue
		}
		var enc bytes.Buffer
		e := json.NewEncoder(&enc)
		e.SetEscapeHTML(false)
		if e.Encode(v) != nil {
			total++
			out.WriteString(unparseable)
			continue
		}
		total += n
		out.Write(bytes.TrimRight(enc.Bytes(), "\n"))
	}
	return out.Bytes(), total
}

// hasDuplicateKeys reports whether any object in a valid JSON text repeats a member name.
func hasDuplicateKeys(raw []byte) bool {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var walk func() (bool, error)
	walk = func() (bool, error) {
		tok, err := dec.Token()
		if err != nil {
			return false, err
		}
		d, ok := tok.(json.Delim)
		if !ok {
			return false, nil
		}
		switch d {
		case '{':
			seen := map[string]bool{}
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return false, err
				}
				k, _ := kt.(string)
				if seen[k] {
					return true, nil
				}
				seen[k] = true
				if dup, err := walk(); err != nil || dup {
					return dup, err
				}
			}
		case '[':
			for dec.More() {
				if dup, err := walk(); err != nil || dup {
					return dup, err
				}
			}
		}
		_, err = dec.Token() // the closing delimiter
		return false, err
	}
	dup, err := walk()
	return err == nil && dup
}

// redactValue redacts decoded JSON: credential patterns in strings, and every string and number
// under a secret-named key, however deeply nested in arrays and objects ({"token": {"value": "..."}}).
func redactValue(v any, n *int, key string) any {
	return redactValueIn(v, n, key, false)
}

// redactValueIn is redactValue inside a secret field when inherited is true.
func redactValueIn(v any, n *int, key string, inherited bool) any {
	secret := inherited || (key != "" && secretKey.MatchString(key))
	switch t := v.(type) {
	case string:
		// Only a complete marker is left alone: "[REDACTED]hunter2" is still a password.
		if secret && t != "" && !redactionMarker.MatchString(t) {
			*n++
			return "[REDACTED:field]"
		}
		s, c := redact(t)
		*n += c
		return s
	case json.Number, float64:
		// Under a secret-named field a number is a credential too ({"password": 123456}).
		if secret {
			*n++
			return "[REDACTED:field]"
		}
		return v
	case []any:
		// Elements keep their field's name: {"Authorization": ["Bearer ..."]} is still a secret field.
		for i := range t {
			t[i] = redactValueIn(t[i], n, key, secret)
		}
		return t
	case map[string]any:
		// Keys can be credentials too: each becomes a numbered placeholder (keys sorted for stable
		// output) that no other key uses (existing keys are reserved first), so entries never
		// merge. The value is still redacted under its original key.
		keys := make([]string, 0, len(t))
		taken := make(map[string]bool, len(t))
		for k := range t {
			keys = append(keys, k)
			taken[k] = true
		}
		sort.Strings(keys)
		out := make(map[string]any, len(t))
		placeholders := 0
		for _, k := range keys {
			v := redactValueIn(t[k], n, k, secret) // inside a secret field, every member is secret
			if _, c := redact(k); c > 0 {
				*n++
				name := ""
				for name == "" || taken[name] {
					placeholders++
					name = fmt.Sprintf("[REDACTED:key-%d]", placeholders)
				}
				taken[name] = true
				out[name] = v
				continue
			}
			out[k] = v
		}
		return out
	default:
		return v
	}
}

// redactJSON decodes a JSON document, redacts it value by value and re-encodes it compactly.
// Input that isn't JSON is redacted as text. Returns the text and how many credentials were found.
func redactJSON(raw []byte) (string, int) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if dec.Decode(&v) != nil {
		return redact(string(raw))
	}
	n := 0
	v = redactValue(v, &n, "")
	var out bytes.Buffer
	e := json.NewEncoder(&out)
	e.SetEscapeHTML(false)
	if e.Encode(v) != nil {
		return redact(string(raw))
	}
	return strings.TrimRight(out.String(), "\n"), n
}

// redactQuoted replaces the quoted secret settings' values (secretscan.go), each merged run once. Mirrors
// redactQuotedAssignments in the server's secrets.ts.
func redactQuoted(s string, n *int) string {
	spans := mergeSpans(secretAssignmentSpans(s))
	if len(spans) == 0 {
		return s
	}
	var b strings.Builder
	at := 0
	for _, sp := range spans {
		b.WriteString(s[at:sp.start])
		b.WriteString("[REDACTED:secret-assignment]")
		at = sp.end
	}
	b.WriteString(s[at:])
	*n += len(spans)
	return b.String()
}

// redact returns the text with credentials replaced and how many were found.
func redact(s string) (string, int) {
	n := 0
	// Quoted secret settings first and whole: a narrower match inside one (a token, an assignment) would leave the rest.
	s = redactQuoted(s, &n)
	for _, r := range redactions {
		s = r.re.ReplaceAllStringFunc(s, func(string) string {
			n++
			return "[REDACTED:" + r.name + "]"
		})
	}
	s = assignment.ReplaceAllStringFunc(s, func(m string) string {
		parts := assignment.FindStringSubmatch(m)
		if !hasDigit.MatchString(parts[2]) || !hasLetter.MatchString(parts[2]) {
			return m
		}
		n++
		return parts[1] + "[REDACTED:secret-assignment]"
	})
	s = redactCookies(s, &n)
	s = redactCurlUser(s, &n)
	s = redactBearerArg(s, &n)
	s = urlPassword.ReplaceAllStringFunc(s, func(m string) string {
		parts := urlPassword.FindStringSubmatch(m)
		if urlPasswordPlaceholder.MatchString(parts[2]) {
			return m
		}
		n++
		return parts[1] + "[REDACTED:url-password]@"
	})
	s = awsAssignment.ReplaceAllStringFunc(s, func(m string) string {
		parts := awsAssignment.FindStringSubmatch(m)
		if !awsValue(parts[2]) {
			return m
		}
		n++
		return parts[1] + "[REDACTED:secret-assignment]"
	})
	s = redactSplitHeaders(s, &n)
	s = authParams.ReplaceAllStringFunc(s, func(m string) string {
		n++
		return authParams.FindStringSubmatch(m)[1] + "[REDACTED:authorization]"
	})
	s = authDigest.ReplaceAllStringFunc(s, func(m string) string {
		parts := authDigest.FindStringSubmatch(m)
		if strings.HasPrefix(parts[2], "[REDACTED:") {
			return m
		}
		n++
		return parts[1] + "[REDACTED:authorization]"
	})
	s = authHeader.ReplaceAllStringFunc(s, func(m string) string {
		parts := authHeader.FindStringSubmatch(m)
		red, ok := authCredential(parts[2])
		if !ok {
			return m
		}
		n++
		return parts[1] + red
	})
	s = secretFields(s, &n)
	return s, n
}

// authHeader matches HTTP credentials in request headers, raw or inside a command (curl -H
// "Authorization: Basic …", a JSON-escaped -H \"Authorization: Bearer …\"): group 2 is the
// header's value up to the end of the line or a quote; authCredential decides what in it is a
// credential. Mirrors AUTH_HEADER in the server's secrets.ts.
// authParams matches a scheme with parameters (Digest username="…", nonce="…", response="…"):
// every parameter is credential material, so the rest of the line goes. Parameter names are HTTP
// tokens (username*=UTF-8 encoded names included); Digest goes whatever follows it (authDigest).
// Applied before authHeader.
// contRe is a shell line continuation (\, PowerShell ` or cmd ^ before a line break): inside a
// header value it is a gap, not the end (curl -H "Authorization: Bearer \⏎ token" sends the token).
const (
	contRe      = `[\\` + "`" + `^]\r?\n`
	gapRe       = `(?:[ \t]|` + contRe + `)`
	spaceRe     = `(?:\s|` + contRe + `)`
	openQuoteRe = `(?:\\*["']` + gapRe + `*)?`
)

var authParams = regexp.MustCompile(`(?i)\b((?:proxy-)?authorization\s*:` + spaceRe + `*` + openQuoteRe + `[a-z][\w-]*` + spaceRe + `+)([a-z][\w!#$%&'*+.^|~-]*\s*=(?:` + contRe + `|[^\r\n])*)`)

var authDigest = regexp.MustCompile(`(?i)\b((?:proxy-)?authorization\s*:` + spaceRe + `*` + openQuoteRe + `digest` + spaceRe + `+)((?:` + contRe + `|[^\r\n])+)`)

var authHeader = regexp.MustCompile(`(?i)\b((?:proxy-)?authorization\s*:` + gapRe + `*` + openQuoteRe + `)((?:` + contRe + `|[^\r\n"'` + "`" + `\\])*)`)

var headerStart = regexp.MustCompile(`(?i)\b(?:proxy-)?authorization\s*:`)

// continuationAt is the length of a shell line continuation at j (\, ` or ^ before LF or CRLF), or 0.
func continuationAt(s string, j int) int {
	if j >= len(s) || (s[j] != '\\' && s[j] != '`' && s[j] != '^') {
		return 0
	}
	if j+1 < len(s) && s[j+1] == '\n' {
		return 2
	}
	if j+2 < len(s) && s[j+1] == '\r' && s[j+2] == '\n' {
		return 3
	}
	return 0
}

// redactSplitHeaders replaces Authorization header values a shell line continuation breaks
// (Bearer abc\⏎def, Bea\⏎rer …, "Bearer "\⏎"token"): the shell joins the pieces, so a scheme or
// credential can be split anywhere. Everything after the colon goes, through the end of the
// continued line (fail closed). A value ends at a line break or at a quote followed by a space or
// the line's end; a quote followed by anything else joins the next piece ("Bearer ""token", on one
// line too) and counts as a split. One forward scan.
// Applied before the other header patterns. Mirrors redactSplitHeaders in the server's secrets.ts.
func redactSplitHeaders(text string, n *int) string {
	var out strings.Builder
	at, pos := 0, 0
	for pos < len(text) {
		loc := headerStart.FindStringIndex(text[pos:])
		if loc == nil {
			break
		}
		i := pos + loc[1]
		for i < len(text) && (text[i] == ' ' || text[i] == '\t') {
			i++
		}
		q := i
		for q < len(text) && text[q] == '\\' {
			q++
		}
		if q < len(text) && (text[q] == '"' || text[q] == '\'') {
			i = q + 1
		}
		j, split := i, false
		for ; j < len(text); j++ {
			if continuationAt(text, j) > 0 {
				split = true
				break
			}
			ch := text[j]
			if ch == '\r' || ch == '\n' {
				break
			}
			// A shell-escaped space or tab (bash Authorization:\ Bearer\ token, PowerShell `, cmd ^) joins
			// words into one argument too.
			if (ch == '\\' || ch == '`' || ch == '^') && j+1 < len(text) && (text[j+1] == ' ' || text[j+1] == '\t') {
				split = true
				break
			}
			if ch == '"' || ch == '\'' {
				// The value's end, or a quote joined to more text: pieces the shell concatenates.
				split = j+1 < len(text) && strings.IndexByte(" \t\r\n", text[j+1]) < 0
				break
			}
		}
		if !split {
			pos = max(pos+loc[1], j)
			continue
		}
		k := j
		for k < len(text) {
			if c := continuationAt(text, k); c > 0 {
				k += c
			} else if text[k] == '\r' || text[k] == '\n' {
				break
			} else {
				k++
			}
		}
		out.WriteString(text[at:i])
		out.WriteString("[REDACTED:authorization]")
		at, pos = k, k
		*n++
	}
	if at == 0 {
		return text
	}
	out.WriteString(text[at:])
	return out.String()
}

var gapRun = regexp.MustCompile(gapRe + `+`)

// trimGap removes the spaces, tabs and line continuations s ends with.
func trimGap(s string) string {
	end := len(s)
	for end > 0 {
		if s[end-1] == ' ' || s[end-1] == '\t' {
			end--
			continue
		}
		if s[end-1] != '\n' {
			break
		}
		k := 1
		if end >= 2 && s[end-2] == '\r' {
			k = 2
		}
		if end-k > 0 && strings.IndexByte("\\`^", s[end-k-1]) >= 0 {
			end -= k + 1
			continue
		}
		break
	}
	return s[:end]
}

// authSchemes are schemes whose credential is the one value that follows them.
var authSchemes = map[string]bool{"basic": true, "bearer": true, "token": true, "digest": true, "negotiate": true, "ntlm": true, "apikey": true, "api-key": true, "apitoken": true, "api-token": true, "ssws": true, "hoba": true, "mutual": true, "vapid": true, "dpop": true, "gnap": true, "mac": true, "privatetoken": true, "scram-sha-1": true, "scram-sha-256": true, "aws4-hmac-sha256": true}

var credentialMark = regexp.MustCompile(`[\d+/=_.~-]`)

// credentialLike reports whether a word after an unknown scheme looks like a credential, not prose.
func credentialLike(t string) bool {
	return len(t) >= 16 || (len(t) >= 6 && credentialMark.MatchString(t))
}

// authCredential returns an Authorization header's value with its credential replaced, or false if
// it holds none (empty, a shell variable such as $TOKEN, already a marker, or a scheme alone). After
// a known scheme the next value goes, however short (Basic YTp4 is a:x). Otherwise a single value
// goes whole, and so does the rest of the header when its second word looks like a credential.
// Mirrors authCredential in the server's secrets.ts.
func authCredential(value string) (string, bool) {
	const mark = "[REDACTED:authorization]"
	v := trimGap(value)
	tail := value[len(v):]
	if v == "" || strings.HasPrefix(v, "$") || strings.HasPrefix(v, "[REDACTED:") {
		return "", false
	}
	words := gapRun.Split(v, -1)
	if authSchemes[strings.ToLower(words[0])] {
		loc := gapRun.FindStringIndex(v)
		if loc == nil {
			return "", false // the scheme alone
		}
		lead, rest := v[:loc[1]], v[loc[1]:]
		end := strings.IndexAny(rest, " \t\r\n\f\v,;\\")
		if end < 0 {
			end = len(rest)
		}
		cred := rest[:end]
		if cred == "" || strings.HasPrefix(cred, "$") || strings.HasPrefix(cred, "[REDACTED:") {
			return "", false
		}
		return lead + mark + rest[end:] + tail, true
	}
	if len(words) == 1 {
		return mark + tail, true
	}
	if strings.HasPrefix(words[1], "[REDACTED:") || strings.HasPrefix(words[1], "$") || !credentialLike(words[1]) {
		return "", false
	}
	return mark + tail, true
}

// curlUser finds curl's -u / --user and -U / --proxy-user options (attached, spaced, or ending a cluster
// of argument-less short options). Mirrors CURL_USER in the server's secrets.ts.
var curlUser = regexp.MustCompile("(?:^|\\s)(?:--user|--proxy-user)(?:(?:[ \\t]|[\\\\`^]\\r?\\n)+|=)|(?:^|\\s)-[0-9#:aBfgGhiIjJklLMnNOpqRsSvVZ]*[uU](?:[ \\t]|[\\\\`^]\\r?\\n)*")

// The executable name in any case (Windows runs CURL.EXE and Curl.exe); options stay case-sensitive.
var curlLine = regexp.MustCompile(`\r\n|[\r\n]|(?i:\bcurl(?:\.exe)?\b)`)

var curlPassVar = regexp.MustCompile(`^\$(?:\{\w+\}|[A-Za-z_]\w*)$`)

// redactCurlUser replaces the password in curl's user:password arguments, only on a line that runs curl
// (docker -u 1000:1000 is a user and group); the user stays. Mirrors redactCurlUser in secrets.ts.
func redactCurlUser(s string, n *int) string {
	if !strings.Contains(strings.ToLower(s), "curl") {
		return s
	}
	// Where each line starts and whether it has run curl by a position: from curlLine's matches, in order.
	// A break right after a continuation (\, ` or ^) doesn't start a new line.
	var marks [][]int
	for _, m := range curlLine.FindAllStringIndex(s, -1) {
		if s[m[0]] != 'c' && s[m[0]] != 'C' && m[0] > 0 && strings.ContainsRune("\\`^", rune(s[m[0]-1])) {
			continue
		}
		marks = append(marks, m)
	}
	mi, curlOnLine := 0, false
	curlBefore := func(pos int) bool {
		for mi < len(marks) && marks[mi][0] < pos {
			curlOnLine = s[marks[mi][0]] == 'c' || s[marks[mi][0]] == 'C'
			mi++
		}
		return curlOnLine
	}
	lineEnd := -1
	capAt := func(i int) int {
		if i >= lineEnd {
			lineEnd = logicalLineEnd(s, i)
		}
		return max(min(len(s), i+cookieMax), lineEnd)
	}
	var out strings.Builder
	at, pos := 0, 0
	for pos < len(s) {
		loc := curlUser.FindStringIndex(s[pos:])
		if loc == nil {
			break
		}
		start := pos + loc[0]
		i := skipGap(s, pos+loc[1])
		pos = max(pos+loc[1], i)
		if pos == start {
			pos++
		}
		// At the option itself (the match may begin with the line break before it).
		if !curlBefore(start + strings.IndexByte(s[start:], '-')) {
			continue
		}
		end := shellWordEnd(s, i, capAt(i))
		pos = max(pos, end)
		value := s[i:end]
		lead := 0
		for lead < len(value) && value[lead] == '\\' {
			lead++
		}
		if lead < len(value) && (value[lead] == '"' || value[lead] == '\'') {
			lead++
		} else {
			lead = 0
		}
		colon := strings.IndexByte(value[lead:], ':')
		if colon < 0 {
			continue // no password given: curl asks for it
		}
		colon += lead
		pass := value[colon+1:]
		if k := len(pass); k > 0 && (pass[k-1] == '"' || pass[k-1] == '\'') {
			pass = strings.TrimRight(pass[:k-1], `\`)
		}
		if pass == "" || strings.HasPrefix(pass, "[REDACTED") || curlPassVar.MatchString(pass) {
			continue
		}
		out.WriteString(s[at : i+colon+1])
		out.WriteString("[REDACTED:password]")
		at = i + colon + 1 + len(pass)
		*n++
	}
	if at == 0 {
		return s
	}
	out.WriteString(s[at:])
	return out.String()
}

// bearerArg finds curl's --oauth2-bearer option. Mirrors BEARER_ARG in the server's secrets.ts.
var bearerArg = regexp.MustCompile("(?:^|\\s)--oauth2-bearer(?:(?:[ \\t]|[\\\\`^]\\r?\\n)+|=)")

// redactBearerArg replaces the access token curl's --oauth2-bearer takes (any token, opaque or not).
// Mirrors redactBearerArg in secrets.ts.
func redactBearerArg(s string, n *int) string {
	if !strings.Contains(s, "--oauth2-bearer") {
		return s
	}
	lineEnd := -1
	capAt := func(i int) int {
		if i >= lineEnd {
			lineEnd = logicalLineEnd(s, i)
		}
		return max(min(len(s), i+cookieMax), lineEnd)
	}
	var out strings.Builder
	at, pos := 0, 0
	for pos < len(s) {
		loc := bearerArg.FindStringIndex(s[pos:])
		if loc == nil {
			break
		}
		i := skipGap(s, pos+loc[1])
		end := shellWordEnd(s, i, capAt(i))
		pos = max(pos+loc[1], end)
		st, e := i, end
		for st < e && (s[st] == '\\' || s[st] == '"' || s[st] == '\'') {
			st++
		}
		for e > st && (s[e-1] == '\\' || s[e-1] == '"' || s[e-1] == '\'') {
			e--
		}
		token := s[st:e]
		if token == "" || strings.HasPrefix(token, "[REDACTED") || curlPassVar.MatchString(token) {
			continue
		}
		out.WriteString(s[at:st])
		out.WriteString("[REDACTED:authorization]")
		at = e
		*n++
	}
	if at == 0 {
		return s
	}
	out.WriteString(s[at:])
	return out.String()
}
