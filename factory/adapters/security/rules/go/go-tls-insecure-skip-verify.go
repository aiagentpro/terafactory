package x

import "crypto/tls"

func f() {
	// ruleid: go-tls-insecure-skip-verify
	_ = &tls.Config{InsecureSkipVerify: true}
	// ok: go-tls-insecure-skip-verify
	_ = &tls.Config{MinVersion: tls.VersionTLS12}
}
