package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Codex (the CLI and the desktop app) keeps each session as JSON Lines under
// ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl (archived ones under
// ~/.codex/archived_sessions): one {timestamp, type, payload} per line. This renders the
// conversation the way ParseTranscript renders a Claude Code session: what the owner and Codex
// said in full, tool calls and results abbreviated, and system prompts, context blocks, private
// reasoning, compaction summaries and sub-agent sessions (approval reviewers) left out.

type codexLine struct {
	Timestamp string          `json:"timestamp"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

type codexMeta struct {
	ID             string          `json:"id"`
	SessionID      string          `json:"session_id"`
	ParentThreadID string          `json:"parent_thread_id"`
	Timestamp      string          `json:"timestamp"`
	Cwd            string          `json:"cwd"`
	Originator     string          `json:"originator"`
	ThreadSource   string          `json:"thread_source"`
	Source         json.RawMessage `json:"source"`
	Git            *struct {
		Branch string `json:"branch"`
	} `json:"git"`
}

type codexItem struct {
	Type      string          `json:"type"`
	Role      string          `json:"role"`
	Content   json.RawMessage `json:"content"`
	Name      string          `json:"name"`
	Namespace string          `json:"namespace"`
	Arguments string          `json:"arguments"`
	Input     string          `json:"input"`
	Output    json.RawMessage `json:"output"`
	Action    json.RawMessage `json:"action"`
	Cwd       string          `json:"cwd"`
}

type codexContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// codexContextTags wrap what Codex adds to the owner's messages (the environment, open pages,
// instructions, browser context): removed with their contents.
var codexContextTags = []string{
	"environment_context", "external_codex_apps_open_page", "user_instructions", "permissions instructions",
	"app-context", "turn_aborted", "in-app-browser-context", "INSTRUCTIONS", "collaboration_mode",
	"skill", "subagent_notification", "user_shell_command", "guardian_tool_descriptions",
}

var (
	codexContextRes = func() []*regexp.Regexp {
		out := make([]*regexp.Regexp, 0, len(codexContextTags))
		for _, t := range codexContextTags {
			q := regexp.QuoteMeta(t)
			out = append(out, regexp.MustCompile(`(?s)<`+q+`(?:\s[^>]*)?>.*?</`+q+`>`))
		}
		return out
	}()
	// An answer to a question Codex asked: kept, unwrapped.
	codexAnswerRe = regexp.MustCompile(`(?s)<send_user_message_question_reply>(.*?)</send_user_message_question_reply>`)
)

const codexAnswerMax = 600

// codexClean removes Codex's context blocks from a message the owner sent. An answer to a question
// is redacted whole before it is shortened, and again after (n counts what was found).
func codexClean(s string, n *int) string {
	if strings.HasPrefix(strings.TrimSpace(s), "# AGENTS.md instructions") {
		return "" // project instructions Codex attaches, not something said
	}
	for _, re := range codexContextRes {
		s = re.ReplaceAllString(s, "")
	}
	s = codexAnswerRe.ReplaceAllStringFunc(s, func(m string) string {
		inner := redacted(strings.TrimSpace(codexAnswerRe.FindStringSubmatch(m)[1]), n)
		return "*(answered)* " + redacted(truncate(inner, codexAnswerMax), n) + recordRefs(inner)
	})
	return cleanText(s)
}

// codexSkipped reports a session that is not a conversation of the owner's: a sub-agent's (an
// approval reviewer, a spawned helper), which its parent session already covers.
func codexSkipped(m *codexMeta) bool {
	if m.ParentThreadID != "" || m.ThreadSource == "guardian_review" {
		return true
	}
	var src map[string]json.RawMessage
	if len(m.Source) > 0 && m.Source[0] == '{' && json.Unmarshal(m.Source, &src) == nil {
		if _, ok := src["subagent"]; ok {
			return true
		}
	}
	return false
}

// codexItems decodes a content field: a list of items, or a single one.
func codexItems(raw json.RawMessage) []codexContent {
	if len(raw) == 0 {
		return nil
	}
	var list []codexContent
	if raw[0] == '[' && json.Unmarshal(raw, &list) == nil {
		return list
	}
	var one codexContent
	if raw[0] == '{' && json.Unmarshal(raw, &one) == nil {
		return []codexContent{one}
	}
	var s string
	if raw[0] == '"' && json.Unmarshal(raw, &s) == nil {
		return []codexContent{{Type: "text", Text: s}}
	}
	return nil
}

// codexOutputText is a tool's output as text: a string (sometimes JSON holding "output"), or a
// list of content items.
func codexOutputText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if raw[0] == '"' && json.Unmarshal(raw, &s) == nil {
		var wrapped struct {
			Output *string `json:"output"`
		}
		if strings.HasPrefix(strings.TrimSpace(s), "{") && json.Unmarshal([]byte(s), &wrapped) == nil && wrapped.Output != nil {
			return *wrapped.Output
		}
		return s
	}
	var parts []string
	for _, c := range codexItems(raw) {
		switch c.Type {
		case "input_text", "output_text", "text":
			parts = append(parts, c.Text)
		case "input_image":
			parts = append(parts, "[image]")
		}
	}
	return strings.Join(parts, "\n")
}

// CodexSession is a rendered Codex session, or Skip for one that isn't the owner's conversation.
type CodexSession struct {
	Session
	Skip bool
	Cwd  string
}

// ParseCodex reads one Codex rollout file and renders it. title, when set, is the session's name
// (from session_index.jsonl or T3 Code). Lines that fail to parse are skipped.
func ParseCodex(r io.Reader, fallbackID string, meta codexNames) (*CodexSession, error) {
	br := bufio.NewReaderSize(r, 1<<20)
	s := &CodexSession{Session: Session{ID: fallbackID}}
	var b bodyBuffer
	firstUser, lastRole := "", ""
	sawMeta := false
	for {
		line, too, err := readLine(br)
		if too {
			b.WriteString(skippedEntry)
			b.capped = true // what the skipped entry named is unknown: the session is sent lineage-incomplete
		}
		b.noteRawRefs(line) // every record the raw line names, before redaction
		if len(bytes.TrimSpace(line)) > 0 {
			var l codexLine
			if json.Unmarshal(line, &l) == nil {
				if l.Type == "session_meta" && !sawMeta {
					sawMeta = true
					var m codexMeta
					if json.Unmarshal(l.Payload, &m) == nil {
						if codexSkipped(&m) {
							return &CodexSession{Skip: true}, nil
						}
						if m.ID != "" {
							s.ID = m.ID
						} else if m.SessionID != "" {
							s.ID = m.SessionID
						}
						s.Cwd = m.Cwd
						if m.Git != nil && m.Git.Branch != "" && m.Git.Branch != "HEAD" {
							s.Branch = m.Git.Branch
						}
						if t := parseTime(m.Timestamp); !t.IsZero() {
							s.Started = t
						}
					}
				} else if l.Type == "response_item" {
					s.absorbCodex(&l, &b, &firstUser, &lastRole)
				} else if l.Type == "turn_context" && s.Cwd == "" {
					var tc codexItem
					if json.Unmarshal(l.Payload, &tc) == nil {
						s.Cwd = tc.Cwd
					}
				}
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	if s.Cwd != "" {
		s.Project = projectName(s.Cwd)
	}
	t3 := meta.t3[s.ID]
	if t3 != nil {
		if t3.Project != "" {
			s.Project = t3.Project
		}
		if t3.Branch != "" {
			s.Branch = t3.Branch
		}
	}
	name := meta.index[s.ID]
	if t3 != nil && t3.Title != "" {
		name = t3.Title
	}
	// The name, project and branch come from outside the rollout (session_index.jsonl, T3): read for the records they
	// name and the uncited tools they call, as sent, before they are redacted or cut (the rollout's lines already were).
	b.noteRawRefs([]byte(name + "\n" + s.Project + "\n" + s.Branch))
	switch {
	case name != "":
		s.Title = redacted(firstLine(redacted(name, &s.Redactions), 200), &s.Redactions)
	case firstUser != "":
		s.Title = redacted(firstLine(firstUser, 90), &s.Redactions)
	default:
		s.Title = "Codex session " + shortID(s.ID)
	}
	header := fmt.Sprintf("# %s\n\n*Codex session `%s`", s.Title, s.ID)
	if t3 != nil {
		header += " · in T3 Code"
	}
	if s.Project != "" {
		header += " · " + s.Project
	}
	if s.Branch != "" {
		header += " · branch `" + s.Branch + "`"
	}
	header += "*\n\n"
	s.Body = b.finish(header, &s.Redactions)
	s.RefsOverflow = b.overflow
	s.Refs, s.RefsComplete = b.refs, !b.capped
	s.Private = b.private
	return s, nil
}

// finishBody redacts the assembled body (a no-op for text already redacted) and, for a very long
// session, keeps its head and tail.
func finishBody(body string, n *int) string {
	body = redacted(body, n)
	if len(body) > bodyMax {
		// The head is redacted again on its own, so a value cut at its end is closed there.
		head := redacted(body[:utf8Floor(body, bodyMax*2/3)], n)
		tail := body[utf8Floor(body, len(body)-bodyMax/3):]
		body = head + "\n\n*[… middle of a very long session omitted …]*\n\n" + tail
	}
	return body
}

func (s *CodexSession) absorbCodex(l *codexLine, b *bodyBuffer, firstUser, lastRole *string) {
	var it codexItem
	if json.Unmarshal(l.Payload, &it) != nil {
		return
	}
	n := &s.Redactions
	var text, role string
	switch it.Type {
	case "message":
		var parts []string
		images := 0
		for _, c := range codexItems(it.Content) {
			switch c.Type {
			case "input_text", "output_text", "text":
				t := c.Text
				if it.Role == "user" {
					t = codexClean(t, n)
				} else {
					t = cleanText(t)
				}
				if t != "" {
					parts = append(parts, redacted(t, n))
				}
			case "input_image":
				images++
			}
		}
		if len(parts) == 0 && images == 0 {
			return
		}
		for i := 0; i < images; i++ {
			parts = append(parts, "*[image]*")
		}
		switch it.Role {
		case "user":
			role = "You"
			if *firstUser == "" && len(parts) > 0 && parts[0] != "*[image]*" {
				*firstUser = parts[0]
			}
		case "assistant":
			role = "Codex"
		default:
			return // developer and system prompts
		}
		text = strings.Join(parts, "\n\n")
		s.Messages++
	case "function_call", "custom_tool_call":
		name := it.Name
		if it.Namespace != "" {
			name = it.Namespace + "." + name
		}
		in := it.Arguments
		if it.Type == "custom_tool_call" {
			in = it.Input
		}
		// Decoded and redacted value by value first (see contentText), then shortened and redacted
		// again on its own.
		red, c := redactJSON([]byte(in))
		*n += c
		// The records the whole input names are listed (recordRefs): shortening must not drop them.
		text = fmt.Sprintf("**Tool: %s** `%s`", redacted(name, n), strings.ReplaceAll(redacted(truncate(red, toolInputMax), n), "`", "'")) + recordRefs(red)
		role = "Tool"
	case "local_shell_call":
		var a struct {
			Command []string `json:"command"`
		}
		_ = json.Unmarshal(it.Action, &a)
		cmd := redacted(strings.Join(a.Command, " "), n)
		text = fmt.Sprintf("**Tool: shell** `%s`", strings.ReplaceAll(redacted(truncate(cmd, toolInputMax), n), "`", "'")) + recordRefs(cmd)
		role = "Tool"
	case "web_search_call":
		var a struct {
			Query string `json:"query"`
		}
		_ = json.Unmarshal(it.Action, &a)
		if a.Query == "" {
			return
		}
		q := redacted(a.Query, n)
		text = fmt.Sprintf("**Web search** `%s`", strings.ReplaceAll(redacted(truncate(q, toolInputMax), n), "`", "'")) + recordRefs(q)
		role = "Tool"
	case "function_call_output", "custom_tool_call_output", "local_shell_call_output":
		res := redacted(cleanText(codexOutputText(it.Output)), n)
		if res == "" {
			return
		}
		text = "> Result: " + strings.ReplaceAll(redacted(truncate(res, toolResultMax), n), "\n", "\n> ") + recordRefs(res)
		role = "Tool"
	default:
		return // reasoning, compaction and the rest
	}
	t := parseTime(l.Timestamp)
	if !t.IsZero() {
		if s.Started.IsZero() || t.Before(s.Started) {
			s.Started = t
		}
		if t.After(s.Updated) {
			s.Updated = t
		}
	}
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
}

