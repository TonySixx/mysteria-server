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
#   4. Applies the "a" migrations a10..a70 TWICE, the way the Supabase SQL editor
#      does (each file as one query string, as the non-superuser "postgres" role).
#   5. Runs the 1.x flows again (must still pass), the 2.0 backend tests
#      (30_new_backend.sql), the review's pre-release attack (35_...) and the
#      concurrency tests (parallel sessions; player calls as the functions' owner,
#      because the store / claims / card backs open only at b20).
#   6. Applies the "b" release migrations b10, b20, b30 TWICE and runs
#      50_after_release.sql, the review's attacks after the release (55_...) and
#      the concurrency tests again as real players (role authenticated).
#   7. Proves that b20 changes nothing when it stops (lock timeout; a failed check
#      before COMMIT), that it closes column grants and keeps [client:...] functions.
#   8. Prints every check and a summary; exit code 1 if any check failed.
#
# Needs: docker with the image postgres:15.8-alpine.
# =============================================================================
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash: do not rewrite /work/... paths

C=mysteria-backend-design-pg15
IMAGE=postgres:15.8-alpine
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$(cd "$HERE/../.." && pwd)"
PHASE0="${PHASE0_SQL:-}"
if [ -z "$PHASE0" ]; then   # main checkout: ../remake-design; worktree wt/<name>: ../../remake-design
  for candidate in "$SERVER/../remake-design/sql/01_hotfix_security_phase0.sql" \
                   "$SERVER/../../remake-design/sql/01_hotfix_security_phase0.sql"; do
    if [ -f "$candidate" ]; then PHASE0="$candidate"; break; fi
  done
fi
[ -n "$PHASE0" ] && [ -f "$PHASE0" ] || { echo "phase-0 file not found (set PHASE0_SQL)"; exit 2; }
PHASE0_DIR="$(cd "$(dirname "$PHASE0")" && pwd)"
PHASE0_NAME="$(basename "$PHASE0")"

# The run order the owner follows (db/readme.md).
MIGRATIONS_A=(
  20261219_a10_before-2.0_foundation.sql
  20261219_a20_before-2.0_starter-deck.sql
  20261219_a30_before-2.0_card-backs.sql
  20261219_a40_before-2.0_accounts-and-legal.sql
  20261219_a50_before-2.0_player-rpcs.sql
  20261219_a60_before-2.0_match-results.sql
  20261219_a70_before-2.0_leaderboard.sql
)
MIGRATIONS_B=(
  20261219_b10_at-2.0-release_usernames.sql
  20261219_b20_at-2.0-release_lockdown.sql
  20261219_b30_at-2.0-release_targeting-rebalance.sql
)

cleanup() { docker rm -fv "$C" >/dev/null 2>&1 || true; }
cleanup
if [ "${KEEP:-0}" != "1" ]; then trap cleanup EXIT; fi   # KEEP=1 leaves the container for debugging

mount_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }

echo "== starting $C ($IMAGE)"
docker run -d --name "$C" -e POSTGRES_USER=supabase_admin -e POSTGRES_PASSWORD=local-test-only \
  -e POSTGRES_DB=postgres -v "$(mount_path "$SERVER"):/work/server:ro" \
  -v "$(mount_path "$PHASE0_DIR"):/work/phase0:ro" "$IMAGE" >/dev/null
for _ in $(seq 1 60); do
  if docker exec "$C" pg_isready -U supabase_admin -d postgres >/dev/null 2>&1 \
     && docker exec "$C" psql -U supabase_admin -d postgres -Atc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$C" psql -U supabase_admin -d postgres -Atc 'select version()'

