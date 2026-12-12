package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Device mode: instead of SSH, the collector talks to TensorBank's device listener over the private network
// (Tailscale), with its own device token. `pair` exchanges a one-time pairing code (from TensorBank → Connections →
// Devices → Add device) for that token, kept sealed (DPAPI on Windows, owner-only file elsewhere), and switches
// collector.json to device mode. The server, not the network, decides: a paused device's items wait, a revoked
// device is refused.

const deviceTokenName = "device.token"

// deviceClient goes straight to the server, never through a proxy from the environment (HTTP_PROXY and the like):
// over plain http on the private network, a proxy would see the device token and every transcript.
// Nor does it follow redirects: a redirect could send the token and a transcript elsewhere, or downgrade to plain
// http, past checkServerURL; the server never sends one, so one is an error.
var deviceClient = &http.Client{
	Timeout:   10 * time.Minute,
	Transport: directTransport(),
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func directTransport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = nil
	return t
}

// checkServerURL accepts http only for a private-network address (Tailscale's ranges, a *.ts.net name, or this
// machine); anything else must be https.
func checkServerURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("the server is a URL like http://100.x.y.z:7412")
	}
	if u.Scheme == "https" {
		return u, nil
	}
	host := u.Hostname()
	if strings.HasSuffix(strings.ToLower(host), ".ts.net") || host == "localhost" {
		return u, nil
	}
	ip := net.ParseIP(host)
	_, cgnat, _ := net.ParseCIDR("100.64.0.0/10")
	_, ts6, _ := net.ParseCIDR("fd7a:115c:a1e0::/48")
	if ip != nil && (cgnat.Contains(ip) || ts6.Contains(ip) || ip.IsLoopback()) {
		return u, nil
	}
	return nil, errors.New("plain http is only for the private network (Tailscale); use https otherwise")
}

func tokenPath(cfg Config) string {
	if cfg.DeviceTokenFile != "" {
		return cfg.DeviceTokenFile
	}
	return filepath.Join(appDataDir(), deviceTokenName)
}

// appDataDir is the collector's own per-user folder (checkpoints, log, device token), always absolute whatever the
// working directory: %LOCALAPPDATA%\TensorBank on Windows; elsewhere the user's config directory
// (~/Library/Application Support on macOS, $XDG_CONFIG_HOME or ~/.config on Linux), then the home directory. On
// Linux and macOS the package's settings folder (TB_STATE, set in every scheduled job by install.sh) comes first, so
// pairing, scheduled and manual runs all use the same lock, checkpoints and token.
func appDataDir() string {
	if runtime.GOOS != "windows" {
		if d := os.Getenv("TB_STATE"); d != "" && filepath.IsAbs(d) {
			return filepath.Clean(d)
		}
	}
	if runtime.GOOS == "windows" {
		if d := os.Getenv("LOCALAPPDATA"); d != "" && filepath.IsAbs(d) {
			return filepath.Join(d, "TensorBank")
		}
	}
	if d, err := os.UserConfigDir(); err == nil && filepath.IsAbs(d) {
		return filepath.Join(d, "TensorBank")
	}
	if home, err := os.UserHomeDir(); err == nil && filepath.IsAbs(home) {
		return filepath.Join(home, ".tensorbank")
	}
	exe, _ := os.Executable()
	return filepath.Join(filepath.Dir(exe), "TensorBank")
}

func readDeviceToken(cfg Config) (string, error) {
	sealed, err := os.ReadFile(tokenPath(cfg))
	if err != nil {
		return "", fmt.Errorf("no device token (pair this device first): %w", err)
	}
	plain, err := unseal(sealed)
	if err != nil {
		return "", fmt.Errorf("the device token can't be read on this account: %w", err)
	}
	return strings.TrimSpace(string(plain)), nil
}

