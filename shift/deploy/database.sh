#!/bin/sh
# The hub and the scripts have to use the same database: sh database.sh [files to look into]
set -eu
[ $# -gt 0 ] || set -- .env compose.override.yaml
for file in "$@"; do
  if grep -Ev '^[[:space:]]*#|@postgres:5432/shift|SHIFT_DATABASE_URL[[:space:]]*[=:][[:space:]]*$' "$file" 2>/dev/null | grep -q SHIFT_DATABASE_URL; then
    echo "$file names another PostgreSQL. Shift runs and saves only its bundled one: move any data there, then take SHIFT_DATABASE_URL out." >&2
    exit 1
  fi
done
