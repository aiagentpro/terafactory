def f(conn, cur, name):
    # ruleid: python-sql-string-concat
    conn.execute(f"SELECT * FROM users WHERE name = '{name}'")
    sql = "DELETE FROM users WHERE name = '" + name + "'"
    # ruleid: python-sql-string-concat
    cur.execute(sql)
    q = "SELECT * FROM users WHERE name = '%s'" % name
    # ruleid: python-sql-string-concat
    cur.executemany(q, [])
    # ok: python-sql-string-concat
    conn.execute("SELECT * FROM users WHERE name = ?", (name,))
    safe = "SELECT * FROM users WHERE name = %s"
    # ok: python-sql-string-concat
    cur.execute(safe, (name,))
    # ok: python-sql-string-concat
    conn.execute(f"SELECT * FROM users")
