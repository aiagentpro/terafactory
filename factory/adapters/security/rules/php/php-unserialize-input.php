<?php
// ruleid: php-unserialize-input
$o = unserialize($_COOKIE['cart']);
// ok: php-unserialize-input
$o = json_decode($_COOKIE['cart'], true);
