#!/usr/bin/env bash
# =============================================================================
# Local test only: concurrent sessions against the container given as $1.
# Each case starts N separate psql sessions at the same moment (each holds its
# transaction open for a moment, so they really overlap) and then checks the
# database state.
#
#   bash 40_concurrency.sh <container> [client role] [name suffix]
#
# The client role is the role the player calls run as. Before b20 the store,
# claim and card-back functions are closed for players, so run_tests.sh first
# runs this file with role "postgres" (the functions' owner, with the player's
# login = exactly what the function does once opened) and again after b20 with
# role "authenticated" (a real player) and another name suffix.
# =============================================================================
set -euo pipefail
export MSYS_NO_PATHCONV=1
C="$1"
CLIENT="${2:-authenticated}"
S="${3:-}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

sql() { docker exec "$C" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -X -At -q -c "$1"; }
check() { docker exec "$C" psql -U supabase_admin -d postgres -X -At -q -o /dev/null -c "select test.check(\$q\$$1 [$CLIENT]\$q\$, ($2), \$q\$$3\$q\$)" 2>&1 \
          | sed -E 's/^psql:[^ ]+ NOTICE: +/  NOTICE /'; }

# start N sessions in the background: login as $2, role $3, then statement $4
# inside BEGIN ... pg_sleep ... COMMIT ({i} = session number). Call "wait" after.
start() {
  local n="$1" who="$2" role="$3" stmt="$4" tag="$5"
  for i in $(seq 1 "$n"); do
    docker exec "$C" psql -U supabase_admin -d postgres -X -At -q \
      -c "select test.login('$who')" -c "set role $role" \
      -c "begin" -c "$(echo "$stmt" | sed "s/{i}/$i/g")" -c "select pg_sleep(0.3)" -c "commit" \
      >"$TMP/$tag.$i.out" 2>&1 &
  done
}
parallel() { start "$@"; wait; }
# (grep exits 1 when nothing matches; that is a valid count of 0 here)
ok_count()  { { grep -L "ERROR" "$TMP/$1".*.out 2>/dev/null || true; } | wc -l | tr -d ' '; }
err_count() { { grep -l -E "ERROR: +$2" "$TMP/$1".*.out 2>/dev/null || true; } | wc -l | tr -d ' '; }

# --- 1. ten simultaneous pack purchases with gold for exactly three ------------
P="Racer$S"
sql "select test.signup20('$P')" >/dev/null
sql "select public._gold_change(test.u('$P'), -200, 'admin', 'test: leave 300')" >/dev/null
sql "select test.put('racer_cards0', to_jsonb((select sum(quantity) from public.player_cards where player_id = test.u('$P'))))" >/dev/null
parallel 10 "$P" "$CLIENT" "select public.buy_pack(1) ->> 'goldBalance'" buy
oks=$(ok_count buy); poor=$(err_count buy not_enough_gold)
check "concurrent buy_pack x10 with gold for 3: exactly 3 succeed, 7 get not_enough_gold" \
      "$oks = 3 and $poor = 7" "succeeded=$oks not_enough_gold=$poor"
check "concurrent buy_pack: balance 0, never negative, ledger = balance, 9 cards added" \
      "test.gold('$P') = 0
       and (select sum(delta) from public.gold_transactions where player_id = test.u('$P')) = 0
       and (select sum(quantity) from public.player_cards where player_id = test.u('$P')) = (test.get('racer_cards0'))::int + 9" \
      "gold=$(sql "select test.gold('$P')")"

# --- 2. five simultaneous claims of one completed challenge --------------------
P="Claimer$S"
sql "select test.signup20('$P')" >/dev/null
sql "select test.login('$P'), public.accept_challenge(2)" >/dev/null
sql "select test.match('claimer$S-' || g, 'ai', '$P', null, 'player1', 'heroDefeated', 10, 'easy') from generate_series(1,5) g" >/dev/null
parallel 5 "$P" "$CLIENT" "select public.claim_challenge(2) ->> 'gold'" claim
oks=$(ok_count claim); nc=$(err_count claim not_claimable)
check "concurrent claim_challenge x5: paid exactly once" \
      "$oks = 1 and $nc = 4
       and (select count(*) from public.gold_transactions where player_id = test.u('$P') and reason = 'challenge_reward') = 1
       and (select daily_challenge_claims from public.player_progress where player_id = test.u('$P')) = 1" \
      "succeeded=$oks not_claimable=$nc"

# --- 3. the game server reports the same result five times at once -------------
A="DupA$S"; B="DupB$S"
sql "select test.signup20('$A'), test.signup20('$B')" >/dev/null
parallel 5 "$A" service_role "select test.match('dup-game$S', 'pvp', '$A', '$B', 'player1', 'heroDefeated', 10) ->> 'duplicate'" dup
oks=$(ok_count dup); firsts=$({ grep -l -x "false" "$TMP"/dup.*.out || true; } | wc -l | tr -d ' ')
check "concurrent record_match_result x5 (same game id): one recording, four duplicates, paid once" \
      "$oks = 5 and $firsts = 1
       and test.gold('$A') = 550
       and (select wins from public.profiles where id = test.u('$A')) = 1
       and (select count(*) from public.game_history where game_id = 'dup-game$S') = 1" \
      "calls ok=$oks first=$firsts gold=$(sql "select test.gold('$A')")"

