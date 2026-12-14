class A {
  object F(System.IO.Stream s) {
    // ruleid: csharp-binary-formatter
    var f = new BinaryFormatter();
    return f.Deserialize(s);
  }
}
