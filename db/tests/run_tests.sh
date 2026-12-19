#!/usr/bin/env bash
# =============================================================================
# Mysteria 2.0 backend migrations — local proof on a throwaway postgres:15.8.
#
#   bash db/tests/run_tests.sh            (from mysteria-server, Git Bash / Linux / macOS)
#
# What it does
#   1. Starts its own container (name below), never touches any other container,
#      and removes it at the end (also on failure).
#   2. Builds a Supabase-like database: 00_supabase_stub.sql, the 2025-04 dump,
#      db/migrations/20250429_add_new_cards.sql (= production on 2026-12-19) and the
#      phase-0 hotfix (remake-design/sql/01_hotfix_security_phase0.sql).
#   3. Creates legacy players (10_legacy_fixture.sql) and runs the 1.x client /
#      server flows (20_old_client_flows.sql) as a baseline.
#   4. Applies the "a" migrations TWICE, the way the Supabase SQL editor does
#      (each file as one query string, as the non-superuser "postgres" role).
#   5. Runs the 1.x flows again (must still pass), the 2.0 backend tests
#      (30_new_backend.sql) and the concurrency tests (parallel sessions).
#   6. Applies the "b" release migrations TWICE and runs 50_after_release.sql
#      (lock-down: direct writes refused, RPCs still work, 1.x server still works).
#   7. Prints every check and a summary; exit code 1 if any check failed.
#
# Needs: docker with the image postgres:15.8-alpine.
# =============================================================================
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash: do not rewrite /work/... paths

C=mysteria-backend-design-pg15
IMAGE=postgres:15.8-alpine
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$(cd "$HERE/../.." && pwd)"
ROOT="$(cd "$SERVER/.." && pwd)"
PHASE0_REL="remake-design/sql/01_hotfix_security_phase0.sql"
[ -f "$ROOT/$PHASE0_REL" ] || { echo "missing $ROOT/$PHASE0_REL"; exit 2; }

MIGRATIONS_A=(
  20261219_a10_before-2.0_foundation.sql
  20261219_a20_before-2.0_starter-deck.sql
  20261219_a30_before-2.0_card-backs.sql
  20261219_a40_before-2.0_accounts-and-legal.sql
  20261219_a50_before-2.0_player-rpcs.sql
  20261219_a60_before-2.0_match-results.sql
)
MIGRATIONS_B=(
  20261219_b10_at-2.0-release_usernames.sql
  20261219_b20_at-2.0-release_lockdown.sql
)

cleanup() { docker rm -f "$C" >/dev/null 2>&1 || true; }
cleanup
if [ "${KEEP:-0}" != "1" ]; then trap cleanup EXIT; fi   # KEEP=1 leaves the container for debugging

# Windows docker needs a Windows-style mount source when run from Git Bash
MOUNT_SRC="$ROOT"
if command -v cygpath >/dev/null 2>&1; then MOUNT_SRC="$(cygpath -m "$ROOT")"; fi

echo "== starting $C ($IMAGE)"
docker run -d --name "$C" -e POSTGRES_USER=supabase_admin -e POSTGRES_PASSWORD=local-test-only \
  -e POSTGRES_DB=postgres -v "$MOUNT_SRC:/work:ro" "$IMAGE" >/dev/null
for _ in $(seq 1 60); do
  if docker exec "$C" pg_isready -U supabase_admin -d postgres >/dev/null 2>&1 \
     && docker exec "$C" psql -U supabase_admin -d postgres -Atc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$C" psql -U supabase_admin -d postgres -Atc 'select version()'

W=/work/mysteria-server
su_file() {  # run a file as superuser, statement by statement; only notices/errors are shown
  docker exec "$C" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q -X -o /dev/null "${@:2}" -f "$1" 2>&1 \
    | sed -E 's/^psql:[^ ]+ (NOTICE|WARNING|ERROR): +/  \1 /'
  return "${PIPESTATUS[0]}"
}
su_sql() {
  docker exec "$C" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q -X -At -c "$1"
}
editor_apply() {  # like the Supabase SQL editor: whole file as ONE query string, as role postgres
  docker exec "$C" sh -c "psql -U postgres -d postgres -v ON_ERROR_STOP=1 -X -P pager=off -c \"\$(cat '$1')\"" 2>&1
}
stage() { su_sql "select test.stage('$1')" >/dev/null; echo; echo "== $1"; }

echo "== building the production-like database"
su_file "$W/db/tests/00_supabase_stub.sql"
su_file "$W/db/mysteria_backup.sql"
su_file "$W/db/migrations/20250429_add_new_cards.sql"
echo "-- phase-0 hotfix (as postgres, editor style):"
editor_apply "/work/$PHASE0_REL" | tail -n 12
su_sql "select 'cards: ' || count(*) from public.cards"

stage "1 legacy fixture + 1.x flows BEFORE the 2.0 migrations"
su_file "$W/db/tests/10_legacy_fixture.sql"
su_file "$W/db/tests/20_old_client_flows.sql" -v run=before

for pass in 1 2; do
  echo; echo "== applying the a-migrations, pass $pass"
  for f in "${MIGRATIONS_A[@]}"; do
    echo "--- $f"
    out="$(editor_apply "$W/db/migrations/$f")" || { echo "$out"; exit 1; }
    echo "$out" | grep -E "NOTICE|WARNING|ERROR" | grep -v "does not exist, skipping" || true
    echo "    verification rows ok: $(echo "$out" | grep -cE '\| t +\|' || true)"
    if echo "$out" | grep -qE '\| f +\|'; then echo "$out"; echo "VERIFICATION FAILED in $f"; exit 1; fi
  done
done

stage "2 1.x flows AFTER the a-migrations (old client must keep working)"
su_file "$W/db/tests/20_old_client_flows.sql" -v run=after_a

stage "3 2.0 backend"
su_file "$W/db/tests/30_new_backend.sql"

stage "4 concurrency"
bash "$HERE/40_concurrency.sh" "$C"

for pass in 1 2; do
  echo; echo "== applying the b-migrations (2.0 release), pass $pass"
  for f in "${MIGRATIONS_B[@]}"; do
    echo "--- $f"
    out="$(editor_apply "$W/db/migrations/$f")" || { echo "$out"; exit 1; }
    echo "$out" | grep -E "NOTICE|WARNING|ERROR" | grep -v "does not exist, skipping" || true
    echo "    verification rows ok: $(echo "$out" | grep -cE '\| t +\|' || true)"
    if echo "$out" | grep -qE '\| f +\|'; then echo "$out"; echo "VERIFICATION FAILED in $f"; exit 1; fi
  done
done

stage "5 after the 2.0 release migrations"
su_file "$W/db/tests/50_after_release.sql"

echo; echo "== summary"
docker exec "$C" psql -U supabase_admin -d postgres -X -P pager=off -c \
  "select stage, count(*) filter (where ok) as passed, count(*) filter (where not ok) as failed
     from test.results group by stage order by stage"
failed="$(su_sql "select count(*) from test.results where not ok")"
if [ "$failed" != "0" ]; then
  docker exec "$C" psql -U supabase_admin -d postgres -X -P pager=off -c \
    "select stage, name, detail from test.results where not ok order by id"
  echo "RESULT: $failed check(s) FAILED"; exit 1
fi
echo "RESULT: all $(su_sql "select count(*) from test.results") checks passed"
