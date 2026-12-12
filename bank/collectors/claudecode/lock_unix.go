//go:build !windows

package main

import (
	"os"
	"syscall"
)

// tryLockFile takes an exclusive, non-blocking flock(2) on the open file: held until the file is closed or the process
// ends, however it ends (install.sh takes the same lock through Perl's flock).
func tryLockFile(f *os.File) error {
	return syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
}