// codexNames are the names sessions are known by: Codex's own index, and T3 Code's threads.
type codexNames struct {
	index map[string]string
	t3    map[string]*t3Thread
}

// codexIndex reads ~/.codex/session_index.jsonl ({id, thread_name, updated_at} per line; a later
// line renames a session).
func codexIndex(codexHome string) map[string]string {
	out := map[string]string{}
	f, err := os.Open(filepath.Join(codexHome, "session_index.jsonl"))
	if err != nil {
		return out
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		var e struct {
			ID   string `json:"id"`
			Name string `json:"thread_name"`
		}
		if json.Unmarshal(sc.Bytes(), &e) == nil && e.ID != "" && strings.TrimSpace(e.Name) != "" {
			out[e.ID] = strings.TrimSpace(e.Name)
		}
	}
	return out
}

// codexSessions lists rollout files in sessions/ (by date folder) and archived_sessions/.
func codexSessions(codexHome string) ([]string, error) {
	var out []string
	for _, dir := range []string{"sessions", "archived_sessions"} {
		root := filepath.Join(codexHome, dir)
		if _, err := os.Stat(root); err != nil {
			continue
		}
		_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() && strings.HasPrefix(d.Name(), "rollout-") && strings.HasSuffix(d.Name(), ".jsonl") {
				out = append(out, p)
			}
			return nil
		})
	}
	sort.Strings(out)
	return out, nil // none (Codex isn't installed) is no error
}

// codexFileID is the session id at the end of a rollout file's name.
var codexIDRe = regexp.MustCompile(`([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$`)

func codexFileID(path string) string {
	if m := codexIDRe.FindStringSubmatch(filepath.Base(path)); m != nil {
		return m[1]
	}
	return strings.TrimSuffix(filepath.Base(path), ".jsonl")
}
