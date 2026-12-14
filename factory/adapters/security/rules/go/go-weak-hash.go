package x

import (
	"crypto/md5"
	"crypto/sha256"
)

func f(b []byte) {
	// ruleid: go-weak-hash
	md5.Sum(b)
	// ok: go-weak-hash
	sha256.Sum256(b)
}
