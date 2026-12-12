//go:build windows

package main

import (
	"os/exec"
	"syscall"
)

// hideWindow keeps ssh.exe from flashing a console window when run from Task Scheduler.
func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
}
