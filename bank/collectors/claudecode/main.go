// Command tb-collector-claudecode sends settled coding-agent sessions from this PC to TensorBank:
// Claude Code (~/.claude/projects) and Codex, the CLI and the desktop app (~/.codex/sessions).
// Sessions T3 Code runs take their T3 thread's name and project (t3.go). Each run renders
// sessions that changed and have been idle for a while into Markdown, redacts credentials, and
// pipes them as NDJSON over the owner's pinned SSH connection to `tensorbank ingest:batch
// <source>` on the server. Run it on a schedule (Task Scheduler); it does one pass and exits.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	version = "1.6.29"
	// renderVersion changes whenever a session would be rendered differently; settled sessions are sent again.
	renderVersion = "12"
	// ruleRecheck is how long a session the server's source rules didn't take waits before it is offered again.
	ruleRecheck    = 6 * time.Hour
	deletedRecheck = 7 * 24 * time.Hour
	originalMax    = 16 << 20 // raw transcripts above this are not kept as originals
	batchMaxBytes  = 6 << 20
	batchMaxItems  = 500 // the server's device listener takes at most 2000 items a batch
	maxFailures    = 3
	logMaxBytes    = 1 << 20
	remoteCommand  = "sudo -n -u tensorbank /srv/tensorbank/bin/tensorbank ingest:batch "
	dueCommand     = "sudo -n -u tensorbank /srv/tensorbank/bin/tensorbank source:due "
	configFileName = "collector.json"
)

// collector is one source of sessions: where its files are, how one is rendered, and what else
// (a T3 thread's name, Codex's own session name) its record depends on.
type collector struct {
	name  string // the record source and the ingest:batch collector name
	state string // checkpoint file
	files func() ([]string, error)
	meta  func(path string) string
	id    func(path string) string // the session's id (the same for the file wherever it moves)
	inT3  func(id string) bool     // whether T3 Code maps the session to a thread now
	// plainMeta is what meta is for a session T3 doesn't map (resolveT3 recognizes checkpoints of sessions sent so).
	plainMeta func(path string) string
	render    func(path string, info os.FileInfo) ([]byte, error)
}

// Config is collector.json next to the executable: in SSH mode the fields below (ssh_exe, ssh_args, target), written
// by the installer (packaging/unix/install.sh) or by hand on Windows (docs/collectors.md); `pair` switches it to device
// mode (device.go).
type Config struct {
	SSHExe  string   `json:"ssh_exe"`
	SSHArgs []string `json:"ssh_args"`
	Target  string   `json:"target"`
	// Mode is "ssh" (default) or "device": over the private network to TensorBank's device listener.
	Mode            string `json:"mode,omitempty"`
	ServerURL       string `json:"server_url,omitempty"`
	DeviceTokenFile string `json:"device_token_file,omitempty"`
}

func (c Config) device() bool { return c.Mode == "device" }

type fileState struct {
	Size     int64     `json:"size"`
	ModTime  time.Time `json:"mtime"`
	RecordID string    `json:"record_id,omitempty"`
	// Failures counts rejections of this version (the item itself is invalid); after maxFailures
	// the version is skipped until the file changes.
	Failures int    `json:"failures,omitempty"`
	LastErr  string `json:"last_error,omitempty"`
	// Retries counts temporary errors (server storage, no result); the file is retried after a
	// growing delay, never given up on.
	Retries    int       `json:"retries,omitempty"`
	RetryAfter time.Time `json:"retry_after,omitempty"`
	// Meta is a hash of what the record took from outside the file (a T3 thread's name and project)
	// when it was sent (metaDigest): a change sends it again.
	Meta string `json:"meta,omitempty"`
	// Deleted: the owner deleted it in TensorBank (status "deleted"); sent again only if the file changes, or after
	// deletedRecheck.
	Deleted   bool   `json:"deleted,omitempty"`
	DeletedID string `json:"deleted_id,omitempty"` // the tombstone's record id (matched against Allow re-import)
	// Skipped: this version is not a conversation to keep (nothing said, a sub-agent's session).
	Skipped bool `json:"skipped,omitempty"`
	// T3: sent as a T3 Code thread's session (1.4.12's mark; resolveT3 moves it into state.T3Sessions and clears it).
	T3 bool `json:"t3,omitempty"`
	// T3Known: what this checkpoint shows of how its session was sent is in the state's T3Sessions and T3Unknown (every
	// checkpoint written since 1.4.13; older ones are folded in by resolveT3 before anything else).
	T3Known bool `json:"t3_known,omitempty"`
}

// retryDelay is 15 minutes, doubling per temporary error, at most a day.
func retryDelay(retries int) time.Duration {
	d := 15 * time.Minute
	for i := 1; i < retries && d < 24*time.Hour; i++ {
		d *= 2
	}
	if d > 24*time.Hour {
		d = 24 * time.Hour
	}
	return d
}

