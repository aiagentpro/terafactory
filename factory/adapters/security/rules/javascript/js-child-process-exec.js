// ruleid: js-child-process-exec
child_process.exec("ping -c 1 " + host);
// ruleid: js-child-process-exec
execSync(`git log ${ref}`);
// ok: js-child-process-exec
child_process.exec("date");
// ok: js-child-process-exec
execFile("git", ["log", ref]);