W=/work/server
su_file() {  # run a file as superuser, statement by statement; only notices/errors are shown
  docker exec "$C" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q -X -o /dev/null "${@:2}" -f "$1" 2>&1 \
    | sed -E 's/^psql:[^ ]+ (NOTICE|WARNING|ERROR): +/  \1 /'
  return "${PIPESTATUS[0]}"
}
su_sql() {
  docker exec "$C" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q -X -At -c "$1"
}
editor_apply() {  # like the Supabase SQL editor: whole file as ONE query string, as role postgres
  local out rc try
  for try in 1 2 3; do   # a docker transport hiccup ("unable to upgrade to tcp") is retried; SQL errors are not
    out="$(docker exec "$C" sh -c "psql -U postgres -d postgres -v ON_ERROR_STOP=1 -X -P pager=off -c \"\$(cat '$1')\"" 2>&1)" && rc=0 || rc=$?
    if [ "$rc" = 0 ] || echo "$out" | grep -q "ERROR:"; then break; fi   # SQL errors always say ERROR:
    sleep 3
  done
  echo "$out"
  return "$rc"
}
apply_all() {  # apply_all <pass label> <files...>: stop on an error or on a verification row with ok = f
  local label="$1"; shift
  echo; echo "== applying $label"
  for f in "$@"; do
    echo "--- $f"
    out="$(editor_apply "$W/db/migrations/$f")" || { echo "$out"; echo "FAILED: $f"; exit 1; }
    echo "$out" | grep -E "NOTICE|WARNING|ERROR" | grep -v "does not exist, skipping" || true
    echo "    verification rows ok: $(echo "$out" | grep -cE '\| t +\|' || true)"
    if echo "$out" | grep -qE '\| f +\|'; then echo "$out"; echo "VERIFICATION FAILED in $f"; exit 1; fi
  done
}
stage() { su_sql "select test.stage('$1')" >/dev/null; echo; echo "== $1"; }
check() { su_sql "select test.check(\$q\$$1\$q\$, ($2), \$q\$$3\$q\$)" 2>&1 >/dev/null | sed -E 's/^NOTICE: +/  NOTICE /'; }

echo "== building the production-like database"
su_file "$W/db/tests/00_supabase_stub.sql"
su_file "$W/db/mysteria_backup.sql"
su_file "$W/db/migrations/20250429_add_new_cards.sql"
echo "-- phase-0 hotfix (as postgres, editor style):"
editor_apply "/work/phase0/$PHASE0_NAME" | tail -n 12
su_sql "select 'cards: ' || count(*) from public.cards"

stage "1 legacy fixture + 1.x flows BEFORE the 2.0 migrations"
su_file "$W/db/tests/10_legacy_fixture.sql"
su_file "$W/db/tests/20_old_client_flows.sql" -v run=before

apply_all "the a-migrations, pass 1" "${MIGRATIONS_A[@]}"
apply_all "the a-migrations, pass 2" "${MIGRATIONS_A[@]}"

stage "2 1.x flows AFTER the a-migrations (old client must keep working)"
su_file "$W/db/tests/20_old_client_flows.sql" -v run=after_a

stage "3 2.0 backend (before the release)"
su_file "$W/db/tests/30_new_backend.sql"
su_file "$W/db/tests/35_review_attack_prerelease.sql"

stage "4 concurrency (before the release)"
bash "$HERE/40_concurrency.sh" "$C" postgres ""

apply_all "the b-migrations (2.0 release), pass 1" "${MIGRATIONS_B[@]}"
apply_all "the b-migrations (2.0 release), pass 2" "${MIGRATIONS_B[@]}"

stage "5 after the 2.0 release migrations"
su_file "$W/db/tests/50_after_release.sql"

stage "6 review attacks + concurrency as players (after the release)"
su_file "$W/db/tests/55_review_attacks_after_release.sql"
bash "$HERE/40_concurrency.sh" "$C" authenticated "_r"

stage "7 b20 stops without changing anything; column grants; [client:...] marker"
B20="$W/db/migrations/20261219_b20_at-2.0-release_lockdown.sql"
su_sql "SET ROLE postgres;
        CREATE TABLE public.zz_no_rls (x int);
        GRANT SELECT ON public.zz_no_rls TO anon;
        GRANT UPDATE (username) ON public.profiles TO authenticated;
        CREATE FUNCTION public.zz_marked_rpc() RETURNS int LANGUAGE sql AS 'SELECT 1';
        COMMENT ON FUNCTION public.zz_marked_rpc() IS '[client:authenticated] test: a 2.0 client RPC of another migration';
        CREATE FUNCTION public.zz_unmarked_rpc() RETURNS int LANGUAGE sql AS 'SELECT 1';
        GRANT EXECUTE ON FUNCTION public.zz_marked_rpc(), public.zz_unmarked_rpc() TO anon, authenticated;" >/dev/null
