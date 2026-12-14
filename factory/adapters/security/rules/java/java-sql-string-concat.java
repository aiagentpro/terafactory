class A {
  void f(java.sql.Connection conn, java.sql.Statement st, String name) throws Exception {
    // ruleid: java-sql-string-concat
    st.executeQuery("SELECT * FROM users WHERE name = '" + name + "'");
    String query = "SELECT * FROM users WHERE name = '" + name + "'";
    // ruleid: java-sql-string-concat
    st.executeQuery(query);
    String formatted = String.format("DELETE FROM users WHERE name = '%s'", name);
    // ruleid: java-sql-string-concat
    conn.createStatement().executeUpdate(formatted);
    // ok: java-sql-string-concat
    st.executeQuery("SELECT * FROM users");
    String safe = "SELECT * FROM users WHERE name = ?";
    // ok: java-sql-string-concat
    java.sql.PreparedStatement ps = conn.prepareStatement(safe);
    ps.setString(1, name);
  }
}
