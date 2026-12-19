#!/usr/bin/env bash
# =============================================================================
# Game server ↔ database integration test (WP-SRV-META). Local only: a throwaway
# postgres:15.8 + PostgREST, never the live database.
#
#   bash test/meta/integration/run.sh          (from mysteria-server; Git Bash / Linux / macOS)
#
#   1. Starts its own network and two containers (names srvmeta-it-<pid>-*), never
#      touches any other container, and removes them at the end (also on failure).
#   2. Builds a production-like database exactly as db/tests/run_tests.sh does:
#      Supabase stub, the 2025-04 dump, 20250429_add_new_cards.sql, the phase-0
#      hotfix, the legacy fixture, plus three players ItAlice, ItBob, ItCarol.
#   3. Runs integration.test.js against it three times:
#        legacy  — before any 2.0 migration (the server's LEGACY path)
#        v2      — after a10..a60 + a70, each applied twice (editor style)
#        release — after b10, b20, b30 each applied twice
#      including a database outage (the database container is stopped and started;
#      PostgREST is restarted once postgres accepts connections again).
#   4. Checks b30 on its own: refuses to run on a hand-edited card (nothing
#      changes), runs twice, verification grid, ROLLBACK block restores 1.x values.
#
# Needs: docker with postgres:15.8-alpine and postgrest/postgrest:v12.2.12, node 24,
#        npm ci done. The phase-0 file is looked up in ../remake-design/sql (main
#        checkout) or ../../remake-design/sql (worktree); override with PHASE0_SQL.
# Options: IT_EXCLUDED_RULES=enforce  — the excluded-games tests must pass
#          (until the corrected a60 lands they are reported as "todo").
# =============================================================================
set -euo pipefail
export MSYS_NO_PATHCONV=1

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER="$(cd "$HERE/../../.." && pwd)"
ID="srvmeta-it-$$"
NET="$ID-net"
PG="$ID-pg"
REST="$ID-rest"
PG_IMAGE=postgres:15.8-alpine
REST_IMAGE=postgrest/postgrest:v12.2.12
REST_INNER_PORT=3252
DB_PASSWORD="it-local-only"
JWT_SECRET="it-local-only-$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"

PHASE0="${PHASE0_SQL:-}"
if [ -z "$PHASE0" ]; then
  for candidate in "$SERVER/../remake-design/sql/01_hotfix_security_phase0.sql" \
                   "$SERVER/../../remake-design/sql/01_hotfix_security_phase0.sql"; do
    if [ -f "$candidate" ]; then PHASE0="$candidate"; break; fi
  done
fi
[ -n "$PHASE0" ] && [ -f "$PHASE0" ] || { echo "phase-0 file not found (set PHASE0_SQL)"; exit 2; }
PHASE0_DIR="$(cd "$(dirname "$PHASE0")" && pwd)"
PHASE0_NAME="$(basename "$PHASE0")"

cleanup() {
  docker rm -f "$REST" "$PG" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
cleanup
if [ "${KEEP:-0}" != "1" ]; then trap cleanup EXIT; fi

mount_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }

echo "== network $NET, containers $PG, $REST"
docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" --network-alias db \
  -e POSTGRES_USER=supabase_admin -e POSTGRES_PASSWORD="$DB_PASSWORD" -e POSTGRES_DB=postgres \
  -v "$(mount_path "$SERVER"):/work/server:ro" -v "$(mount_path "$PHASE0_DIR"):/work/phase0:ro" \
  "$PG_IMAGE" >/dev/null
for _ in $(seq 1 60); do
  if docker exec "$PG" pg_isready -U supabase_admin -d postgres >/dev/null 2>&1 \
     && docker exec "$PG" psql -U supabase_admin -d postgres -Atc 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done

W=/work/server
su_file() {
  docker exec "$PG" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q -X -o /dev/null -f "$1" 2>&1 \
    | grep -E "ERROR|FAIL" || true
  return "${PIPESTATUS[0]}"
}
su_sql() { docker exec "$PG" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q -X -At -c "$1"; }
editor_apply() {  # like the Supabase SQL editor: whole file as ONE query string, as role postgres
  docker exec "$PG" sh -c "psql -U postgres -d postgres -v ON_ERROR_STOP=1 -X -P pager=off -c \"\$(cat '$1')\"" 2>&1
}
apply_twice() {
  for pass in 1 2; do
    for f in "$@"; do
      out="$(editor_apply "$W/db/migrations/$f")" || { echo "$out"; echo "FAILED: $f (pass $pass)"; exit 1; }
      if echo "$out" | grep -qE '\| f +\|'; then echo "$out"; echo "VERIFICATION FAILED in $f (pass $pass)"; exit 1; fi
      echo "  $f pass $pass: verification rows ok $(echo "$out" | grep -cE '\| t +\|' || true)"
    done
  done
}

