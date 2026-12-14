package x

import (
	"context"
	"database/sql"
	"fmt"
)

func f(ctx context.Context, db *sql.DB, name string) {
	// ruleid: go-sql-string-concat
	db.Query(fmt.Sprintf("SELECT * FROM users WHERE name = '%s'", name))
	// ruleid: go-sql-string-concat
	db.Exec("DELETE FROM users WHERE name = '" + name + "'")
	q := "SELECT * FROM users WHERE name = '" + name + "'"
	// ruleid: go-sql-string-concat
	db.QueryContext(ctx, q)
	// ok: go-sql-string-concat
	db.Query("SELECT * FROM users WHERE name = ?", name)
	safe := "SELECT * FROM users WHERE name = ?"
	// ok: go-sql-string-concat
	db.QueryContext(ctx, safe, name)
}
