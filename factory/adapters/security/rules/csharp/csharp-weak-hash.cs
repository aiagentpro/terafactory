class A {
  void F() {
    // ruleid: csharp-weak-hash
    var h = MD5.Create();
    // ok: csharp-weak-hash
    var s = SHA256.Create();
  }
}
