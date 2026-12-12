package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// A Claude Code session transcript is JSON Lines: one event per line (user and assistant
// messages, summaries, metadata). This turns the main conversation into readable Markdown:
// user and assistant text in full, tool calls and results abbreviated, private reasoning and
// side-chains left out.

const (
	toolInputMax  = 400
	toolResultMax = 1200
	bodyMax       = 1_500_000
)

type event struct {
	Type        string   `json:"type"`
	Summary     string   `json:"summary"`
	Message     *message `json:"message"`
	Timestamp   string   `json:"timestamp"`
	Cwd         string   `json:"cwd"`
	SessionID   string   `json:"sessionId"`
	GitBranch   string   `json:"gitBranch"`
	IsSidechain bool     `json:"isSidechain"`
	IsMeta      bool     `json:"isMeta"`
}

type message struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

type block struct {
	Type    string          `json:"type"`
	Text    string          `json:"text"`
	Name    string          `json:"name"`
	Input   json.RawMessage `json:"input"`
	Content json.RawMessage `json:"content"`
	IsError bool            `json:"is_error"`
}

// Session is the rendered form of one transcript.
type Session struct {
	ID         string
	Title      string
	Project    string
	Branch     string
	Started    time.Time
	Updated    time.Time
	Body       string
	Messages   int
	Redactions int
	// RefsOverflow: it named more TensorBank records than its reference list holds (sent lineage-incomplete).
	RefsOverflow bool
	// Refs: every record id the raw transcript named (bounded), and RefsComplete whether that is all of them.
	Refs         []string
	RefsComplete bool
	// Private: it called a TensorBank tool whose answer isn't made of cited records (sent owner-only).
	Private bool
}

var (
	reminderRe = regexp.MustCompile(`(?s)<system-reminder>.*?</system-reminder>`)
	commandRe  = regexp.MustCompile(`(?s)<(?:local-command-caveat|command-message|command-args|local-command-stdout|local-command-stderr)>.*?</(?:local-command-caveat|command-message|command-args|local-command-stdout|local-command-stderr)>`)
	cmdNameRe  = regexp.MustCompile(`<command-name>(.*?)</command-name>`)
)

// cleanText removes harness noise (system reminders, command wrappers) from message text.
func cleanText(s string) string {
	s = reminderRe.ReplaceAllString(s, "")
	s = cmdNameRe.ReplaceAllString(s, "`$1`")
	s = commandRe.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

func truncate(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8Start(s[cut]) {
		cut--
	}
	return s[:cut] + fmt.Sprintf(" … [%d more characters]", len(s)-cut)
}

func utf8Start(b byte) bool { return b&0xC0 != 0x80 }

// utf8Floor moves i back to the start of the character it falls in.
func utf8Floor(s string, i int) int {
	for i > 0 && i < len(s) && !utf8Start(s[i]) {
		i--
	}
	return i
}

// redacted redacts s and adds what it found to n. Every piece of text is redacted before it is
// truncated or cut anywhere: a cut through a credential would leave a fragment no pattern matches.
func redacted(s string, n *int) string {
	s, c := redact(s)
	*n += c
	return s
}

// contentText renders a message's content (a string or a list of blocks), redacted; n counts the
// credentials found.
func contentText(raw json.RawMessage, n *int) (text string, toolOnly bool) {
	if len(raw) == 0 {
		return "", false
	}
	var s string
	if raw[0] == '"' && json.Unmarshal(raw, &s) == nil {
		return redacted(cleanText(s), n), false
	}
	var blocks []block
	if json.Unmarshal(raw, &blocks) != nil {
		return "", false
	}
	var parts []string
	toolOnly = true
	for _, b := range blocks {
		switch b.Type {
		case "text":
			if t := cleanText(b.Text); t != "" {
				parts = append(parts, redacted(t, n))
				toolOnly = false
			}
		case "tool_use":
			// Decoded and redacted value by value before rendering: in raw JSON a password's
			// quotes are escaped and plain-text redaction would miss it.
			in, c := redactJSON(b.Input)
			*n += c
			// Shortening can cut a secret value in half; redacting the shortened text on its own
			// closes it there (a quoted marker), so later passes over the whole body don't fail
			// closed from the cut to the end of the transcript.
			// The records the whole input names are listed (recordRefs): shortening must not drop them.
			parts = append(parts, fmt.Sprintf("**Tool: %s** `%s`", redacted(b.Name, n), strings.ReplaceAll(redacted(truncate(in, toolInputMax), n), "`", "'"))+recordRefs(in))
		case "tool_result":
			res := redacted(resultText(b.Content), n)
			label := "Result"
			if b.IsError {
				label = "Error"
			}
			if res != "" {
				parts = append(parts, fmt.Sprintf("> %s: %s", label, strings.ReplaceAll(redacted(truncate(res, toolResultMax), n), "\n", "\n> "))+recordRefs(res))
			}
		case "image":
			parts = append(parts, "*[image]*")
			toolOnly = false
		case "thinking", "redacted_thinking":
			// Private reasoning is not collected.
		}
	}
	return strings.Join(parts, "\n\n"), toolOnly && len(parts) > 0
}

func resultText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if raw[0] == '"' && json.Unmarshal(raw, &s) == nil {
		return cleanText(s)
	}
	var blocks []block
	if json.Unmarshal(raw, &blocks) == nil {
		var out []string
		for _, b := range blocks {
			if b.Type == "text" {
				out = append(out, cleanText(b.Text))
			} else if b.Type == "image" {
				out = append(out, "[image]")
			}
		}
		return strings.Join(out, "\n")
	}
	return ""
}

