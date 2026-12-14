#!/usr/bin/env bash
# research=jina — zero-config web fetch/search via r.jina.ai and s.jina.ai.
# Implements both functions from adapters/research/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

# _http_get <url> <output_path>  — uses curl or wget; returns 1 if neither present.
_http_get() {
  local url="$1"
  local out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -sL "$url" -o "$out"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$out" "$url"
  else
    return 1
  fi
}

tera_research_fetch() {
  local url="$1"
  local output_path="$2"

  tera_log "research.fetch.start" "url=$url" >&2

  mkdir -p "$(dirname "$output_path")"

  if ! _http_get "https://r.jina.ai/${url}" "$output_path" 2>/dev/null; then
    printf '{"ok":false,"reason":"no_http_client"}\n'
    return 0
  fi

  local char_count=0
  if [ -f "$output_path" ]; then
    char_count=$(wc -c < "$output_path" | tr -d ' ')
  fi

  tera_log "research.fetch.done" "chars=$char_count" >&2

  printf '{"ok":true,"provider":"jina","output_path":"%s","char_count":%s}\n' \
    "$output_path" "$char_count"
}

tera_research_search() {
  local query="$1"
  local output_path="$2"

  tera_log "research.search.start" "query=$query" >&2

  mkdir -p "$(dirname "$output_path")"

  # URL-encode the query using python3 (portable).
  local encoded_query
  encoded_query=$(python3 -c "
import sys, urllib.parse
print(urllib.parse.quote(sys.argv[1], safe=''))
" "$query" 2>/dev/null || printf '%s' "$query")

  if ! _http_get "https://s.jina.ai/${encoded_query}" "$output_path" 2>/dev/null; then
    printf '{"ok":false,"reason":"no_http_client"}\n'
    return 0
  fi

  local char_count=0
  if [ -f "$output_path" ]; then
    char_count=$(wc -c < "$output_path" | tr -d ' ')
  fi

  tera_log "research.search.done" "chars=$char_count" >&2

  printf '{"ok":true,"provider":"jina","output_path":"%s","char_count":%s}\n' \
    "$output_path" "$char_count"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