type state struct {
	Files map[string]*fileState `json:"files"`
	// Destination is where the checkpoints' sessions were delivered (destinationOf): pairing with a device listener,
	// or another bank, delivers them all again there.
	Destination string `json:"destination,omitempty"`
	// T3Sessions are the sessions (by id: a file moved to archived_sessions is the same session) sent as a T3 Code thread's,
	// with its project and the t3-code tag. One T3 doesn't map now (its database moved or removed, the thread gone) is held
	// back rather than sent reclassified (a bot's limits on that project or tag could stop applying), unless the owner runs
	// the collector with -reclassify-without-t3.
	T3Sessions map[string]bool `json:"t3_sessions,omitempty"`
	// T3Unknown are sessions whose checkpoints, from before T3 was recorded, can't show they were sent without T3: held the
	// same way until T3 maps them (they are then sent as its threads') or the owner allows reclassifying.
	T3Unknown map[string]bool `json:"t3_unknown,omitempty"`
	// Neither depends on where sessions were delivered: a new destination (rebind) keeps them.
}

// destinationOf identifies where this collector delivers: the SSH target, or the device listener with this device's
// enrollment (a hash of its sealed token file: pairing again changes it).
func destinationOf(cfg Config) string {
	if !cfg.device() {
		// The port too (two banks behind one host, on different forwarded ports, are two destinations); the default port
		// adds nothing, so destinations recorded before ports were counted stay the same.
		if p := sshPort(cfg.SSHArgs); p != "" && p != "22" {
			return "ssh:" + cfg.Target + ":" + p
		}
		return "ssh:" + cfg.Target
	}
	sealed, _ := os.ReadFile(tokenPath(cfg))
	sum := sha256.Sum256(sealed)
	return "device:" + cfg.ServerURL + "#" + hex.EncodeToString(sum[:8])
}

// sshPort is the port SSH arguments set (-p N, -pN, -o Port=N, -oPort N), or "". As ssh does, the first one given
// wins: later ones are ignored.
func sshPort(args []string) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		port := ""
		switch {
		case a == "-p" && i+1 < len(args):
			port = args[i+1]
			i++
		case strings.HasPrefix(a, "-p") && len(a) > 2:
			port = a[2:]
		case a == "-o" && i+1 < len(args):
			if k, v, ok := cutOption(args[i+1]); ok && strings.EqualFold(k, "Port") {
				port = v
			}
			i++
		case strings.HasPrefix(a, "-o"):
			if k, v, ok := cutOption(a[2:]); ok && strings.EqualFold(k, "Port") {
				port = v
			}
		}
		if port != "" {
			return port
		}
	}
	return ""
}

// cutOption splits an ssh -o option (Key=Value or Key Value).
func cutOption(o string) (string, string, bool) {
	o = strings.TrimSpace(o)
	i := strings.IndexAny(o, "= \t")
	if i < 0 {
		return "", "", false
	}
	return o[:i], strings.TrimLeft(strings.TrimSpace(o[i:]), "= \t"), true
}

// rebind forgets every delivered checkpoint when the destination changed (checkpoints from before destinations were
// kept are taken to be for the current one). Returns how many sessions will be delivered again.
func rebind(st *state, dest string) int {
	if st.Destination == dest {
		return 0
	}
	n := 0
	if st.Destination != "" {
		for _, f := range st.Files {
			if f != nil && (f.RecordID != "" || f.Deleted) {
				f.RecordID, f.DeletedID, f.Deleted, f.RetryAfter = "", "", false, time.Time{}
				n++
			}
		}
	}
	st.Destination = dest
	return n
}

type item struct {
	Source           string   `json:"source"`
	SourceRef        string   `json:"source_ref"`
	Type             string   `json:"type"`
	Title            string   `json:"title"`
	Project          string   `json:"project,omitempty"`
	BodyMD           string   `json:"body_md"`
	Tags             []string `json:"tags"`
	SourceCreatedAt  string   `json:"source_created_at,omitempty"`
	SourceModifiedAt string   `json:"source_modified_at,omitempty"`
	OriginalB64      string   `json:"original_b64,omitempty"`
	OriginalMime     string   `json:"original_mime,omitempty"`
	OriginalName     string   `json:"original_name,omitempty"`
	// Every record id the raw transcript named, before redaction (ids are never secrets), and whether that is all of them.
	// Always sent, empty as [] (never omitted or null): a complete manifest naming no records is still a manifest.
	Refs         []string `json:"refs"`
	RefsComplete bool     `json:"refs_complete"`
}

type result struct {
	Line       int    `json:"line"`
	SourceRef  string `json:"source_ref"`
	Status     string `json:"status"`
	RecordID   string `json:"record_id"`
	Redactions int    `json:"redactions"`
	Error      string `json:"error"`
}

type pending struct {
	path string
	info os.FileInfo
	meta string
	id   string
	t3   bool
	line []byte
}

// reclassifyWithoutT3 (-reclassify-without-t3): the owner lets sessions sent as T3 threads be sent without T3's project
// and tag (T3 Code removed for good). Otherwise such a session is held back while T3 doesn't map it.
var reclassifyWithoutT3 bool

// t3Held: a session sent as a T3 thread's, or one whose older checkpoint can't say it wasn't (unknown), that T3 doesn't
// map now. Sending it would read, on the server, as its project and t3-code tag being taken away; it waits for T3's
// mapping to return (or the owner's -reclassify-without-t3).
func t3Held(st *state, id string, inT3 bool) bool {
	return !inT3 && !reclassifyWithoutT3 && (st.T3Sessions[id] || st.T3Unknown[id])
}

