// Fixture for W3-CORE-006 tests: a child that installs a no-op SIGTERM
// handler so only SIGKILL can actually terminate it, proving the
// escalation path. Never invoked directly.
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
