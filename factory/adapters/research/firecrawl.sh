#!/usr/bin/env bash
# research=firecrawl — web fetch/search via the Firecrawl API.
# Requires env var: FIRECRAWL_API_KEY
# Implements both functions from adapters/research/CONTRACT.md.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/../runtime/common.sh"

readonly _FIRECRAWL_API="https://api.firecrawl.dev/v1"

_firecrawl_check() {
  if [ -z "${FIRECRAWL_API_KEY:-}" ]; then
    printf '{"ok":false,"reason":"FIRECRAWL_API_KEY_not_set","provider":"firecrawl"}\n'
    return 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    printf '{"ok":false,"reason":"no_http_client"}\n'
    return 1
  fi
  return 0
}

tera_research_fetch() {
  local url="$1"
  local output_path="$2"

  tera_log "research.fetch.start" "provider=firecrawl" "url=$url" >&2

  _firecrawl_check || return 0

  mkdir -p "$(dirname "$output_path")"

  # Escape url for JSON.
  local escaped_url="${url//\"/\\\"}"

  local response
  response=$(curl -sS \
    --header "Authorization: Bearer ${FIRECRAWL_API_KEY}" \
    --header "Content-Type: application/json" \
    --request POST \
    --data "{\"url\":\"${escaped_url}\",\"formats\":[\"markdown\"]}" \
    "${_FIRECRAWL_API}/scrape" 2>/dev/null)

  local content
  content=$(printf '%s' "$response" | python3 -c "
import sys, json
try:
    data = json.load(sys.stdin)
    # v1 response: data.data.markdown
    print(data.get('data', {}).get('markdown', '') or data.get('markdown', ''))
except Exception:
    print('')
" 2>/dev/null || printf '')

  printf '%s\n' "$content" | tera_atomic_write "$output_path"

  local char_count
  char_count=$(wc -c < "$output_path" | tr -d ' ')

  tera_log "research.fetch.done" "chars=$char_count" >&2

  printf '{"ok":true,"provider":"firecrawl","output_path":"%s","char_count":%s}\n' \
    "$output_path" "$char_count"
}

tera_research_search() {
  local query="$1"
  local output_path="$2"

  tera_log "research.search.start" "provider=firecrawl" "query=$query" >&2

  _firecrawl_check || return 0

  mkdir -p "$(dirname "$output_path")"

  # Escape query for JSON.
  local escaped_query="${query//\"/\\\"}"

  local response
  response=$(curl -sS \
    --header "Authorization: Bearer ${FIRECRAWL_API_KEY}" \
    --header "Content-Type: application/json" \
    --request POST \
    --data "{\"query\":\"${escaped_query}\",\"limit\":5}" \
    "${_FIRECRAWL_API}/search" 2>/dev/null)

  local content
  content=$(printf '%s' "$response" | python3 -c "
import sys, json
try:
    data = json.load(sys.stdin)
    results = data.get('data', [])
    parts = []
    for r in results:
        title = r.get('title', '')
        url = r.get('url', '')
        md = r.get('markdown', '') or r.get('description', '')
        parts.append(f'## {title}\n{url}\n\n{md}')
    print('\n\n---\n\n'.join(parts))
except Exception:
    print('')
" 2>/dev/null || printf '')

  printf '%s\n' "$content" | tera_atomic_write "$output_path"

  local char_count
  char_count=$(wc -c < "$output_path" | tr -d ' ')

  tera_log "research.search.done" "chars=$char_count" >&2

  printf '{"ok":true,"provider":"firecrawl","output_path":"%s","char_count":%s}\n' \
    "$output_path" "$char_count"
}

if [ "${BASH_SOURCE[0]}" = "${0:-}" ]; then
  fn="$1"; shift; "$fn" "$@"
fi