// resolveT3 folds checkpoints written before 1.4.13 into the state's per-session classification, once each (run calls it
// first, before a new destination clears what was delivered): a 1.4.12 T3 mark, or a session T3 maps now, goes to
// T3Sessions; one whose checkpoint metadata is what a session T3 doesn't map has (under this or an earlier rendering) was
// sent without T3; any other, delivered or not (an earlier destination change may have cleared that), is T3Unknown.
// Every checkpoint is then T3Known with its own mark cleared: the per-session classification alone decides, so an old
// path's checkpoint can't bring back a hold the owner's reclassification removed.
func resolveT3(c *collector, st *state) (changed bool) {
	if st.T3Sessions == nil {
		st.T3Sessions = map[string]bool{}
	}
	if st.T3Unknown == nil {
		st.T3Unknown = map[string]bool{}
	}
	for path, f := range st.Files {
		if f == nil || f.T3Known {
			continue
		}
		id := c.id(path)
		switch {
		case f.T3 || st.T3Sessions[id] || c.inT3(id):
			st.T3Sessions[id] = true
		case sentWithoutT3(c, path, f.Meta):
		default:
			st.T3Unknown[id] = true
		}
		f.T3, f.T3Known, changed = false, true, true
	}
	return changed
}

// sentWithoutT3: meta is what the checkpoint of a session T3 didn't map holds, under any rendering up to this one (or
// from before renderings were counted).
func sentWithoutT3(c *collector, path, meta string) bool {
	plain := c.plainMeta(path)
	if metaDigest(plain) == meta {
		return true
	}
	n, _ := strconv.Atoi(renderVersion)
	for v := 1; v <= n; v++ {
		if metaDigest(plain+"\x00render:"+strconv.Itoa(v)) == meta {
			return true
		}
	}
	return false
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "pair" {
		os.Exit(pairMain(os.Args[2:]))
	}
	home, _ := os.UserHomeDir()
	exe, _ := os.Executable()
	dataDir := appDataDir()
	projects := flag.String("projects", filepath.Join(home, ".claude", "projects"), "Claude Code projects directory")
	codexHome := flag.String("codex", filepath.Join(home, ".codex"), "Codex home directory (sessions/, archived_sessions/)")
	t3Path := flag.String("t3", filepath.Join(home, ".t3", "userdata", "statev2.sqlite"), "T3 Code state database (read only)")
	sources := flag.String("sources", "claude-code,codex", "sources to collect, comma-separated")
	settle := flag.Duration("settle", 15*time.Minute, "only collect sessions idle for at least this long")
	dryRun := flag.Bool("dry-run", false, "render and report, but send nothing and keep no state")
	configPath := flag.String("config", filepath.Join(filepath.Dir(exe), configFileName), "SSH settings (JSON)")
	stateDir := flag.String("state-dir", dataDir, "folder for the collectors' checkpoint files")
	flag.StringVar(&previewDir, "preview", "", "with -dry-run: write each rendered session's Markdown to this folder")
	flag.BoolVar(&reclassifyWithoutT3, "reclassify-without-t3", false, "send sessions once sent as T3 Code threads without T3's project and tag (T3 Code removed)")
	showVersion := flag.Bool("version", false, "print the version")
	flag.Parse()
	// A run that somehow hasn't finished in runDeadline ends here, so the next scheduled one can start (whatever it was
	// sending is sent again then; the server takes each item once).
	time.AfterFunc(runDeadline, func() {
		log.Printf("run deadline (%s) passed; stopping", runDeadline)
		os.Exit(3)
	})
	if *showVersion {
		fmt.Println(version)
		return
	}
	_ = os.MkdirAll(dataDir, 0o700)
	logFile := openLog(filepath.Join(dataDir, "collector.log"))
	defer logFile.Close()
	// The log file comes first: under Task Scheduler there is no console, and MultiWriter stops at
	// the first writer that fails.
	log.SetOutput(io.MultiWriter(logFile, os.Stdout))
	log.SetFlags(log.LstdFlags | log.LUTC)

	// One run at a time: an overlapping run (a slow pass when the next is due) would checkpoint
	// over this one's.
	if !*dryRun {
		unlock, err := lockRun(filepath.Join(*stateDir, "collector.lock"))
		if err != nil {
			log.Printf("%v", err)
			return
		}
		code := collectAll(*sources, *projects, *codexHome, *t3Path, *stateDir, *configPath, *settle, false)
		unlock() // before exiting: os.Exit skips deferred calls
		logFile.Close()
		os.Exit(code)
	}
	os.Exit(collectAll(*sources, *projects, *codexHome, *t3Path, *stateDir, *configPath, *settle, true))
}

