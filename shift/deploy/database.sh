#!/bin/sh
# Where Shift keeps its data: the PostgreSQL that comes with it, or your own, which SHIFT_DATABASE_URL in .env names.
#   database.sh rules [folder]   refuses settings that the hub and these scripts would read differently
#   database.sh own [folder]     ends with 0 if it is your own
#   database.sh check            says what your own lacks, or "empty", or "ready"
#   database.sh dump [option]    writes Shift's data as pg_dump does
#   database.sh load             puts such a dump in the place of what your own holds, all of it or nothing
#   database.sh sql <statement>
#   database.sh alone            fails while another hub uses your own
set -eu
fail() { echo "$*" >&2; exit 1; }
does=${1:-}
[ $# = 0 ] || shift

# In a container with PostgreSQL's own programs, see `client` in compose.yaml.
if [ "$does" = client ]; then
  url=$SHIFT_DATABASE_URL
  [ -z "$SHIFT_DATABASE_URL_FILE" ] || url=$(cat "$SHIFT_DATABASE_URL_FILE")
  url=${url%%\?*}
  who=${url#*://}
  who=${who%@*}
  # Not in the arguments: every user of the server can read those.
  case "$who" in *:*) PGPASSWORD=$(printf %b "$(printf %s "${who#*:}" | sed 's/\\/\\\\/g; s/%/\\x/g')") ;; esac
  cat /etc/ssl/certs/ca-certificates.crt /etc/lictory-shift/ca.pem > /tmp/ca.pem
  export PGPASSWORD="${PGPASSWORD:-}" PGSSLMODE=verify-full PGSSLROOTCERT=/tmp/ca.pem PGCONNECT_TIMEOUT=15
  db=postgres://${who%%:*}@${url##*@}
  does=$1
  shift
  case "$does" in
    dump) pg_dump -d "$db" -Fc --schema public --schema drizzle "$@" ;;
    sql) psql -d "$db" -qtA -v ON_ERROR_STOP=1 -c "$1" ;;
    load)
      {
        cat <<SQL
begin;
set local lock_timeout = '30s';
set local client_min_messages = warning;
do \$\$ declare it text; begin
  for it in select format('table if exists %s', oid::regclass) from pg_class
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and pg_has_role(relowner, 'USAGE')
      and not exists (select from pg_depend where classid = 'pg_class'::regclass and objid = pg_class.oid and deptype = 'e') loop
    execute 'drop ' || it || ' cascade';
  end loop;
  for it in select format('routine if exists %s', oid::regprocedure) from pg_proc
    where pronamespace = 'public'::regnamespace and pg_has_role(proowner, 'USAGE')
      and not exists (select from pg_depend where classid = 'pg_proc'::regclass and objid = pg_proc.oid and deptype = 'e') loop
    execute 'drop ' || it || ' cascade';
  end loop;
end \$\$;
drop schema if exists drizzle cascade;
create schema drizzle;
SQL
        # Without the last line PostgreSQL takes nothing. How old the backups of back then were says nothing about now.
        if pg_restore --no-owner --no-privileges --schema public --schema drizzle --exit-on-error -f -; then
          echo "select count(*) from public.organization; delete from public.worker_pass where id like 'backup%'; commit;"
        else touch /tmp/damaged; fi
      } | psql -d "$db" -q -v ON_ERROR_STOP=1 >/dev/null
      [ ! -e /tmp/damaged ] ;;
  esac
  exit
fi

cd "$(dirname "$0")"
own() { grep -v '@postgres:5432/shift$' "$1/.env" 2>/dev/null | grep -Eq '^SHIFT_DATABASE_URL(_FILE)?=.'; }
client() { docker compose --progress quiet run --rm --no-deps -T client "$@"; }
case "$does" in
  rules)
    in=${1:-.}
    ! grep -v '^[[:space:]]*#' "$in/compose.override.yaml" 2>/dev/null | grep -q SHIFT_DATABASE_URL ||
      fail "compose.override.yaml names a PostgreSQL. These scripts read it in .env: write SHIFT_DATABASE_URL there."
    ! grep -Ev '^[[:space:]]*#|^SHIFT_DATABASE_URL(_FILE)?=' "$in/.env" 2>/dev/null | grep -q SHIFT_DATABASE_URL ||
      fail ".env has to name the PostgreSQL as SHIFT_DATABASE_URL=postgres://..., without spaces or anything before it." ;;
  own) own "${1:-.}" ;;
  check) docker compose --progress quiet run --rm --no-deps -T hub node hub/src/db/check.ts </dev/null ;;
  dump)
    if own .; then client dump "$@" </dev/null
    else docker compose exec -T postgres pg_dump -U shift -Fc "$@" shift </dev/null; fi ;;
  load) client load ;;
  # Each hub notes every five seconds that it is there. The one that just stopped here did so too.
  alone)
    [ -z "${SHIFT_ALONE:-}" ] || exit 0
    beat() { client sql "select at from worker_pass where id = 'hub' and at > now() - interval '1 minute'" </dev/null; }
    before=$(beat)
    [ -n "$before" ] || exit 0
    sleep 9
    after=$(beat)
    # Empty when the last beat has become too old by now: nobody beats any more either.
    [ -z "$after" ] || [ "$after" = "$before" ] ||
      fail "Another hub uses this database. Stop it first, in its folder: docker compose down" ;;
  sql)
    if own .; then client sql "$1" </dev/null
    else docker compose exec -T postgres psql -qtAU shift -v ON_ERROR_STOP=1 shift -c "$1" </dev/null; fi ;;
  *) sed -n '3,9s/^#  *//p' "$0" >&2; exit 64 ;;
esac