UNCHANGED="has_table_privilege('anon', 'public.zz_no_rls', 'SELECT')
           and has_column_privilege('authenticated', 'public.profiles', 'username', 'UPDATE')
           and has_function_privilege('anon', 'public.zz_unmarked_rpc()', 'EXECUTE')"

# (a) a session holds the tables: the server's capability probe still answers at once;
#     b20 gives up after 5 s and nothing changed
# the holder runs inside the container (docker exec -d), so host latency cannot delay it
docker exec -d -e PGAPPNAME=b20-lock-holder "$C" psql -U supabase_admin -d postgres -X -q -c "begin" \
  -c "lock table public.player_currency, public.profiles, public.match_results, public.game_rules in access exclusive mode" \
  -c "select pg_sleep(120)" -c "commit"
held=0
for _ in $(seq 1 60); do   # wait until all four locks are really held
  held="$(su_sql "select count(*) from pg_locks l join pg_stat_activity a on a.pid = l.pid
                   where a.application_name = 'b20-lock-holder' and l.locktype = 'relation'
                     and l.mode = 'AccessExclusiveLock' and l.granted
                     and l.relation in ('public.player_currency'::regclass, 'public.profiles'::regclass,
                                        'public.match_results'::regclass, 'public.game_rules'::regclass)")"
  [ "$held" = 4 ] && break
  sleep 1
done
check "lock holder for the next three checks holds its 4 locks" "'$held' = '4'" "held=$held"
if [ "$held" != 4 ]; then
  su_sql "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'b20-lock-holder'" >/dev/null
  echo "lock holder never got its lock - stage 7 cannot run"; exit 1
fi
probe="$(docker exec "$C" psql -U supabase_admin -d postgres -X -q -At -c "set lock_timeout = '1s'" -c "set role service_role" \
  -c "select public.record_match_result('', 'capability-probe', '00000000-0000-0000-0000-000000000000', null, 'draw', 'capability-probe', 0, 0, null, '[]', '[]')" 2>&1 || true)"
pr=f; if echo "$probe" | grep -q "ERROR: *invalid_argument"; then pr=t; fi
out="$(editor_apply "$B20")" && rc=0 || rc=$?
su_sql "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'b20-lock-holder'" >/dev/null
lt=f; if [ "$rc" != 0 ] && echo "$out" | grep -q "lock timeout"; then lt=t; fi
check "capability probe while profiles, wallets, match_results and game_rules are locked: invalid_argument at once (no lock wait)" "'$pr'::boolean" "$probe"
check "b20 behind a busy table: stops with a lock timeout" "'$lt'::boolean" "rc=$rc $(echo "$out" | grep ERROR | head -n 2)"
check "b20 after a lock timeout: nothing changed" "$UNCHANGED" ""

# (b) a check fails before COMMIT (a table without RLS): stops, lists it, nothing changed
out="$(editor_apply "$B20")" && rc=0 || rc=$?
na=f; if [ "$rc" != 0 ] && echo "$out" | grep -q "b20 NOT applied" && echo "$out" | grep -q "RLS on for every table -> zz_no_rls"; then na=t; fi
check "b20 with a failing check: stops with 'b20 NOT applied' and names the problem" "'$na'::boolean" "$(echo "$out" | grep ERROR | head -n 1)"
check "b20 with a failing check: nothing changed" "$UNCHANGED" ""