// collectAll runs every source once; the exit code is 1 if any failed.
func collectAll(sources, projects, codexHome, t3Path, stateDir, configPath string, settle time.Duration, dryRun bool) int {
	var cfg Config
	if !dryRun {
		raw, err := os.ReadFile(configPath)
		if err != nil {
			log.Printf("error: read %s: %v", configPath, err)
			return 1
		}
		if err := json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &cfg); err != nil || (cfg.device() && cfg.ServerURL == "") || (!cfg.device() && (cfg.SSHExe == "" || cfg.Target == "")) {
			log.Printf("error: %s is not a valid collector config", configPath)
			return 1
		}
	}
	// T3 Code's thread names, projects and branches, for the sessions its threads run. If T3's database is there but
	// can't be read, nothing is sent this run: sending sessions without their T3 project and tag would read, on the
	// server, as their classification changing (and a bot's limits on that project or tag could stop applying). The next
	// run tries again.
	t3, err := loadT3(t3Path)
	if err != nil {
		log.Printf("error: T3 Code threads could not be read, so no sessions were sent this run: %v", err)
		return 1
	}
	code := 0
	for _, c := range collectors(sources, projects, codexHome, stateDir, t3) {
		// Each source runs on its own schedule (Sources on the server); the task itself runs every few minutes.
		if !dryRun && !due(c.name, cfg) {
			log.Printf("collector %s (%s): not due yet (its schedule in Sources), or paused", version, c.name)
			continue
		}
		if err := run(c, cfg, settle, dryRun); err != nil {
			log.Printf("error (%s): %v", c.name, err)
			code = 1
		}
	}
	return code
}

// metaDigest is what the checkpoint keeps of a session's outside-file metadata (a T3 thread's name,
// Codex's session name): a hash, enough to notice a change, never the names themselves (which could
// hold anything, a pasted credential included). An older checkpoint's plain value differs from
// every hash, so such a session is sent once more and its checkpoint rewritten.
func metaDigest(s string) string {
	if s == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:16])
}

// lockRun takes the run lock: an exclusive lock the OS holds on collector.lock (the file itself stays) until the run
// ends, however it ends, so nothing is ever stale and no run can remove another's lock. A collection run, a pairing and
// the installers all take it; one that can't reports that another holds it.
func lockRun(path string) (func(), error) {
	_ = os.MkdirAll(filepath.Dir(path), 0o700)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("could not open the collector lock %s: %v", path, err)
	}
	if err := tryLockFile(f); err != nil {
		f.Close()
		return nil, fmt.Errorf("another collector run is in progress (%s); this one exits", path)
	}
	return func() { _ = f.Close() }, nil
}

// collectors are the sources named in -sources, in that order.
func collectors(names, projects, codexHome, stateDir string, t3 map[string]*t3Thread) []*collector {
	var out []*collector
	for _, name := range strings.Split(names, ",") {
		switch strings.TrimSpace(name) {
		case "claude-code":
			out = append(out, &collector{
				name:      "claude-code",
				state:     filepath.Join(stateDir, "claude-code-state.json"),
				files:     func() ([]string, error) { return transcripts(projects) },
				meta:      func(path string) string { return t3[strings.TrimSuffix(filepath.Base(path), ".jsonl")].signature() },
				id:        func(path string) string { return strings.TrimSuffix(filepath.Base(path), ".jsonl") },
				inT3:      func(id string) bool { return t3[id] != nil },
				plainMeta: func(string) string { return "" },
				render: func(path string, info os.FileInfo) ([]byte, error) {
					return renderClaude(path, info, t3)
				},
			})
		case "codex":
			index := codexIndex(codexHome)
			names := codexNames{index: index, t3: t3}
			out = append(out, &collector{
				name:  "codex",
				state: filepath.Join(stateDir, "codex-state.json"),
				files: func() ([]string, error) { return codexSessions(codexHome) },
				meta: func(path string) string {
					id := codexFileID(path)
					return index[id] + "\x00" + t3[id].signature()
				},
				id:        codexFileID,
				inT3:      func(id string) bool { return t3[id] != nil },
				plainMeta: func(path string) string { return index[codexFileID(path)] + "\x00" },
				render:    func(path string, info os.FileInfo) ([]byte, error) { return renderCodex(path, info, names) },
			})
		case "":
		default:
			log.Printf("unknown source %q (sources: claude-code, codex)", name)
		}
	}
	return out
}

