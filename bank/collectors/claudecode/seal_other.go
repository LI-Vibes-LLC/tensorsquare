//go:build !windows

package main

// Elsewhere the device token is kept as written, in a file only this account can read (0600, see pairMain).
func seal(plain []byte) ([]byte, error) { return append([]byte(nil), plain...), nil }

func unseal(sealed []byte) ([]byte, error) { return sealed, nil }
