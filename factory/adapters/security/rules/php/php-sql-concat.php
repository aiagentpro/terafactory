<?php
// ruleid: php-sql-concat
mysqli_query($conn, "SELECT * FROM users WHERE name = '" . $name . "'");
// ruleid: php-sql-concat
$pdo->query("SELECT * FROM users WHERE id = " . $id);
$sql = "DELETE FROM users WHERE id = $id";
// ruleid: php-sql-concat
$pdo->exec($sql);
// ok: php-sql-concat
$stmt = $pdo->prepare("SELECT * FROM users WHERE id = ?");
$safe = "SELECT * FROM users";
// ok: php-sql-concat
$pdo->query($safe);