func run(c *collector, cfg Config, settle time.Duration, dryRun bool) error {
	statePath := c.state
	st, err := loadState(statePath)
	if err != nil {
		return err
	}
	// Older checkpoints held names in plain text: hashed first (resolveT3 compares hashes). Then what older checkpoints show
	// of T3 is folded into the per-session classification, and both saved, before a new destination (below) clears what
	// was delivered.
	hashed := migrateMeta(st)
	if resolveT3(c, st) || hashed {
		if !dryRun {
			if err := saveState(statePath, st); err != nil {
				return err
			}
		}
	}
	// Paired with a device listener, or another bank, since these were delivered: all delivered again there (under the
	// run lock, so no overlapping run can write back the old checkpoints).
	before := st.Destination
	if n := rebind(st, destinationOf(cfg)); n > 0 {
		log.Printf("collector %s (%s): new destination; %d sessions will be delivered again", version, c.name, n)
	}
	// Saved at once (also when only adopted): a later change of destination must find this one on disk.
	if st.Destination != before && !dryRun {
		if err := saveState(statePath, st); err != nil {
			return err
		}
	}
	// Sessions allowed back in after a deletion: sent again now (the server lists them with the due answer).
	if n := applyReleased(st, released[c.name]); n > 0 {
		log.Printf("collector %s (%s): %d deleted sessions allowed back in; sending them again", version, c.name, n)
	}
	files, err := c.files()
	if err != nil {
		return err
	}
	now := time.Now()
	// Only file names and stats are listed up front; each transcript is rendered just before its
	// batch is sent, so memory stays bounded by one batch however large the backlog.
	type candidate struct {
		path string
		info os.FileInfo
		meta string
		id   string
		t3   bool
	}
	var todo []candidate
	skippedActive, heldT3 := 0, 0
	for _, f := range files {
		info, err := os.Stat(f)
		if err != nil {
			continue
		}
		// The rendering version is part of what was sent: a collector that renders differently (QC84: tool
		// results list the records they name) sends settled sessions again, once.
		meta := metaDigest(c.meta(f) + "\x00render:" + renderVersion)
		prev := st.Files[f]
		id := c.id(f)
		inT3 := c.inT3(id)
		if t3Held(st, id, inT3) {
			heldT3++
			continue
		}
		if prev != nil && prev.Size == info.Size() && prev.ModTime.Equal(info.ModTime()) && prev.Meta == meta {
			if prev.RecordID != "" || prev.Skipped || prev.Failures >= maxFailures {
				continue // unchanged since it was sent or skipped (or gave up on this version)
			}
			if prev.Deleted && now.Before(prev.RetryAfter) {
				continue // deleted in TensorBank; asked again after deletedRecheck
			}
			if now.Before(prev.RetryAfter) {
				continue // waiting out a temporary server error
			}
		}
		if now.Sub(info.ModTime()) < settle {
			skippedActive++
			continue
		}
		todo = append(todo, candidate{path: f, info: info, meta: meta, id: id, t3: inT3})
	}
	log.Printf("collector %s (%s): %d sessions, %d to send, %d still active", version, c.name, len(files), len(todo), skippedActive)
	if heldT3 > 0 {
		log.Printf("collector %s (%s): %d sessions sent as T3 Code threads are held back: T3 doesn't map them now (its database moved or removed?). They are sent once it does, or with -reclassify-without-t3.", version, c.name, heldT3)
	}

	sent, attempted, skipped := 0, 0, 0
	var batch []pending
	size := 0
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		defer func() { batch, size = nil, 0 }()
		attempted += len(batch)
		if dryRun {
			preview(batch)
			return nil
		}
		return sendBatch(c.name, cfg, st, statePath, batch, &sent)
	}
	for _, t := range todo {
		line, err := c.render(t.path, t.info)
		if err != nil {
			log.Printf("skip %s: %v", filepath.Base(t.path), err)
			continue
		}
		if line == nil {
			// Not a conversation to keep (nothing said yet, a sub-agent's): remembered for this
			// version of the file, so it isn't read again until it changes.
			st.Files[t.path] = &fileState{Size: t.info.Size(), ModTime: t.info.ModTime(), Meta: t.meta, Skipped: true, T3Known: true}
			skipped++
			continue
		}
		if len(batch) > 0 && (size+len(line) > batchMaxBytes || len(batch) >= batchMaxItems) {
			if err := flush(); err != nil {
				return err
			}
		}
		batch = append(batch, pending{path: t.path, info: t.info, meta: t.meta, id: t.id, t3: t.t3, line: line})
		size += len(line) + 1
	}
	if err := flush(); err != nil {
		return err
	}
	if !dryRun && skipped > 0 {
		if err := saveState(statePath, st); err != nil {
			return err
		}
	}
	if attempted > 0 || skipped > 0 {
		log.Printf("done (%s): %d of %d sessions accepted, %d skipped", c.name, sent, attempted, skipped)
	}
	return nil
}

// previewDir (-preview) receives rendered sessions in a dry run, to check rendering locally.
var previewDir string

func preview(batch []pending) {
	if previewDir == "" {
		return
	}
	_ = os.MkdirAll(previewDir, 0o700)
	for _, p := range batch {
		var it item
		if json.Unmarshal(p.line, &it) == nil {
			name := it.Source + "-" + strings.Map(func(r rune) rune {
				if r == '-' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' {
					return r
				}
				return '_'
			}, it.SourceRef) + ".md"
			_ = os.WriteFile(filepath.Join(previewDir, name), []byte(fmt.Sprintf("<!-- title: %s | project: %s | tags: %v -->\n%s", it.Title, it.Project, it.Tags, it.BodyMD)), 0o600)
		}
	}
}

