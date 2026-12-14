<?php
// ruleid: php-eval
eval($_GET['expr']);
// ok: php-eval
eval("return 1;");