# (c) fixed: b20 runs, closes the column grant and the unmarked function, keeps the marked one
su_sql "ALTER TABLE public.zz_no_rls ENABLE ROW LEVEL SECURITY" >/dev/null
out="$(editor_apply "$B20")" && rc=0 || rc=$?
ok=f; if [ "$rc" = 0 ] && ! echo "$out" | grep -qE '\| f +\|'; then ok=t; fi
check "b20 after the fix: applied, every verification row ok" "'$ok'::boolean" "rc=$rc $(echo "$out" | grep -E 'ERROR|\| f +\|' | head -n 3) $(echo "$out" | tail -n 2)"
check "b20: column-level UPDATE grant removed, unlisted table closed for anon" \
      "not has_column_privilege('authenticated', 'public.profiles', 'username', 'UPDATE')
       and not has_table_privilege('anon', 'public.zz_no_rls', 'SELECT')" ""
check "b20: an unmarked function of another migration is closed for anon and players" \
      "not has_function_privilege('anon', 'public.zz_unmarked_rpc()', 'EXECUTE')
       and not has_function_privilege('authenticated', 'public.zz_unmarked_rpc()', 'EXECUTE')" ""
check "b20: a function marked [client:authenticated] stays callable by players only" \
      "has_function_privilege('authenticated', 'public.zz_marked_rpc()', 'EXECUTE')
       and not has_function_privilege('anon', 'public.zz_marked_rpc()', 'EXECUTE')" ""
su_sql "DROP TABLE public.zz_no_rls; DROP FUNCTION public.zz_marked_rpc(); DROP FUNCTION public.zz_unmarked_rpc();" >/dev/null

# (d) the commented ROLLBACK blocks of a40 and b20 run as postgres (editor style); each
#     ends in ROLLBACK here instead of COMMIT, so the database stays as it is
rollback_block() {  # rollback_block <migration file> <check query>: the block, uncommented, ending in the check + ROLLBACK
  sed -n '/^-- ROLLBACK (/,$p' "$SERVER/db/migrations/$1" | sed -n '/^-- BEGIN;/,/^-- COMMIT;/p' | sed -E 's/^-- ?//' \
    | sed "s|^COMMIT;|DO \$rb\$ BEGIN IF ($(echo "$2" | tr '\n' ' ')) THEN RAISE NOTICE 'RB_CHECK=true'; ELSE RAISE NOTICE 'RB_CHECK=false'; END IF; END \$rb\$; ROLLBACK;|"
}
rollback_block 20261219_a40_before-2.0_accounts-and-legal.sql \
  "to_regprocedure('public.ensure_my_profile()') IS NULL AND to_regclass('public.legal_acceptances') IS NULL" \
  | docker exec -i "$C" sh -c 'cat > /tmp/rb_a40.sql'
rollback_block 20261219_b20_at-2.0-release_lockdown.sql \
  "has_table_privilege('authenticated', 'public.profiles', 'UPDATE')
   AND has_sequence_privilege('authenticated', 'public.challenges_id_seq', 'USAGE')
   AND NOT has_sequence_privilege('anon', 'public.gold_transactions_id_seq', 'USAGE')
   AND NOT has_sequence_privilege('authenticated', 'public.legal_acceptances_id_seq', 'USAGE')
   AND NOT has_sequence_privilege('authenticated', 'public.username_changes_id_seq', 'USAGE')" \
  | docker exec -i "$C" sh -c 'cat > /tmp/rb_b20.sql'
for f in a40 b20; do
  out="$(editor_apply "/tmp/rb_$f.sql")" && rc=0 || rc=$?
  rb=f; if [ "$rc" = 0 ] && echo "$out" | grep -q "RB_CHECK=true"; then rb=t; fi
  case "$f" in
    a40) name="a40 ROLLBACK block runs as postgres (auth trigger kept, its function a no-op; everything else dropped)";;
    b20) name="b20 ROLLBACK block runs as postgres; reopens the 1.x writes but not the 2.0 sequences";;
  esac
  check "$name" "'$rb'::boolean" "rc=$rc $(echo "$out" | grep -E 'ERROR|RB_CHECK' | head -n 2)"
done
check "after the ROLLBACK block tests: nothing changed (they ended in ROLLBACK)" \
      "to_regprocedure('public.ensure_my_profile()') IS NOT NULL
       and not has_table_privilege('authenticated', 'public.profiles', 'UPDATE')" ""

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
