// ruleid: js-sql-string-concat
db.query("SELECT * FROM users WHERE name = '" + name + "'");
// ruleid: js-sql-string-concat
db.query(`SELECT * FROM users WHERE id = ${id}`);
const sql = `DELETE FROM users WHERE id = ${id}`;
// ruleid: js-sql-string-concat
db.execute(sql);
// ok: js-sql-string-concat
db.query("SELECT * FROM users WHERE name = $1", [name]);
const safe = "SELECT * FROM users WHERE id = $1";
// ok: js-sql-string-concat
db.query(safe, [id]);
