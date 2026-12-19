#!/usr/bin/env bash
# =============================================================================
# Local test only: concurrent sessions against the container given as $1.
# Each case starts N separate psql sessions at the same moment (each holds its
# transaction open for a moment, so they really overlap) and then checks the
# database state.
# =============================================================================
set -euo pipefail
export MSYS_NO_PATHCONV=1
C="$1"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

sql() { docker exec "$C" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -X -At -q -c "$1"; }
check() { docker exec "$C" psql -U supabase_admin -d postgres -X -At -q -o /dev/null -c "select test.check(\$q\$$1\$q\$, ($2), \$q\$$3\$q\$)" 2>&1 \
          | sed -E 's/^psql:[^ ]+ NOTICE: +/  NOTICE /'; }

# run N sessions of: login as $2, role $3, then statement $4 inside BEGIN ... pg_sleep ... COMMIT
parallel() {
  local n="$1" who="$2" role="$3" stmt="$4" tag="$5"
  for i in $(seq 1 "$n"); do
    docker exec "$C" psql -U supabase_admin -d postgres -X -At -q \
      -c "select test.login('$who')" -c "set role $role" \
      -c "begin" -c "$(echo "$stmt" | sed "s/{i}/$i/g")" -c "select pg_sleep(0.3)" -c "commit" \
      >"$TMP/$tag.$i.out" 2>&1 &
  done
  wait
}
# (grep exits 1 when nothing matches; that is a valid count of 0 here)
ok_count()  { { grep -L "ERROR" "$TMP/$1".*.out 2>/dev/null || true; } | wc -l | tr -d ' '; }
err_count() { { grep -l -E "ERROR: +$2" "$TMP/$1".*.out 2>/dev/null || true; } | wc -l | tr -d ' '; }

# --- 1. ten simultaneous pack purchases with gold for exactly three ------------
sql "select test.signup20('Racer')" >/dev/null
sql "select public._gold_change(test.u('Racer'), -200, 'admin', 'test: leave 300')" >/dev/null
sql "select test.put('racer_cards0', to_jsonb((select sum(quantity) from public.player_cards where player_id = test.u('Racer'))))" >/dev/null
parallel 10 Racer authenticated "select public.buy_pack(1) ->> 'goldBalance'" buy
oks=$(ok_count buy); poor=$(err_count buy not_enough_gold)
check "concurrent buy_pack x10 with gold for 3: exactly 3 succeed, 7 get not_enough_gold" \
      "$oks = 3 and $poor = 7" "succeeded=$oks not_enough_gold=$poor"
check "concurrent buy_pack: balance 0, never negative, ledger = balance, 9 cards added" \
      "test.gold('Racer') = 0
       and (select sum(delta) from public.gold_transactions where player_id = test.u('Racer')) = 0
       and (select sum(quantity) from public.player_cards where player_id = test.u('Racer')) = (test.get('racer_cards0'))::int + 9" \
      "gold=$(sql "select test.gold('Racer')")"

# --- 2. five simultaneous claims of one completed challenge --------------------
sql "select test.signup20('Claimer')" >/dev/null
sql "select test.login('Claimer'), public.accept_challenge(2)" >/dev/null
sql "select test.match('claimer-' || g, 'ai', 'Claimer', null, 'player1', 'heroDefeated', 10, 'easy') from generate_series(1,5) g" >/dev/null
parallel 5 Claimer authenticated "select public.claim_challenge(2) ->> 'gold'" claim
oks=$(ok_count claim); nc=$(err_count claim not_claimable)
check "concurrent claim_challenge x5: paid exactly once" \
      "$oks = 1 and $nc = 4
       and (select count(*) from public.gold_transactions where player_id = test.u('Claimer') and reason = 'challenge_reward') = 1
       and (select daily_challenge_claims from public.player_progress where player_id = test.u('Claimer')) = 1" \
      "succeeded=$oks not_claimable=$nc"

# --- 3. the game server reports the same result five times at once -------------
sql "select test.signup20('DupA'), test.signup20('DupB')" >/dev/null
parallel 5 DupA service_role "select test.match('dup-game', 'pvp', 'DupA', 'DupB', 'player1', 'heroDefeated', 10) ->> 'duplicate'" dup
oks=$(ok_count dup); firsts=$({ grep -l -x "false" "$TMP"/dup.*.out || true; } | wc -l | tr -d ' ')
check "concurrent record_match_result x5 (same game id): one recording, four duplicates, paid once" \
      "$oks = 5 and $firsts = 1
       and test.gold('DupA') = 550
       and (select wins from public.profiles where id = test.u('DupA')) = 1
       and (select count(*) from public.game_history where game_id = 'dup-game') = 1" \
      "calls ok=$oks first=$firsts gold=$(sql "select test.gold('DupA')")"

# --- 4. two different games of the same two players finish at the same moment --
parallel 6 DupA service_role "select test.match('pair-{i}', 'pvp', 'DupA', 'DupB', 'player2', 'heroDefeated', 10)" pair
check "concurrent results of one pair: stats and rank consistent, cap never exceeded" \
      "(select wins + losses from public.profiles where id = test.u('DupA')) = 7
       and (select rank from public.profiles where id = test.u('DupA')) = 1000 + 25 - 6 * 25
       and (select count(*) from public.match_results where game_id like 'pair-%' and player2_rewarded) = 4" \
      "rewarded=$(sql "select count(*) from public.match_results where game_id like 'pair-%' and player2_rewarded")"

# --- 5. five simultaneous purchases of the same card back ------------------------
sql "select test.signup20('BackBuyer')" >/dev/null
sql "select public.admin_adjust_gold(test.u('BackBuyer'), 700, 'test: 1200 total')" >/dev/null
parallel 5 BackBuyer authenticated "select public.buy_card_back(3) ->> 'goldBalance'" back
oks=$(ok_count back); owned=$(err_count back already_owned)
check "concurrent buy_card_back x5 (600 gold, balance 1200): bought once, charged once" \
      "$oks = 1 and $owned = 4 and test.gold('BackBuyer') = 600
       and (select count(*) from public.player_card_backs where player_id = test.u('BackBuyer')) = 1" \
      "succeeded=$oks already_owned=$owned gold=$(sql "select test.gold('BackBuyer')")"
