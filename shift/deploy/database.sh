#!/bin/sh
# The scripts and the hub must always operate on the same database.
set -eu
cd "${1:-.}"
for file in .env compose.override.yaml; do
  [ -e "$file" ] || continue
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?SHIFT_DATABASE_URL(_FILE)?[[:space:]]*(=|:|$)' "$file" ||
     { [ "$file" = compose.override.yaml ] && grep -Ev '^[[:space:]]*#' "$file" | grep -q 'SHIFT_DATABASE_URL'; }; then
    echo "Remove SHIFT_DATABASE_URL or SHIFT_DATABASE_URL_FILE from $file because this installation uses its bundled PostgreSQL." >&2
    exit 1
  fi
done
