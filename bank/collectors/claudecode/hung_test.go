package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// A hung SSH command (connected, the remote command never returning) is killed at its timeout: the run goes on.
func TestHungSSHIsBounded(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the ssh stand-in")
	}
	dir := t.TempDir()
	fake := filepath.Join(dir, "ssh")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nsleep 60\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	old := dueTimeout
	dueTimeout = time.Second
	defer func() { dueTimeout = old }()
	start := time.Now()
	if !due("claude-code", Config{SSHExe: fake, Target: "tb@example"}) {
		t.Fatal("a failed ask must count as due")
	}
	if d := time.Since(start); d > 15*time.Second {
		t.Fatalf("due took %s; the SSH command wasn't bounded", d)
	}
}