// sendBatch sends one batch and checkpoints the outcome of every item in it.
func sendBatch(source string, cfg Config, st *state, statePath string, batch []pending, sent *int) error {
	// A session sent as a T3 thread's is recorded so before it is sent (the server may store it though the answer is lost,
	// or this process end before the checkpoint): if that can't be saved, nothing is sent.
	marked := false
	for _, p := range batch {
		if p.t3 && (!st.T3Sessions[p.id] || st.T3Unknown[p.id]) {
			if st.T3Sessions == nil {
				st.T3Sessions = map[string]bool{}
			}
			st.T3Sessions[p.id] = true
			delete(st.T3Unknown, p.id)
			marked = true
		}
	}
	if marked {
		if err := saveState(statePath, st); err != nil {
			return fmt.Errorf("record T3 sessions before sending: %w", err)
		}
	}
	results, err := send(source, cfg, batch)
	if err != nil {
		return fmt.Errorf("send batch: %w", err) // earlier batches are already checkpointed
	}
	for i, p := range batch {
		fs := &fileState{Size: p.info.Size(), ModTime: p.info.ModTime(), Meta: p.meta, T3Known: true}
		r, ok := results[i+1]
		switch {
		// A status this collector doesn't know (a newer server) is retried like a temporary error, never checkpointed as
		// sent (CQ365-2).
		case !ok || r.Status == "error" || !knownStatus(r.Status):
			// Temporary: keep any rejection count, retry after a growing delay.
			prev := st.Files[p.path]
			fs.Failures = failures(st, p.path, p.info, p.meta)
			fs.Retries = 1
			if prev != nil && prev.Size == p.info.Size() && prev.ModTime.Equal(p.info.ModTime()) && prev.Meta == p.meta {
				fs.Retries = prev.Retries + 1
			}
			fs.RetryAfter = time.Now().Add(retryDelay(fs.Retries))
			switch {
			case !ok:
				fs.LastErr = "no result from server"
			case !knownStatus(r.Status):
				fs.LastErr = "unknown result status from server"
			default:
				fs.LastErr = r.Error
			}
			log.Printf("will retry %s after %s: %s", filepath.Base(p.path), fs.RetryAfter.Format(time.RFC3339), fs.LastErr)
		case r.Status == "rejected":
			fs.Failures, fs.LastErr = failures(st, p.path, p.info, p.meta)+1, r.Error
			log.Printf("rejected %s: %s", filepath.Base(p.path), r.Error)
		case r.Status == "deleted":
			// Deleted in TensorBank: not sent again unless the file changes, or after deletedRecheck (by then the owner
			// may have chosen Allow re-import).
			fs.Deleted, fs.DeletedID = true, r.RecordID
			fs.RetryAfter = time.Now().Add(deletedRecheck)
			log.Printf("deleted in TensorBank, not sent again unless it changes: %s", filepath.Base(p.path))
		case r.Status == "skipped" || r.Status == "deferred":
			// The source's rule on the server (Sources) doesn't take it now: not a failure. Asked again
			// after a while, so a changed rule (or a source collected again) takes effect.
			fs.LastErr = r.Error
			fs.RetryAfter = time.Now().Add(ruleRecheck)
			log.Printf("%s %s: %s", r.Status, filepath.Base(p.path), r.Error)
		default:
			fs.RecordID = r.RecordID
			*sent++
			// Stored without T3's project and tag with the owner's leave (-reclassify-without-t3): no longer held.
			if !p.t3 && reclassifyWithoutT3 {
				delete(st.T3Sessions, p.id)
				delete(st.T3Unknown, p.id)
			}
			if r.Status != "unchanged" {
				log.Printf("%s %s -> %s (%d redactions)", r.Status, filepath.Base(p.path), r.RecordID, r.Redactions)
			}
		}
		st.Files[p.path] = fs
	}
	return saveState(statePath, st)
}

// knownStatus: the result statuses the server sends (ingest.ts IngestResult): stored (created, updated, unchanged, held),
// or one of the outcomes handled above.
func knownStatus(s string) bool {
	switch s {
	case "created", "updated", "unchanged", "held", "rejected", "error", "deleted", "skipped", "deferred":
		return true
	}
	return false
}

// failures counts earlier failed attempts at this version of the session: its file and what is sent with it (meta:
// the rendering and its details), as candidate selection identifies a version. A file that has changed since, or a
// session rendered differently (a renderer update, corrected details), starts again with a fresh allowance (QC363-2).
func failures(st *state, path string, info os.FileInfo, meta string) int {
	if f := st.Files[path]; f != nil && f.Size == info.Size() && f.ModTime.Equal(info.ModTime()) && f.Meta == meta {
		return f.Failures
	}
	return 0
}