echo "== building the production-like database"
su_file "$W/db/tests/00_supabase_stub.sql"
su_file "$W/db/mysteria_backup.sql"
su_file "$W/db/migrations/20250429_add_new_cards.sql"
editor_apply "/work/phase0/$PHASE0_NAME" >/dev/null
su_file "$W/db/tests/10_legacy_fixture.sql"
su_sql "select test.legacy_player('ItAlice', 'ItAlice', '40 days'), test.legacy_player('ItBob', 'ItBob', '39 days'),
               test.legacy_player('ItCarol', 'ItCarol', '38 days')" >/dev/null
su_sql "ALTER ROLE authenticator PASSWORD '$DB_PASSWORD'"
echo "  cards: $(su_sql 'select count(*) from public.cards')"

# A fixed host port (chosen free here, never 3000), so the outage test can restart
# PostgREST on the same address instead of waiting for its reconnect back-off.
REST_PORT="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>process.stdout.write(String(p)))})")"
[ "$REST_PORT" != "3000" ] || { echo "refusing port 3000"; exit 2; }
docker run -d --name "$REST" --network "$NET" -p "127.0.0.1:$REST_PORT:$REST_INNER_PORT" \
  -e PGRST_DB_URI="postgres://authenticator:$DB_PASSWORD@db:5432/postgres" \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET="$JWT_SECRET" \
  -e PGRST_SERVER_PORT="$REST_INNER_PORT" -e PGRST_DB_POOL=5 \
  "$REST_IMAGE" >/dev/null
REST_URL="http://127.0.0.1:$REST_PORT"
echo "== PostgREST at $REST_URL"

reload_rest() { su_sql "NOTIFY pgrst, 'reload schema'" >/dev/null; sleep 2; }

run_phase() {
  echo; echo "== node integration tests: $1"
  (cd "$SERVER" && IT_PHASE="$1" IT_REST_URL="$REST_URL" IT_JWT_SECRET="$JWT_SECRET" IT_PG_CONTAINER="$PG" IT_REST_CONTAINER="$REST" \
     IT_EXCLUDED_RULES="${IT_EXCLUDED_RULES:-}" node --test --test-concurrency=1 test/meta/integration/integration.test.js)
}

run_phase legacy

echo; echo "== a-migrations (a10..a60, a70), twice"
apply_twice 20261219_a10_before-2.0_foundation.sql 20261219_a20_before-2.0_starter-deck.sql \
  20261219_a30_before-2.0_card-backs.sql 20261219_a40_before-2.0_accounts-and-legal.sql \
  20261219_a50_before-2.0_player-rpcs.sql 20261219_a60_before-2.0_match-results.sql \
  20261219_a70_before-2.0_leaderboard.sql
reload_rest
run_phase v2

B30="$W/db/migrations/20261219_b30_at-2.0-release_targeting-rebalance.sql"
echo; echo "== b30 refuses a hand-edited card and changes nothing"
su_sql "UPDATE public.cards SET health = 9 WHERE name = 'Fire Elemental'"
if out="$(editor_apply "$B30")"; then echo "$out"; echo "b30 ran on a tampered card"; exit 1; fi
echo "$out" | grep -q 'health of "Fire Elemental"' || { echo "$out"; echo "unexpected b30 error"; exit 1; }
[ "$(su_sql "select effect from public.cards where name = 'Fireball'")" = "Deal 6 damage to enemy hero" ] \
  || { echo "b30 changed something although it failed"; exit 1; }
su_sql "UPDATE public.cards SET health = 6 WHERE name = 'Fire Elemental'"
echo "  ok: stopped before any change"

echo; echo "== b-migrations (b10, b20, b30), twice"
apply_twice 20261219_b10_at-2.0-release_usernames.sql 20261219_b20_at-2.0-release_lockdown.sql \
  20261219_b30_at-2.0-release_targeting-rebalance.sql
echo "  Hellfire id: $(su_sql "select id from public.cards where name = 'Hellfire'")"
echo "  leaderboard verification after b20:"
out="$(editor_apply "$W/db/migrations/20261219_a70_before-2.0_leaderboard.sql")"
if echo "$out" | grep -qE '\| f +\|'; then echo "$out"; echo "a70 VERIFICATION FAILED after b20"; exit 1; fi
echo "  ok"
reload_rest
run_phase release

echo; echo "== b30 ROLLBACK block restores the 1.x values"
sed -n '/^-- ROLLBACK/,$p' "$SERVER/db/migrations/20261219_b30_at-2.0-release_targeting-rebalance.sql" \
  | grep -E '^-- (BEGIN|UPDATE|COMMIT)' | sed -E 's/^-- //' \
  | docker exec -i "$PG" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -X
check="$(su_sql "select (select health from public.cards where name = 'Fire Elemental') = 6
                    and (select mana_cost from public.cards where name = 'Mind Control') = 6
                    and (select effect from public.cards where name = 'Water Elemental') = 'Freeze ramdom enemy minion when played'
                    and (select ability_description from public.heroes where id = 4) = 'Give a random friendly minion Taunt'")"
[ "$check" = "t" ] || { echo "rollback did not restore the old values"; exit 1; }
out="$(editor_apply "$B30")" || { echo "$out"; echo "b30 could not be re-applied after the rollback"; exit 1; }
echo "  ok: rolled back and re-applied"

echo; echo "== ALL INTEGRATION CHECKS PASSED"
