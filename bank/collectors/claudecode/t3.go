package main

import (
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

// T3 Code (a desktop app that runs Claude Code and Codex in threads) keeps its threads in
// ~/.t3/userdata/statev2.sqlite. The conversations themselves are the providers' own sessions,
// which the Claude Code and Codex collectors already read, so T3 adds no transcripts of its own:
// what it adds is each thread's name, project and branch, applied to the provider session the
// thread runs (and a t3-code tag). Only these tables are read, through a read-only connection:
// threads, projects and the provider references. The database also holds sign-in sessions,
// pairing links and webhook secrets; nothing here touches them.

type t3Thread struct {
	Title   string
	Project string
	Branch  string
}

// t3Meta is the name-and-project signature applied to a session (part of its checkpoint: a renamed
// thread is sent again).
func (t *t3Thread) signature() string {
	if t == nil {
		return ""
	}
	return t.Title + "\x00" + t.Project + "\x00" + t.Branch
}

// loadT3 maps each provider session id (a Claude Code session, a Codex session) to the T3 thread
// that runs it. A database that doesn't exist is no error (T3 Code isn't installed); one that exists
// but can't be read (locked, damaged, a query or row failing) is: the caller then leaves the sessions
// alone this run rather than send them without their T3 project and tag (the server would take that as
// the sessions' classification changing, and a bot's project or tag limits could stop applying). A database that was
// used and has gone is told apart by the checkpoints: a session sent as a T3 thread's is held back (main.go t3Held).
func loadT3(path string) (map[string]*t3Thread, error) {
	out := map[string]*t3Thread{}
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return out, nil
		}
		return nil, fmt.Errorf("T3 database: %w", err)
	}
	// mode=ro: never written; query_only refuses writes even if the mode were ignored.
	// A file URI built with escaping (a # or % in a folder name would otherwise cut the name short or change it).
	u := url.URL{Scheme: "file", Path: "/" + strings.TrimPrefix(filepath.ToSlash(path), "/"), RawQuery: "mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)"}
	dsn := u.String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	// Deleted threads too: their provider sessions stay on disk and are still collected, and they keep the thread's project
	// and tag (dropping them would send the same session again as an ordinary one, reclassified, and a bot's project or
	// tag limits could stop applying to it).
	threads := map[string]*t3Thread{}
	rows, err := db.Query(`SELECT t.thread_id, t.title, COALESCE(json_extract(t.payload_json, '$.branch'), ''), COALESCE(p.title, '')
		FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p ON p.project_id = t.project_id`)
	if err != nil {
		return nil, fmt.Errorf("read T3 threads: %w", err)
	}
	for rows.Next() {
		var id, title, branch, project string
		if err := rows.Scan(&id, &title, &branch, &project); err != nil {
			rows.Close()
			return nil, fmt.Errorf("read T3 threads: %w", err)
		}
		threads[id] = &t3Thread{Title: strings.TrimSpace(title), Project: strings.TrimSpace(project), Branch: strings.TrimSpace(branch)}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("read T3 threads: %w", err)
	}
	rows.Close()

	link := func(threadID, native string) {
		native = strings.TrimSpace(native)
		if t := threads[threadID]; t != nil && native != "" && native != threadID {
			out[native] = t
		}
	}
	// The provider's own session behind each thread: Claude Code's session id, Codex's thread id.
	queries := []string{
		`SELECT thread_id, COALESCE(json_extract(payload_json, '$.nativeThreadRef.nativeId'), '') FROM orchestration_v2_projection_provider_threads`,
		`SELECT thread_id, COALESCE(json_extract(resume_cursor_json, '$.resume'), '') FROM provider_session_runtime`,
		`SELECT thread_id, COALESCE(json_extract(resume_cursor_json, '$.threadId'), '') FROM provider_session_runtime`,
	}
	for _, q := range queries {
		rows, err := db.Query(q)
		if err != nil {
			if strings.Contains(err.Error(), "no such table") {
				continue // an older or newer T3 without this table: the others still apply
			}
			return nil, fmt.Errorf("read T3 provider sessions: %w", err)
		}
		for rows.Next() {
			var thread, native string
			if err := rows.Scan(&thread, &native); err != nil {
				rows.Close()
				return nil, fmt.Errorf("read T3 provider sessions: %w", err)
			}
			link(thread, native)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, fmt.Errorf("read T3 provider sessions: %w", err)
		}
		rows.Close()
	}
	return out, nil
}