func parseTime(s string) time.Time {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}
	}
	return t.UTC()
}

// ParseTranscript reads one JSONL transcript and renders it. Lines that fail to parse are skipped.
func ParseTranscript(r io.Reader, fallbackID string) (*Session, error) {
	return ParseTranscriptWith(r, fallbackID, nil)
}

// ParseTranscriptWith is ParseTranscript for a session T3 Code may run: a session t3 maps (by its
// id) to a thread takes that thread's name, project and branch.
func ParseTranscriptWith(r io.Reader, fallbackID string, t3 map[string]*t3Thread) (*Session, error) {
	br := bufio.NewReaderSize(r, 1<<20)
	s := &Session{ID: fallbackID}
	var b bodyBuffer
	firstUser := ""
	summary := ""
	lastRole := ""
	for {
		line, too, err := readLine(br)
		if too {
			b.WriteString(skippedEntry)
			b.capped = true // what the skipped entry named is unknown: the session is sent lineage-incomplete
		}
		b.noteRawRefs(line) // every record the raw line names, before redaction
		if len(bytes.TrimSpace(line)) > 0 {
			var e event
			if json.Unmarshal(line, &e) == nil {
				s.absorb(&e, &b, &firstUser, &summary, &lastRole)
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	thread := t3[s.ID]
	if thread != nil {
		// The T3 thread's title, project and branch come from outside the transcript: read for the records they name and the
		// uncited tools they call, as sent, before they are redacted or cut (the transcript's lines already were).
		b.noteRawRefs([]byte(thread.Title + "\n" + thread.Project + "\n" + thread.Branch))
		if thread.Project != "" {
			s.Project = thread.Project
		}
		if thread.Branch != "" {
			s.Branch = thread.Branch
		}
	}
	// firstUser is already redacted (it is message text); the summary is redacted before any cut.
	// Each shortened title is redacted again on its own: a cut through a secret value is closed
	// there instead of opening one that runs on through the body the title heads.
	switch {
	case thread != nil && thread.Title != "":
		s.Title = redacted(firstLine(redacted(thread.Title, &s.Redactions), 200), &s.Redactions)
	case summary != "":
		s.Title = redacted(firstLine(redacted(summary, &s.Redactions), 200), &s.Redactions)
	case firstUser != "":
		s.Title = redacted(firstLine(firstUser, 90), &s.Redactions)
	default:
		s.Title = "Claude Code session " + shortID(s.ID)
	}
	header := fmt.Sprintf("# %s\n\n*Claude Code session `%s`", s.Title, s.ID)
	if thread != nil {
		header += " · in T3 Code"
	}
	if s.Project != "" {
		header += " · " + s.Project
	}
	if s.Branch != "" {
		header += " · branch `" + s.Branch + "`"
	}
	header += "*\n\n"
	// The header's session ID, project and branch come from metadata: the whole assembled body is
	// redacted before the head/tail cut.
	s.Body = b.finish(header, &s.Redactions)
	s.RefsOverflow = b.overflow
	s.Refs, s.RefsComplete = b.refs, !b.capped
	s.Private = b.private
	return s, nil
}

func (s *Session) absorb(e *event, b *bodyBuffer, firstUser, summary *string, lastRole *string) {
	if e.Type == "summary" && e.Summary != "" && *summary == "" {
		*summary = strings.TrimSpace(e.Summary)
		return
	}
	if e.IsSidechain || e.IsMeta || e.Message == nil || (e.Type != "user" && e.Type != "assistant") {
		return
	}
	if e.SessionID != "" {
		s.ID = e.SessionID
	}
	if s.Project == "" && e.Cwd != "" {
		s.Project = projectName(e.Cwd)
	}
	if s.Branch == "" && e.GitBranch != "" && e.GitBranch != "HEAD" {
		s.Branch = e.GitBranch
	}
	t := parseTime(e.Timestamp)
	if !t.IsZero() {
		if s.Started.IsZero() || t.Before(s.Started) {
			s.Started = t
		}
		if t.After(s.Updated) {
			s.Updated = t
		}
	}
	text, toolOnly := contentText(e.Message.Content, &s.Redactions)
	if text == "" {
		return
	}
	role := "Claude"
	if e.Type == "user" {
		role = "You"
		if toolOnly {
			role = "Tool"
		} else if *firstUser == "" {
			*firstUser = text
		}
	}
	// Consecutive tool steps and assistant turns run together under one heading.
	if role != *lastRole {
		stamp := ""
		if !t.IsZero() {
			stamp = " · " + t.Format("2006-01-02 15:04 UTC")
		}
		fmt.Fprintf(b, "\n### %s%s\n\n", role, stamp)
		*lastRole = role
	}
	b.WriteString(text)
	b.WriteString("\n\n")
	s.Messages++
}

func firstLine(s string, n int) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	s = strings.Trim(s, "#*` ")
	if len(s) > n {
		cut := n
		for cut > 0 && !utf8Start(s[cut]) {
			cut--
		}
		s = s[:cut] + "…"
	}
	if s == "" {
		return "Claude Code session"
	}
	return s
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

// tensorbankRecordID is a TensorBank record id as tools return it ("id": "rec_…", in JSON or text).
var tensorbankRecordID = regexp.MustCompile(`\brec_[0-9a-hjkmnp-tv-z]{26}\b`)

// recordIDCandidate is a record id wherever it appears; recordIDsIn decides which stand alone.
var recordIDCandidate = regexp.MustCompile(`rec_[0-9a-hjkmnp-tv-z]{26}`)

func isWordByte(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func isHexByte(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

// recordIDsIn lists the TensorBank record ids in b (once each), in every spelling eachSpelling reads: each not run
// into a word before or after it, or right after a JSON escape (\n, \r, \t, \b, \f, \uXXXX), however deeply the JSON
// is nested (\\n is an escape too), as the server's matcher reads them (textrefs.ts recordIdsIn).
func recordIDsIn(b []byte) [][]byte {
	var ids [][]byte
	seen := map[string]bool{}
	eachSpelling(b, func(t []byte) {
		for _, id := range recordIDsLiteral(t) {
			if !seen[string(id)] {
				seen[string(id)] = true
				ids = append(ids, id)
			}
		}
	})
	return ids
}

// escapeDepth bounds how many levels of JSON string escapes (JSON inside a JSON string) eachSpelling decodes.
const escapeDepth = 4

// jsonEscape is one JSON string escape: a \u escape with four hex digits, or a backslash and one letter.
var jsonEscape = regexp.MustCompile(`\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])`)

// eachSpelling calls fn with b and then with b's JSON string escapes decoded, a level at a time, until nothing
// changes: an id or tool name spelled with an escape for one of its letters is read as what it decodes to, before
// anything is redacted, rendered or cut (the server's textrefs.ts eachSpelling). One decoded copy is held at a time.
func eachSpelling(b []byte, fn func([]byte)) {
	eachSpellingAt(b, fn, 0)
}

func eachSpellingAt(b []byte, fn func([]byte), level int) {
	// Every spelling also without NUL characters, whether the text held them (the server stores text without them)
	// or an escape decoded to one (\u0000 in a tool's JSON): either may split an id, a tool name, an entity or an escape
	// that reads whole without them, so the NUL-less spelling is read in all its own spellings too, a bounded number of
	// times (the server's textrefs.ts eachSpelling).
	inner := fn
	read := func(t []byte) {
		inner(t)
		if bytes.IndexByte(t, 0) >= 0 && level < escapeDepth {
			eachSpellingAt(bytes.ReplaceAll(t, []byte{0}, nil), inner, level+1)
		}
	}
	// As Markdown shows it too: rec\_… and tensorbank&#95;people (markupDecoded).
	both := func(t []byte) {
		read(t)
		if shown := markupDecoded(t); !bytes.Equal(shown, t) {
			read(shown)
		}
	}
	fn = both
	fn(b)
	cur := b
	for depth := 0; depth < escapeDepth && bytes.IndexByte(cur, '\\') >= 0; depth++ {
		next := jsonEscape.ReplaceAllFunc(cur, func(m []byte) []byte {
			if m[1] == 'u' {
				v, _ := strconv.ParseUint(string(m[2:6]), 16, 32)
				return []byte(string(rune(v)))
			}
			switch m[1] {
			case 'n':
				return []byte{'\n'}
			case 'r':
				return []byte{'\r'}
			case 't':
				return []byte{'\t'}
			case 'b', 'f':
				return []byte{' '}
			}
			return []byte{m[1]}
		})
		if bytes.Equal(next, cur) {
			break
		}
		fn(next)
		cur = next
	}
}

var punctEscape = regexp.MustCompile("\\\\([!-/:-@\\[-`{-~])")

// markupDecoded is b as Markdown renders it: HTML character references decoded (every named one, html.UnescapeString:
// &lowbar;, &fjlig;…) and backslash escapes of ASCII punctuation taken as the character, repeated at most escapeDepth
// times. Mirrors textrefs.ts markupDecoded.
func markupDecoded(b []byte) []byte {
	cur := b
	for i := 0; i < escapeDepth && (bytes.IndexByte(cur, '&') >= 0 || bytes.IndexByte(cur, '\\') >= 0); i++ {
		next := punctEscape.ReplaceAll([]byte(html.UnescapeString(string(cur))), []byte("$1"))
		if bytes.Equal(next, cur) {
			break
		}
		cur = next
	}
	return cur
}

// callsUncitedTool reports whether b, in any spelling, calls a tool in uncitedToolRe.
func callsUncitedTool(b []byte) bool {
	found := false
	eachSpelling(b, func(t []byte) {
		found = found || uncitedToolRe.Match(t)
	})
	return found
}

// recordIDsLiteral lists the record ids in b as written (recordIDsIn reads every spelling).
func recordIDsLiteral(b []byte) [][]byte {
	var ids [][]byte
	for _, m := range recordIDCandidate.FindAllIndex(b, -1) {
		start, end := m[0], m[1]
		if end < len(b) && isWordByte(b[end]) {
			continue
		}
		ok := start == 0 || !isWordByte(b[start-1])
		if !ok && start >= 2 && b[start-2] == '\\' && strings.IndexByte("nrtbf", b[start-1]) >= 0 {
			ok = true
		}
		if !ok && start >= 6 && b[start-6] == '\\' && b[start-5] == 'u' && isHexByte(b[start-4]) && isHexByte(b[start-3]) && isHexByte(b[start-2]) && isHexByte(b[start-1]) {
			ok = true
		}
		if ok {
			ids = append(ids, b[start:end])
		}
	}
	return ids
}

// recordRefs lists, as citations, the TensorBank records a tool result names (a fetch or search through
// TensorBank's MCP tools), found in the whole result before it is cut to size: the server makes each a
// dependency of the session, so a session holding a record's text is never readable where that record
// isn't. Every one of them (bodyBuffer bounds the list a session keeps). Empty when it names none.
func recordRefs(full string) string {
	ids := recordIDsIn([]byte(full))
	if len(ids) == 0 {
		return ""
	}
	seen := map[string]bool{}
	var b strings.Builder
	b.WriteString("\n> TensorBank records:")
	for _, raw := range ids {
		id := string(raw)
		if seen[id] {
			continue
		}
		seen[id] = true
		b.WriteString(" [" + id + "]")
	}
	return b.String()
}