func deviceRequest(cfg Config, method, path string, body io.Reader) (*http.Response, error) {
	u, err := checkServerURL(cfg.ServerURL)
	if err != nil {
		return nil, err
	}
	token, err := readDeviceToken(cfg)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(method, u.String()+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Collector-Version", version)
	if body != nil {
		req.Header.Set("Content-Type", "application/x-ndjson")
	}
	return deviceClient.Do(req)
}

// deviceDue asks the device listener whether this source is due for this device. Failing to ask counts as not due
// here (unlike over SSH): a revoked or unreachable device shouldn't keep reading and sending.
func deviceDue(source string, cfg Config) bool {
	resp, err := deviceRequest(cfg, http.MethodGet, "/device/v1/due?source="+url.QueryEscape(source), nil)
	if err != nil {
		log.Printf("device: %v", err)
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		log.Printf("device: the server answered %s", resp.Status)
		return false
	}
	var r struct {
		Due      bool     `json:"due"`
		Released []string `json:"released"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&r) != nil {
		return false
	}
	noteReleased(source, r.Released)
	return r.Due
}

func deviceSend(source string, cfg Config, in *bytes.Buffer) (string, error) {
	resp, err := deviceRequest(cfg, http.MethodPost, "/device/v1/ingest?source="+url.QueryEscape(source), in)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return "", fmt.Errorf("the server answered %s: %s", resp.Status, msg)
	}
	return string(out), nil
}

// pairMain is `tb-collector pair --server URL --code CODE`: the one-time pairing, then device mode.
// checkCheckpoints reads both checkpoint files strictly, changing nothing: a missing one is fine, one that can't be read
// or isn't a checkpoint (decodeState) is an error.
func checkCheckpoints(stateDir string) error {
	for _, name := range []string{"claude-code-state.json", "codex-state.json"} {
		raw, err := os.ReadFile(filepath.Join(stateDir, name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return fmt.Errorf("%s: %w", name, err)
		}
		if _, err := decodeState(raw); err != nil {
			return fmt.Errorf("%s is not a checkpoint file: %w", name, err)
		}
	}
	return nil
}

// adoptLegacyCheckpoints gives each checkpoint file without a destination the given one (pairing calls it with the
// destination it is replacing).
func adoptLegacyCheckpoints(stateDir, dest string) error {
	for _, name := range []string{"claude-code-state.json", "codex-state.json"} {
		p := filepath.Join(stateDir, name)
		if _, err := os.Stat(p); err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return err
		}
		// Read strictly: a checkpoint that can't be read or understood stops pairing (never replaced by an empty one).
		raw, err := os.ReadFile(p)
		if err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		st, err := decodeState(raw)
		if err != nil {
			return fmt.Errorf("%s is not a checkpoint file: %w", name, err)
		}
		if st.Destination == "" {
			st.Destination = dest
			if err := saveState(p, st); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
		}
	}
	return nil
}

// safeName keeps a server-given id to file-name characters.
func safeName(s string) string {
	b := make([]rune, 0, len(s))
	for _, r := range s {
		if r == '_' || r == '-' || (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') {
			b = append(b, r)
		}
	}
	if len(b) == 0 {
		return "device"
	}
	return string(b)
}

func pairMain(args []string) int {
	fs := flag.NewFlagSet("pair", flag.ContinueOnError)
	exe, _ := os.Executable()
	server := fs.String("server", "", "TensorBank's device address, e.g. http://100.x.y.z:7412")
	code := fs.String("code", "", "the pairing code TensorBank showed")
	configPath := fs.String("config", filepath.Join(filepath.Dir(exe), configFileName), "collector settings (JSON)")
	stateDir := fs.String("state-dir", appDataDir(), "the collector's folder (its run lock)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *server == "" || *code == "" {
		fmt.Fprintln(os.Stderr, "usage: tb-collector-claudecode pair --server http://100.x.y.z:7412 --code XXXX-XXXX-XXXX")
		return 2
	}
	u, err := checkServerURL(*server)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	// Never while a collection runs (it holds the old server and token; it must not mix them with the new ones).
	unlock, err := lockRun(filepath.Join(*stateDir, "collector.lock"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "a collection run is in progress; try pairing again in a minute")
		return 1
	}
	defer unlock()
	// The current settings, read before the code is used: missing is fine (a first enrollment); unreadable or not valid
	// JSON stops here, so the SSH settings the AI worker needs are never replaced by an empty file. A UTF-8 BOM (Windows
	// PowerShell 5.1 writes one) is allowed.
	var cfg Config
	if raw, err := os.ReadFile(*configPath); err == nil {
		if err := json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &cfg); err != nil {
			fmt.Fprintf(os.Stderr, "%s isn't valid settings (%v); fix or remove it, then pair again\n", *configPath, err)
			return 1
		}
	} else if !os.IsNotExist(err) {
		fmt.Fprintf(os.Stderr, "could not read %s: %v\n", *configPath, err)
		return 1
	}
	// The checkpoints, read strictly before the code is used: one that isn't a checkpoint stops pairing here, so a code is
	// never spent (nor a device enrolled on the server) by a pairing that couldn't finish.
	if err := checkCheckpoints(*stateDir); err != nil {
		fmt.Fprintf(os.Stderr, "could not read the collector's checkpoints (the code was not used): %v\n", err)
		return 1
	}
	body, _ := json.Marshal(map[string]string{"code": *code, "version": version})
	resp, err := deviceClient.Post(u.String()+"/device/v1/pair", "application/json", bytes.NewReader(body))
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not reach TensorBank at %s (is Tailscale connected?): %v\n", u.Host, err)
		return 1
	}
	defer resp.Body.Close()
	var r struct {
		DeviceID string `json:"device_id"`
		Name     string `json:"name"`
		Token    string `json:"token"`
		Message  string `json:"message"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&r)
	if resp.StatusCode != http.StatusCreated || !strings.HasPrefix(r.Token, "tbdv_") {
		fmt.Fprintf(os.Stderr, "pairing refused (%s): %s\n", resp.Status, r.Message)
		return 1
	}
	sealed, err := seal([]byte(r.Token))
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not protect the device token: %v\n", err)
		return 1
	}
	// Each enrollment has its own token file, and the settings naming it (with its server) are replaced in one step:
	// a token is only ever used with the server it was issued by, and a failed write leaves the old enrollment whole.
	oldToken := tokenPath(cfg)
	// Checkpoints from before destinations were kept are the old destination's: recorded as such now (under the lock,
	// before the settings change), so the next run sees the new destination as a change and delivers them all there.
	// If that can't be saved, nothing changes (the settings and token are left as they are).
	if err := adoptLegacyCheckpoints(*stateDir, destinationOf(cfg)); err != nil {
		fmt.Fprintf(os.Stderr, "could not update the collector's checkpoints (nothing changed; pair again with a new code): %v\n", err)
		return 1
	}
	tp := filepath.Join(filepath.Dir(oldToken), "device-"+safeName(r.DeviceID)+".token")
	_ = os.MkdirAll(filepath.Dir(tp), 0o700)
	if err := os.WriteFile(tp, sealed, 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "could not save the device token: %v\n", err)
		return 1
	}
	cfg.Mode, cfg.ServerURL, cfg.DeviceTokenFile = "device", u.String(), tp
	out, _ := json.MarshalIndent(cfg, "", "  ")
	tmp := *configPath + ".tmp"
	werr := os.WriteFile(tmp, out, 0o600)
	if werr == nil {
		werr = os.Rename(tmp, *configPath)
	}
	if werr != nil {
		_ = os.Remove(tmp)
		_ = os.Remove(tp)
		fmt.Fprintf(os.Stderr, "could not update %s (nothing changed; pair again with a new code): %v\n", *configPath, werr)
		return 1
	}
	if oldToken != tp {
		_ = os.Remove(oldToken)
	}
	fmt.Printf("Paired as %q (%s). The collector now sends to %s.\n", r.Name, runtime.GOOS, u.Host)
	return 0
}
