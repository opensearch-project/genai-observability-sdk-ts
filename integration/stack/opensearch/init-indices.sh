#!/bin/bash
# One-shot job: create the GenAI evaluation ISM policy, index template and the first index
# otel-v1-genai-evaluation-000001 behind the write alias otel-v1-genai-evaluation, before
# Data Prepper starts. Without it the Data Prepper sink would create a concrete index named
# otel-v1-genai-evaluation, which blocks the alias. Same objects as the genai-evaluation-index-init
# job of opensearch-project/observability-stack (init-opensearch-dashboards.py evaluation-index),
# without the retention delete state. Idempotent.
set -euo pipefail

OS="${OPENSEARCH_URL:-http://opensearch:9200}"
DIR=/init
ALIAS=otel-v1-genai-evaluation

status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
put() {
  local path="$1" body="$2" code
  code=$(curl -s -o /tmp/resp -w '%{http_code}' -X PUT -H 'Content-Type: application/json' \
    "$OS/$path" --data-binary "$body")
  if [ "$code" != "200" ] && [ "$code" != "201" ] && \
     ! grep -qE 'resource_already_exists_exception|version_conflict' /tmp/resp; then
    echo "PUT $path failed: $code $(head -c 300 /tmp/resp)" >&2
    exit 1
  fi
}

if [ "$(status "$OS/_plugins/_ism/policies/$ALIAS-policy")" = "404" ]; then
  put "_plugins/_ism/policies/$ALIAS-policy" "@$DIR/otel-v1-genai-evaluation-policy.json"
fi
put "_index_template/$ALIAS-index-template" "@$DIR/otel-v1-genai-evaluation-index-template.json"
if [ "$(status "$OS/_alias/$ALIAS")" != "200" ]; then
  put "$ALIAS-000001" "{\"aliases\":{\"$ALIAS\":{\"is_write_index\":true}}}"
fi
echo "$ALIAS ready"