// transcripts lists top-level session files (<project>/<session>.jsonl); side-chain transcripts in
// deeper folders are skipped.
func transcripts(root string) ([]string, error) {
	dirs, err := os.ReadDir(root)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", root, err)
	}
	var out []string
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		// Listed, not globbed: a bracket in the profile or project path ("Tom[work]") is part of the name, not a pattern
		// (QC362-2). A folder that can't be read fails the run rather than looking empty.
		files, err := os.ReadDir(filepath.Join(root, d.Name()))
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", filepath.Join(root, d.Name()), err)
		}
		for _, f := range files {
			if !f.IsDir() && strings.HasSuffix(f.Name(), ".jsonl") {
				out = append(out, filepath.Join(root, d.Name(), f.Name()))
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

// unchangedSince reports whether the file is still the version that was listed (stat'd before
// reading): a snapshot must be one version of the file.
func unchangedSince(path string, info os.FileInfo) bool {
	after, err := os.Stat(path)
	return err == nil && after.Size() == info.Size() && after.ModTime().Equal(info.ModTime())
}

// parseSnapshot parses one version of a session file. A file small enough to keep as an original
// is read whole (and returned); a larger one is parsed as it streams. Either way, if the file
// changed while being read it is skipped this run (no state is recorded, so the next run tries
// again).
func parseSnapshot(path string, info os.FileInfo, parse func(io.Reader) error) ([]byte, error) {
	if info.Size() <= originalMax {
		// At most one byte more than the size it was listed with: a file that grew since (it may be far
		// larger now) is known changed without reading the rest of it.
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		raw, err := io.ReadAll(io.LimitReader(f, info.Size()+1))
		f.Close()
		if err != nil {
			return nil, err
		}
		if !unchangedSince(path, info) || int64(len(raw)) != info.Size() {
			return nil, fmt.Errorf("changed while being read")
		}
		return raw, parse(bytes.NewReader(raw))
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := parse(io.LimitReader(f, info.Size())); err != nil {
		return nil, err
	}
	if !unchangedSince(path, info) {
		return nil, fmt.Errorf("changed while being read")
	}
	return nil, nil
}

// sessionItem is the ingest item for a rendered session, with its original (redacted value by
// value) when it was small enough to keep.
func sessionItem(source string, s *Session, tags []string, path string, info os.FileInfo, raw []byte) ([]byte, error) {
	it := item{
		Source:    source,
		SourceRef: s.ID,
		Type:      "conversation",
		Title:     s.Title,
		Project:   s.Project,
		BodyMD:    s.Body,
		Tags:      tags,
		// The reference manifest: what the server makes dependencies of the session, and whether it is complete.
		Refs:         append([]string{}, s.Refs...),
		RefsComplete: s.RefsComplete,
	}
	if !s.Started.IsZero() {
		it.SourceCreatedAt = s.Started.Format(time.RFC3339)
	}
	// The version marker is the file's own modification time (full precision): it moves with
	// every change, summaries and metadata included, so the server can tell a delayed older upload
	// from a newer one. Message times stay in the body.
	it.SourceModifiedAt = info.ModTime().UTC().Format(time.RFC3339Nano)
	// Layer 1: the transcript as read, with credentials redacted value by value, when it is a
	// reasonable size.
	if raw != nil && len(raw) <= originalMax {
		red, _ := redactJSONL(raw)
		it.OriginalB64 = base64.StdEncoding.EncodeToString(red)
		it.OriginalMime = "application/x-ndjson"
		it.OriginalName = filepath.Base(path)
	}
	return json.Marshal(it)
}

func renderClaude(path string, info os.FileInfo, t3 map[string]*t3Thread) ([]byte, error) {
	id := strings.TrimSuffix(filepath.Base(path), ".jsonl")
	var s *Session
	raw, err := parseSnapshot(path, info, func(r io.Reader) (err error) {
		s, err = ParseTranscriptWith(r, id, t3)
		return err
	})
	if err != nil {
		return nil, err
	}
	if s.Messages == 0 {
		return nil, nil // nothing said yet
	}
	tags := []string{"claude-code"}
	if t3[s.ID] != nil {
		tags = append(tags, "t3-code")
	}
	if s.RefsOverflow {
		tags = append(tags, "lineage-incomplete") // its dependencies couldn't all be listed
	}
	if s.Private {
		tags = append(tags, "owner-only") // it called a TensorBank tool whose answer no citation bounds
	}
	return sessionItem("claude-code", s, tags, path, info, raw)
}

func renderCodex(path string, info os.FileInfo, names codexNames) ([]byte, error) {
	var s *CodexSession
	raw, err := parseSnapshot(path, info, func(r io.Reader) (err error) {
		s, err = ParseCodex(r, codexFileID(path), names)
		return err
	})
	if err != nil {
		return nil, err
	}
	if s.Skip || s.Messages == 0 {
		return nil, nil // a sub-agent's session, or nothing said yet
	}
	tags := []string{"codex"}
	if names.t3[s.ID] != nil {
		tags = append(tags, "t3-code")
	}
	if s.RefsOverflow {
		tags = append(tags, "lineage-incomplete") // its dependencies couldn't all be listed
	}
	if s.Private {
		tags = append(tags, "owner-only") // it called a TensorBank tool whose answer no citation bounds
	}
	return sessionItem("codex", &s.Session, tags, path, info, raw)
}

// How long one SSH command may take (an established connection whose remote command never returns): past it, the
// command is killed and counts as failed, so a run always ends and the schedule is never held (a macOS LaunchAgent has
// no run limit of its own; Windows and systemd do). runDeadline bounds the whole run the same way.
var (
	dueTimeout  = 2 * time.Minute
	sendTimeout = 15 * time.Minute
	runDeadline = 2 * time.Hour
)

// boundedCommand is exec.Command under a timeout: the process is killed when it passes, and waiting for its output
// stops a few seconds later however its pipes are held.
func boundedCommand(timeout time.Duration, name string, args ...string) (*exec.Cmd, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = 5 * time.Second
	return cmd, cancel
}

// due asks the server whether this source is due to run now. Any failure to ask counts as due: the
// server still applies its source rules to whatever arrives.
func due(source string, cfg Config) bool {
	if cfg.device() {
		return deviceDue(source, cfg)
	}
	args := append(append([]string{}, cfg.SSHArgs...), cfg.Target, dueCommand+source)
	cmd, cancel := boundedCommand(dueTimeout, cfg.SSHExe, args...)
	defer cancel()
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return true
	}
	var r struct {
		Due      bool     `json:"due"`
		Released []string `json:"released"`
	}
	if json.Unmarshal(bytes.TrimSpace(out), &r) != nil {
		return true
	}
	noteReleased(source, r.Released)
	return r.Due
}

// released holds, per source, the records the owner deleted and then allowed back in (Allow re-import), as the due
// answer lists them: their sessions are sent again at this run even though the files haven't changed.
var released = map[string]map[string]bool{}

func noteReleased(source string, ids []string) {
	m := map[string]bool{}
	for _, id := range ids {
		m[id] = true
	}
	released[source] = m
}

// applyReleased forgets the checkpoints of sessions whose records were allowed back in, so they are sent again.
func applyReleased(st *state, ids map[string]bool) int {
	n := 0
	for _, f := range st.Files {
		if f == nil || len(ids) == 0 {
			continue
		}
		if (f.RecordID != "" && ids[f.RecordID]) || (f.DeletedID != "" && ids[f.DeletedID]) {
			f.RecordID, f.DeletedID, f.Deleted, f.RetryAfter = "", "", false, time.Time{}
			n++
		}
	}
	return n
}

func send(source string, cfg Config, batch []pending) (map[int]result, error) {
	var in bytes.Buffer
	for _, p := range batch {
		in.Write(p.line)
		in.WriteByte('\n')
	}
	var text string
	if cfg.device() {
		t, err := deviceSend(source, cfg, &in)
		if err != nil {
			return nil, err
		}
		text = t
	} else {
		// The version goes with the batch, so TensorBank can say when this build is out of date.
		args := append(append([]string{}, cfg.SSHArgs...), cfg.Target, remoteCommand+source+" --collector-version="+version)
		cmd, cancel := boundedCommand(sendTimeout, cfg.SSHExe, args...)
		defer cancel()
		hideWindow(cmd)
		cmd.Stdin = &in
		var out, errOut bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &errOut
		if err := cmd.Run(); err != nil {
			msg := strings.TrimSpace(errOut.String())
			if len(msg) > 300 {
				msg = msg[:300]
			}
			return nil, fmt.Errorf("%v: %s", err, msg)
		}
		text = out.String()
	}
	results := map[int]result{}
	for _, line := range strings.Split(text, "\n") {
		var r result
		if json.Unmarshal([]byte(strings.TrimSpace(line)), &r) == nil && r.Line > 0 {
			results[r.Line] = r
		}
	}
	if len(results) == 0 {
		return nil, errors.New("server returned no results")
	}
	return results, nil
}

// loadState reads a checkpoint file. Only one that doesn't exist yet is empty state: one that can't be read or isn't a
// checkpoint is an error, and the run stops without saving or sending (it is left as it is for the owner to look at).
// Starting afresh would drop the sessions held as T3 threads' (T3Sessions, T3Unknown) and send them reclassified.
func loadState(path string) (*state, error) {
	st := &state{Files: map[string]*fileState{}}
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return st, nil
		}
		return nil, fmt.Errorf("read checkpoint %s: %w", path, err)
	}
	st, err = decodeState(raw)
	if err != nil {
		return nil, fmt.Errorf("%s is not a checkpoint file (left as it is; nothing was sent): %w", path, err)
	}
	return st, nil
}

