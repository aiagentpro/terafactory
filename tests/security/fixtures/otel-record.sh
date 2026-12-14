#!/usr/bin/env bash
# Fake observability adapter for seeded-secrets.test.ts: records the span
# payload it is handed to $TERA_TEST_OTEL_OUT. Not a shipped adapter.
set -euo pipefail
if [ "$1" = "tera_observability_flush_span" ]; then
  printf '%s\n' "$2" >> "$TERA_TEST_OTEL_OUT"
fi
