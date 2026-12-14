class A {
  void F(string name, SqlConnection c) {
    // ruleid: csharp-sql-string-concat
    var cmd = new SqlCommand("SELECT * FROM users WHERE name = '" + name + "'", c);
    var q = $"DELETE FROM users WHERE name = '{name}'";
    // ruleid: csharp-sql-string-concat
    var del = new SqlCommand(q, c);
    // ok: csharp-sql-string-concat
    var ok = new SqlCommand("SELECT * FROM users WHERE name = @name", c);
    var safe = "SELECT * FROM users WHERE name = @name";
    // ok: csharp-sql-string-concat
    var ok2 = new SqlCommand(safe, c);
  }
}
