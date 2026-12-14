package x

import "os/exec"

func f(host string) {
	// ruleid: go-command-shell
	exec.Command("sh", "-c", "ping -c 1 "+host)
	// ok: go-command-shell
	exec.Command("sh", "-c", "date")
	// ok: go-command-shell
	exec.Command("ping", "-c", "1", host)
}
