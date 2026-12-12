package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// notProjects are folder names that say where a session started, not what it was about.
var notProjects = map[string]bool{
	"system32": true, "syswow64": true, "windows": true, "users": true, "home": true,
	"tmp": true, "temp": true, "desktop": true, "downloads": true, "documents": true,
}

// projectName is the project a session's working directory belongs to: the git repository it is
// in (a git worktree counts as its main repository), else the folder's own name. System folders,
// the user's home folder and a drive root are no project ("").
func projectName(cwd string) string {
	dir := filepath.Clean(cwd)
	for {
		if name, ok := repoAt(dir); ok {
			return name
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	clean := filepath.Clean(cwd)
	if home, err := os.UserHomeDir(); err == nil && strings.EqualFold(filepath.Clean(home), clean) {
		return ""
	}
	base := filepath.Base(strings.ReplaceAll(clean, `\`, "/"))
	if base == "" || base == "." || base == "/" || strings.HasSuffix(base, ":") || notProjects[strings.ToLower(base)] {
		return ""
	}
	if strings.Contains(strings.ToLower(strings.ReplaceAll(clean, `\`, "/")), ":/windows/") {
		return ""
	}
	// The Codex app's scratch folder for a thread (Documents\Codex\<YYYY-MM-DD>\<thread-slug>) is
	// named after the thread, not a project.
	slash := strings.ReplaceAll(clean, `\`, "/")
	parent := filepath.Base(filepath.Dir(slash))
	if dateFolder.MatchString(parent) && strings.EqualFold(filepath.Base(filepath.Dir(filepath.Dir(slash))), "codex") {
		return ""
	}
	return base
}

var dateFolder = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// repoAt reports the repository name if dir is a git checkout: its folder name, or, for a worktree
// (where .git is a file naming the main repository's .git/worktrees/<name>), the main repository's.
func repoAt(dir string) (string, bool) {
	g := filepath.Join(dir, ".git")
	info, err := os.Stat(g)
	if err != nil {
		return "", false
	}
	if info.IsDir() {
		return filepath.Base(dir), true
	}
	b, err := os.ReadFile(g)
	if err != nil {
		return filepath.Base(dir), true
	}
	line := strings.TrimSpace(string(b))
	if gitdir, ok := strings.CutPrefix(line, "gitdir:"); ok {
		p := strings.TrimSpace(gitdir)
		if !filepath.IsAbs(p) {
			p = filepath.Join(dir, p) // relative to the folder holding the .git file
		}
		p = strings.ReplaceAll(filepath.Clean(p), `\`, "/")
		if i := strings.Index(p, "/.git/worktrees/"); i > 0 {
			return filepath.Base(p[:i]), true
		}
	}
	return filepath.Base(dir), true
}