# --- 4. six different games of the same two players finish at the same moment --
# With the dup-game above the pair may count 5 games a day: 4 of these count (each
# a loss for A), the other 2 count for nobody (same_opponent_cap).
parallel 6 "$A" service_role "select test.match('pair$S-{i}', 'pvp', '$A', '$B', 'player2', 'heroDefeated', 10)" pair
check "concurrent results of one pair: stats and rank consistent, cap never exceeded" \
      "(select wins = 1 and losses = 4 and total_games = 5 from public.profiles where id = test.u('$A'))
       and (select rank from public.profiles where id = test.u('$A')) = 1000 + 25 - 4 * 25
       and (select count(*) from public.match_results where game_id like 'pair$S-%' and player2_counted and player2_rewarded) = 4
       and (select count(*) from public.match_results where game_id like 'pair$S-%'
              and reward_block_reason = 'same_opponent_cap' and not player1_counted and not player2_counted) = 2" \
      "counted=$(sql "select count(*) from public.match_results where game_id like 'pair$S-%' and player2_counted") rank=$(sql "select rank from public.profiles where id = test.u('$A')")"

# --- 5. five simultaneous purchases of the same card back ------------------------
P="BackBuyer$S"
sql "select test.signup20('$P')" >/dev/null
sql "select public.admin_adjust_gold(test.u('$P'), 700, 'test: 1200 total')" >/dev/null
parallel 5 "$P" "$CLIENT" "select public.buy_card_back(3) ->> 'goldBalance'" back
oks=$(ok_count back); owned=$(err_count back already_owned)
check "concurrent buy_card_back x5 (600 gold, balance 1200): bought once, charged once" \
      "$oks = 1 and $owned = 4 and test.gold('$P') = 600
       and (select count(*) from public.player_card_backs where player_id = test.u('$P')) = 1" \
      "succeeded=$oks already_owned=$owned gold=$(sql "select test.gold('$P')")"

# --- 6. (review) a 600-gold back and six 100-gold packs at once, 600 gold --------
P="Spender$S"
sql "select test.signup20('$P')" >/dev/null
sql "select public.admin_adjust_gold(test.u('$P'), 100, 'test: 600 total')" >/dev/null
start 1 "$P" "$CLIENT" "select public.buy_card_back(3) ->> 'goldBalance'" spendback
start 6 "$P" "$CLIENT" "select public.buy_pack(1) ->> 'goldBalance'" spendpack
wait
check "back + packs racing for the same 600 gold: never more spent than owned, ledger = balance" \
      "test.gold('$P') >= 0
       and test.gold('$P') = 600 - 600 * (select count(*) from public.player_card_backs where player_id = test.u('$P') and card_back_id = 3)
                             - 100 * (select count(*) from public.gold_transactions where player_id = test.u('$P') and reason = 'pack_purchase')
       and (select sum(delta) from public.gold_transactions where player_id = test.u('$P')) = test.gold('$P')" \
      "gold=$(sql "select test.gold('$P')")"

# --- 7. (review) claims racing match results of the same player -----------------
P="Mixer$S"
sql "select test.signup20('$P')" >/dev/null
sql "select test.login('$P'), public.accept_challenge(2), public.accept_challenge(4)" >/dev/null
sql "select test.match('mixer$S-pre-' || g, 'ai', '$P', null, 'player1', 'heroDefeated', 10, 'easy') from generate_series(1,5) g" >/dev/null
start 3 "$P" "$CLIENT" "select public.claim_challenge(2) ->> 'gold'" mixclaim
start 3 "$P" service_role "select test.match('mixer$S-{i}', 'ai', '$P', null, 'player1', 'heroDefeated', 10, 'hard') #>> '{player1,gold}'" mixmatch
wait
check "claim_challenge racing record_match_result: challenge paid once, all 3 games paid, ledger = balance" \
      "(select count(*) from public.gold_transactions where player_id = test.u('$P') and reason = 'challenge_reward') = 1
       and test.gold('$P') = 500 + 5 * 15 + 100 + 3 * 40
       and (select sum(delta) from public.gold_transactions where player_id = test.u('$P')) = test.gold('$P')" \
      "gold=$(sql "select test.gold('$P')")"

# --- 8. (review) 25 simultaneous new decks for a player with one deck -----------
P="Builder$S"
sql "select test.signup20('$P')" >/dev/null
DECK="$(sql "select jsonb_agg(jsonb_build_object('cardId', s.card_id, 'quantity', s.quantity)) from public.starter_deck_cards() s")"
parallel 25 "$P" "$CLIENT" "select public.save_deck(null, 'd{i}', '$DECK'::jsonb) ->> 'isActive'" decks
oks=$(ok_count decks); lim=$(err_count decks deck_limit)
check "concurrent save_deck x25: never more than 20 decks, exactly one active" \
      "$oks = 19 and $lim = 6
       and (select count(*) = 20 and count(*) filter (where is_active) = 1 from public.decks where user_id = test.u('$P'))" \
      "succeeded=$oks deck_limit=$lim"