// decodeState reads a checkpoint strictly: a JSON object with a files object whose entries are all objects (every
// checkpoint ever written has one; optional fields may be missing). null, {}, an unrelated object or a null entry is not a
// checkpoint: taking it as one would start afresh and drop the T3 holds (loadState, and pairing's adoptLegacyCheckpoints).
func decodeState(raw []byte) (*state, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil, err
	}
	if top == nil {
		return nil, errors.New("not a JSON object")
	}
	filesRaw, ok := top["files"]
	if !ok {
		return nil, errors.New("no files")
	}
	var files map[string]json.RawMessage
	if err := json.Unmarshal(filesRaw, &files); err != nil || files == nil {
		return nil, errors.New("files is not an object")
	}
	for _, e := range files {
		var entry map[string]json.RawMessage
		if err := json.Unmarshal(e, &entry); err != nil || entry == nil {
			return nil, errors.New("a files entry is not an object")
		}
	}
	st := &state{}
	if err := json.Unmarshal(raw, st); err != nil {
		return nil, err
	}
	if st.Files == nil {
		st.Files = map[string]*fileState{}
	}
	return st, nil
}

// isDigest reports whether a checkpoint's Meta is already a metaDigest.
func isDigest(s string) bool {
	if len(s) != 32 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// migrateMeta replaces plain metadata in older checkpoints (every entry, whether or not its
// transcript still exists) with its digest, the same value a fresh run computes, so nothing is
// sent again. Returns whether anything changed.
func migrateMeta(st *state) bool {
	changed := false
	for _, f := range st.Files {
		if f.Meta != "" && !isDigest(f.Meta) {
			f.Meta = metaDigest(f.Meta)
			changed = true
		}
	}
	return changed
}

func saveState(path string, st *state) error {
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func openLog(path string) *os.File {
	if info, err := os.Stat(path); err == nil && info.Size() > logMaxBytes {
		_ = os.Rename(path, path+".1")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		f, _ = os.Open(os.DevNull)
	}
	return f
}
