package main

import "testing"

// Two banks behind one host on different forwarded ports are two destinations; the default port adds nothing.
func TestDestinationCountsThePort(t *testing.T) {
	a := destinationOf(Config{Target: "me@localhost", SSHArgs: []string{"-p", "2222"}})
	b := destinationOf(Config{Target: "me@localhost", SSHArgs: []string{"-o", "Port=2223"}})
	if a == b {
		t.Fatalf("ports 2222 and 2223 give one destination: %s", a)
	}
	for _, args := range [][]string{nil, {"-p", "22"}, {"-oPort 22"}} {
		if d := destinationOf(Config{Target: "me@localhost", SSHArgs: args}); d != "ssh:me@localhost" {
			t.Fatalf("%v: %s, want the destination as before ports were counted", args, d)
		}
	}
	if d := destinationOf(Config{Target: "me@localhost", SSHArgs: []string{"-p", "2222", "-o", "Port 2224"}}); d != "ssh:me@localhost:2222" {
		t.Fatalf("the first port should win, as for ssh: %s", d)
	}
	// Only the first changes the destination (ssh ignores the later ones).
	x := destinationOf(Config{Target: "me@localhost", SSHArgs: []string{"-p", "2222", "-o", "Port=2224"}})
	y := destinationOf(Config{Target: "me@localhost", SSHArgs: []string{"-p", "2223", "-o", "Port=2224"}})
	if x == y {
		t.Fatalf("different first ports give one destination: %s", x)
	}
}
