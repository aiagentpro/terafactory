class A {
  void F(string cmd) {
    // ruleid: csharp-process-start
    Process.Start(cmd);
    // ok: csharp-process-start
    Process.Start("notepad.exe");
  }
}
