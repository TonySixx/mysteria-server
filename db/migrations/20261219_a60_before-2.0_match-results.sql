-- =============================================================================
-- Mysteria 2.0 — migration a60 — BEFORE 2.0 — match results and game-server functions
-- =============================================================================
-- WHEN TO APPLY
--   After a50, any time before 2.0. Must be applied before the 2.0 game server
--   is deployed (the server calls get_match_loadout and record_match_result).
--
-- WHAT THIS FILE DOES (plain language)
--   1. game_rules: the economy and anti-abuse numbers in one place (readable by
--      everyone, changeable only in the SQL editor):
--        match rewards   PvP win 50, draw 20 each, loss 0
--                        AI  win 15 / 25 / 40, draw 5 / 10 / 15 (easy/medium/hard)
--        rank            PvP only: win +25, loss -25 (never below 0), draw 0
--        anti-abuse      (decided once per game; details above record_match_result)
--          short game    ended by surrender or disconnect before turn 4: the player
--                        who left gets a normal LOSS (rank -25, losses +1, total
--                        games +1, win streak broken) but no gold or progress; the
--                        other player gets NOTHING (no rank, no win, no gold, no
--                        challenge or unlock progress). Leaving early can never
--                        dodge a loss, and never hands the opponent a free win.
--                        A short game that ends by a hero dying is a normal game.
--          same opponent two players who already had 5 counted games against each
--                        other in the last 24 hours: further games count for
--                        NOBODY (no rank, no wins/losses/total games, no streak
--                        change, no gold, no progress); the game is still stored
--                        in the match history, flagged.
--          AI farming    a player who already had 20 rewarded AI wins in the last
--                        24 hours gets no gold and no challenge or unlock progress
--                        from further AI games (AI games never change rank or the
--                        win/loss record anyway).
--      All numbers live in game_rules and can be changed with an UPDATE; the
--      database refuses a malformed value.
--   2. match_results: one internal row per finished match (PvP and AI), written by
--      the game server only. It makes recording idempotent (a retried or
--      duplicated result is never paid twice), stores what each player got, and
--      is what the anti-abuse rules count. No client access.
--   3. game_history (the players' visible PvP history): winner_id may now be empty,
--      which means DRAW; new columns game_id, end_reason, turns, excluded_reason
--      (NULL = counted normally; 'short_game' / 'same_opponent_cap' = see above).
--   4. record_match_result(...): the game server's single call at the end of a
--      match. In one transaction: stats, rank, gold, challenge progress, card back
--      unlock progress, history row. Concurrency-safe (both players' rows are
--      locked in a fixed order; gold changes are atomic). A problem of one player
--      (no wallet, gold or a counter at the integer limit) never loses the match:
--      the wallet is created, the amounts are capped.
--   5. get_match_loadout(user): what the game server needs before a match
--      (validated username, hero, equipped card back - only one the player owns -,
--      the active deck checked for 30 cards / copy limits / ownership, Terms
--      acceptance). If the active deck is not playable the Starter Deck list is
--      used instead.
--   6. admin_adjust_gold / grant_card_back: for the owner and support.
--   7. get_my_match_history(page, size): the signed-in player's own games (PvP and
--      AI), newest first, for the 2.0 profile screen - what they got from each
--      game and why a game did not count. Read-only; open to players now.
--   All other functions in this file are for the game server (service_role) only.
--
-- WHAT THE OLD CLIENT / 1.x SERVER NOTICE
--   Nothing. The 1.x server keeps inserting game_history rows with a winner.
--
-- IF SOMETHING FAILS
--   One transaction: an error changes nothing. If it stops with "canceling
--   statement due to lock timeout", nothing changed - run it again a minute later.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- 1. Rules
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.game_rules (
    key         text  PRIMARY KEY,
    value       jsonb NOT NULL,
    description text  NOT NULL
);
COMMENT ON TABLE public.game_rules IS
    'Mysteria 2.0 economy / anti-abuse numbers. Change with UPDATE in the SQL editor; '
    'takes effect for the next match.';

-- The numbers record_match_result reads must be whole numbers 0..1,000,000; a typo
-- in a later UPDATE is refused instead of breaking every match result. Other keys
-- (added by later migrations) are not checked here.
CREATE OR REPLACE FUNCTION public._game_rule_ok(p_key text, p_value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $fn$
    SELECT CASE WHEN p_key IN ('match_rewards', 'rank', 'anti_abuse') THEN
        jsonb_typeof(p_value) = 'object' AND NOT EXISTS (
            SELECT 1
            FROM unnest(CASE p_key
                     WHEN 'match_rewards' THEN ARRAY['pvp.win', 'pvp.draw', 'pvp.loss',
                         'ai.easy.win', 'ai.easy.draw', 'ai.easy.loss',
                         'ai.medium.win', 'ai.medium.draw', 'ai.medium.loss',
                         'ai.hard.win', 'ai.hard.draw', 'ai.hard.loss']
                     WHEN 'rank' THEN ARRAY['win', 'loss', 'draw', 'floor']
                     ELSE ARRAY['min_turns', 'same_opponent_rewarded_games', 'window_hours',
                                'ai_rewarded_wins'] END) AS x(path)
            CROSS JOIN LATERAL (SELECT p_value #> string_to_array(x.path, '.') AS v) y
            WHERE CASE WHEN jsonb_typeof(y.v) = 'number'
                       THEN (y.v)::numeric <> trunc((y.v)::numeric)
                            OR (y.v)::numeric NOT BETWEEN 0 AND 1000000
                       ELSE true END)
    ELSE true END
$fn$;
REVOKE ALL ON FUNCTION public._game_rule_ok(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._game_rule_ok(text, jsonb) TO service_role;

DO $c$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'public.game_rules'::regclass AND conname = 'game_rules_value_shape') THEN
        ALTER TABLE public.game_rules ADD CONSTRAINT game_rules_value_shape
            CHECK (public._game_rule_ok(key, value));
    END IF;
END
$c$;

-- Numbers the owner has already tuned are kept; keys that are new in this version
-- of the file are added (jsonb "||": the stored value wins for every key it has).
INSERT INTO public.game_rules AS r (key, value, description) VALUES
 ('match_rewards',
  '{"pvp": {"win": 50, "draw": 20, "loss": 0},
    "ai":  {"easy":   {"win": 15, "draw": 5,  "loss": 0},
            "medium": {"win": 25, "draw": 10, "loss": 0},
            "hard":   {"win": 40, "draw": 15, "loss": 0}}}',
  'Gold per match result (PvP; AI by difficulty). Paid only in games that count for rewards.'),
 ('rank',
  '{"win": 25, "loss": 25, "draw": 0, "floor": 0}',
  'PvP rank change (never below floor). AI games never change rank. Not changed in games '
  'excluded by anti_abuse, except that the player who left a short game loses rank.'),
 ('anti_abuse',
  '{"min_turns": 4, "same_opponent_rewarded_games": 5, "window_hours": 24, "ai_rewarded_wins": 20}',
  'Short game = surrender/disconnect before turn min_turns: the leaver gets a normal loss '
  '(rank, stats, streak) without rewards, the opponent gets nothing. After '
  'same_opponent_rewarded_games counted games between the same two players within '
  'window_hours, further games count for nobody. After ai_rewarded_wins rewarded AI wins '
  'within window_hours, AI games pay nothing (no gold, no challenge/unlock progress).')
ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value || r.value,
        description = EXCLUDED.description;

CREATE OR REPLACE FUNCTION public._rule(p_key text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
    SELECT r.value FROM public.game_rules r WHERE r.key = p_key
$fn$;

-- -----------------------------------------------------------------------------
-- 2. Match results (internal)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.match_results (
    game_id             text        PRIMARY KEY CHECK (char_length(game_id) BETWEEN 1 AND 100),
    mode                text        NOT NULL CHECK (mode IN ('pvp', 'ai')),
    player1_id          uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    player2_id          uuid        REFERENCES public.profiles(id) ON DELETE CASCADE,
    ai_difficulty       text        CHECK (ai_difficulty IN ('easy', 'medium', 'hard')),
    outcome             text        NOT NULL CHECK (outcome IN ('player1', 'player2', 'draw')),
    end_reason          text        NOT NULL CHECK (end_reason IN ('heroDefeated', 'surrender', 'disconnect')),
    turns               integer     NOT NULL CHECK (turns >= 0),
    duration_seconds    integer     NOT NULL CHECK (duration_seconds >= 0),
    player1_counted     boolean     NOT NULL DEFAULT false,   -- PvP rank/stats changed for this player
    player2_counted     boolean     NOT NULL DEFAULT false,
    player1_rewarded    boolean     NOT NULL DEFAULT false,   -- gold / challenge / unlock progress given
    player2_rewarded    boolean     NOT NULL DEFAULT false,
    reward_block_reason text        CHECK (reward_block_reason IN ('short_game', 'same_opponent_cap', 'ai_daily_cap')),
    summary             jsonb,
    created_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT match_results_mode_players CHECK (
        (mode = 'pvp' AND player2_id IS NOT NULL AND player2_id <> player1_id AND ai_difficulty IS NULL)
     OR (mode = 'ai'  AND player2_id IS NULL AND ai_difficulty IS NOT NULL)),
    CONSTRAINT match_results_draw_only_by_heroes CHECK (outcome <> 'draw' OR end_reason = 'heroDefeated')
);
COMMENT ON TABLE public.match_results IS
    'Mysteria 2.0: internal record of every finished match (PvP and AI), written only by '
    'record_match_result. Idempotency, rewards given, anti-abuse counting. No client access. '
    'Deleted when either player deletes the account.';
CREATE INDEX IF NOT EXISTS match_results_player1_idx ON public.match_results (player1_id, created_at DESC);
CREATE INDEX IF NOT EXISTS match_results_player2_idx ON public.match_results (player2_id, created_at DESC)
    WHERE player2_id IS NOT NULL;
-- the hero each player had when the result was recorded (match history)
ALTER TABLE public.match_results ADD COLUMN IF NOT EXISTS player1_hero_id integer;
ALTER TABLE public.match_results ADD COLUMN IF NOT EXISTS player2_hero_id integer;
COMMENT ON COLUMN public.match_results.reward_block_reason IS
    'Why the game did not count normally (decided once per game): short_game, '
    'same_opponent_cap, ai_daily_cap; NULL = counted normally.';

DO $t$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['game_rules', 'match_results'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
        EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    END LOOP;
END
$t$;
GRANT SELECT ON TABLE public.game_rules TO anon, authenticated;
DROP POLICY IF EXISTS game_rules_read_all ON public.game_rules;
CREATE POLICY game_rules_read_all ON public.game_rules FOR SELECT TO anon, authenticated USING (true);

-- -----------------------------------------------------------------------------
-- 3. game_history: draws and the 2.0 fields
-- -----------------------------------------------------------------------------
ALTER TABLE public.game_history ALTER COLUMN winner_id DROP NOT NULL;   -- NULL = draw
ALTER TABLE public.game_history ADD COLUMN IF NOT EXISTS game_id    text;
ALTER TABLE public.game_history ADD COLUMN IF NOT EXISTS end_reason text;
ALTER TABLE public.game_history ADD COLUMN IF NOT EXISTS turns      integer;
ALTER TABLE public.game_history ADD COLUMN IF NOT EXISTS excluded_reason text
    CHECK (excluded_reason IN ('short_game', 'same_opponent_cap'));
CREATE UNIQUE INDEX IF NOT EXISTS game_history_game_id_idx ON public.game_history (game_id) WHERE game_id IS NOT NULL;
COMMENT ON COLUMN public.game_history.winner_id IS 'Winner; NULL = draw (Mysteria 2.0).';
COMMENT ON COLUMN public.game_history.excluded_reason IS
    'Mysteria 2.0: NULL = the game counted normally. short_game = a player left before the '
    'minimum turn: it counted only as that player''s loss (winner_id is the other player, who '
    'got nothing). same_opponent_cap = counted for neither player.';

-- -----------------------------------------------------------------------------
-- Arithmetic that never fails: a + b, kept inside the integer range. Counters a
-- player could still write directly before b20 (rank, wins, challenge progress,
-- gold) can therefore never make a match result fail with "integer out of range".
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._add_capped(p_a integer, p_b integer)
RETURNS integer
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $fn$
    SELECT LEAST(GREATEST(COALESCE(p_a, 0)::bigint + COALESCE(p_b, 0), -2147483648), 2147483647)::integer
$fn$;

-- -----------------------------------------------------------------------------
-- Challenge progress after a match (port of GameManager.processRewardsAndChallenges)
-- -----------------------------------------------------------------------------
-- Rules (unchanged from 1.x except draws):
--   games_played +1 for every rewarded game; games_won +1 for a win;
--   win_streak +1 for a win, back to 0 for a loss or a draw, ignored in AI games.
-- Only accepted, not yet completed challenges move. Expired daily/weekly rows are
-- reset first. Returns { completed: [...], progress: [...] }.
-- Called only for games that count for rewards; the player who left a short PvP
-- game gets only _reset_win_streak (the loss still breaks a streak).
CREATE OR REPLACE FUNCTION public._apply_challenge_progress(p_player uuid, p_result text, p_is_ai boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_row       record;
    v_new       integer;
    v_moved     boolean;
    v_completed jsonb := '[]'::jsonb;
    v_progress  jsonb := '[]'::jsonb;
BEGIN
    PERFORM public._reset_expired_challenges(p_player);

    FOR v_row IN
        SELECT pc.challenge_id, pc.progress, c.name, c.reward_gold, c.condition_type, c.condition_value
        FROM public.player_challenges pc
        JOIN public.challenges c ON c.id = pc.challenge_id
        WHERE pc.player_id = p_player AND pc.completed IS NOT TRUE
        ORDER BY pc.challenge_id
        FOR UPDATE OF pc
    LOOP
        IF p_is_ai AND v_row.condition_type = 'win_streak' THEN
            CONTINUE;
        END IF;

        v_new := v_row.progress;
        v_moved := false;
        CASE v_row.condition_type
            WHEN 'win_streak' THEN
                IF p_result = 'win' THEN v_new := public._add_capped(v_new, 1); v_moved := true; ELSE v_new := 0; END IF;
            WHEN 'games_played' THEN
                v_new := public._add_capped(v_new, 1); v_moved := true;
            WHEN 'games_won' THEN
                IF p_result = 'win' THEN v_new := public._add_capped(v_new, 1); v_moved := true; END IF;
            ELSE
                CONTINUE;
        END CASE;

        UPDATE public.player_challenges
           SET progress = v_new, completed = (v_new >= v_row.condition_value)
         WHERE player_id = p_player AND challenge_id = v_row.challenge_id;

        IF v_new >= v_row.condition_value THEN
            v_completed := v_completed || jsonb_build_object(
                'challengeId', v_row.challenge_id, 'challengeName', v_row.name, 'reward', v_row.reward_gold);
        ELSIF v_moved THEN
            v_progress := v_progress || jsonb_build_object(
                'challengeId', v_row.challenge_id, 'challengeName', v_row.name,
                'currentProgress', v_new, 'targetProgress', v_row.condition_value);
        END IF;
    END LOOP;

    RETURN jsonb_build_object('completed', v_completed, 'progress', v_progress);
END;
$fn$;

-- The player who left a short PvP game: the loss breaks an accepted win streak.
CREATE OR REPLACE FUNCTION public._reset_win_streak(p_player uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
    PERFORM public._reset_expired_challenges(p_player);
    UPDATE public.player_challenges pc
       SET progress = 0
      FROM public.challenges c
     WHERE c.id = pc.challenge_id AND pc.player_id = p_player
       AND c.condition_type = 'win_streak' AND pc.completed IS NOT TRUE AND pc.progress <> 0;
END;
$fn$;

-- -----------------------------------------------------------------------------
-- 4. record_match_result
-- -----------------------------------------------------------------------------
-- Parameters
--   p_game_id          server game id (unique; a repeated call returns the stored result)
--   p_mode             'pvp' | 'ai'
--   p_player1          the human player (AI games) / seat 0 (PvP)
--   p_player2          seat 1 (PvP); NULL in AI games
--   p_outcome          'player1' | 'player2' | 'draw'   (in AI games 'player2' = the AI won)
--   p_end_reason       'heroDefeated' | 'surrender' | 'disconnect'
--                      (a PvP disconnect after the reconnect timeout is a loss for
--                       the player who left: pass the other side as the winner)
--   p_turns            game.turnNumber at the end (counts every player turn, starts at 1)
--   p_duration_seconds whole seconds
--   p_ai_difficulty    'easy' | 'medium' | 'hard' (AI games only)
--   p_player1_deck / p_player2_deck  the decks as played (stored in game_history)
--
-- Does the game count? Decided ONCE per game, before anything is written
-- (numbers from game_rules.anti_abuse):
--   (none)             normal game: both players get stats + rank (PvP only), gold,
--                      challenge and unlock progress.
--   short_game         ended by surrender or disconnect with turns < min_turns.
--                      (A short game that ends by a hero dying is a normal game.)
--                        the player who left ('left_early'): a normal LOSS - rank
--                          loss, losses +1, total games +1, win streak broken - but
--                          no gold and no challenge/unlock progress;
--                        the other player ('opponent_left_early'): NOTHING - no
--                          rank, no win, no total games, no gold, no progress.
--                      Takes precedence over the caps below: leaving early always
--                      costs the loss.
--   same_opponent_cap  PvP: the two players already had same_opponent_rewarded_games
--                      counted games (no exclusion) against each other within the
--                      last window_hours. Counts for NOBODY: no rank, no wins/losses/
--                      draws/total games, no streak change, no gold, no progress. The
--                      game is still stored in game_history (excluded_reason set).
--   ai_daily_cap       AI: the player already had ai_rewarded_wins rewarded AI wins
--                      within the last window_hours. No gold, no challenge or unlock
--                      progress (whatever the result). AI games never change rank or
--                      the win/loss record anyway.
--
-- Returns (and stores) the summary:
--   { gameId, mode, outcome, endReason, turns, duplicate: false,
--     rewardBlockedReason: null | 'short_game' | 'same_opponent_cap' | 'ai_daily_cap'   (the game),
--     player1: <side>, player2: <side> | null }
--   <side> = { playerId, result: 'win'|'loss'|'draw',
--              countsForStats:   true if rank / wins / losses / draws / total games
--                                changed (PvP only; always false in AI games),
--              countsForRewards: true if gold, challenge and unlock progress were given,
--              rewardBlockedReason: null | 'left_early' | 'opponent_left_early'
--                                | 'same_opponent_cap' | 'ai_daily_cap'   (this player),
--              gold, goldBalance, rankBefore, rankAfter, rankDelta,
--              completedChallenges: [{challengeId, challengeName, reward}],
--              challengeProgress:   [{challengeId, challengeName, currentProgress, targetProgress}],
--              unlockedCardBacks:   [{id, slug, name, rarity}] }
--   The client shows "this game did not count" from the side's rewardBlockedReason.
--
-- Errors: invalid_argument, self_match, unknown_player. These are final: the game
-- server must not retry them (retry only transport errors: network, timeout, 5xx).
-- Capability probe (contract with meta/capabilities.js): a call with an invalid
-- mode (the server uses p_game_id = '', p_mode = 'capability-probe') raises
-- invalid_argument BEFORE touching any table - no read, no lock, no write - so the
-- answer is the same whatever the players, the data or concurrent locks.
-- A player without a wallet gets one; gold, rank and counters are capped at the
-- integer limit, so one player's data can never lose the match for both.
CREATE OR REPLACE FUNCTION public.record_match_result(
    p_game_id text, p_mode text, p_player1 uuid, p_player2 uuid, p_outcome text, p_end_reason text,
    p_turns integer, p_duration_seconds integer, p_ai_difficulty text DEFAULT NULL,
    p_player1_deck jsonb DEFAULT '[]'::jsonb, p_player2_deck jsonb DEFAULT '[]'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_rewards  jsonb;                        -- (read after validation: see the probe note above)
    v_rank     jsonb;
    v_abuse    jsonb;
    v_is_ai    boolean := p_mode = 'ai';
    v_window   interval;
    v_block    text;                         -- the game's exclusion, decided once
    v_sides    uuid[];
    v_me       uuid;
    v_result   text;
    v_stats    boolean;                      -- this side: rank / stats change
    v_rewarded boolean;                      -- this side: gold / progress
    v_reason   text;                         -- this side: why not (or NULL)
    v_gold     integer;
    v_balance  integer;
    v_before   integer;
    v_after    integer;
    v_ch       jsonb;
    v_backs    jsonb;
    v_side     jsonb;
    v_summary  jsonb;
    v_counted  boolean[] := ARRAY[false, false];
    v_paid     boolean[] := ARRAY[false, false];
BEGIN
    -- ---- validate --------------------------------------------------------------
    IF p_game_id IS NULL OR char_length(p_game_id) NOT BETWEEN 1 AND 100
       OR p_mode IS NULL OR p_mode NOT IN ('pvp', 'ai')
       OR p_outcome IS NULL OR p_outcome NOT IN ('player1', 'player2', 'draw')
       OR p_end_reason IS NULL OR p_end_reason NOT IN ('heroDefeated', 'surrender', 'disconnect')
       OR (p_outcome = 'draw' AND p_end_reason <> 'heroDefeated')
       OR p_player1 IS NULL OR p_turns IS NULL OR p_turns < 0
       OR p_duration_seconds IS NULL OR p_duration_seconds < 0
       OR (v_is_ai AND (p_player2 IS NOT NULL OR p_ai_difficulty IS NULL
                        OR p_ai_difficulty NOT IN ('easy', 'medium', 'hard')))
       OR (NOT v_is_ai AND p_player2 IS NULL) THEN
        RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001',
            DETAIL = 'record_match_result: check mode/outcome/end_reason/players/turns/duration';
    END IF;
    IF NOT v_is_ai AND p_player1 = p_player2 THEN
        RAISE EXCEPTION 'self_match' USING ERRCODE = 'P0001';
    END IF;
    v_rewards := public._rule('match_rewards');
    v_rank    := public._rule('rank');
    v_abuse   := public._rule('anti_abuse');
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_player1)
       OR (p_player2 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_player2)) THEN
        RAISE EXCEPTION 'unknown_player' USING ERRCODE = 'P0001';
    END IF;

    -- ---- idempotency: the primary key is the lock ---------------------------
    INSERT INTO public.match_results (game_id, mode, player1_id, player2_id, ai_difficulty, outcome,
                                      end_reason, turns, duration_seconds, player1_hero_id, player2_hero_id)
    VALUES (p_game_id, p_mode, p_player1, p_player2, CASE WHEN v_is_ai THEN p_ai_difficulty END,
            p_outcome, p_end_reason, p_turns, p_duration_seconds,
            (SELECT p.hero_id FROM public.profiles p WHERE p.id = p_player1),
            (SELECT p.hero_id FROM public.profiles p WHERE p.id = p_player2))
    ON CONFLICT (game_id) DO NOTHING;
    IF NOT FOUND THEN
        SELECT m.summary INTO v_summary FROM public.match_results m WHERE m.game_id = p_game_id;
        RETURN COALESCE(v_summary, '{}'::jsonb) || jsonb_build_object('duplicate', true);
    END IF;

    -- ---- lock both players in a fixed order (no deadlocks, no lost updates) ---
    -- NO KEY UPDATE: does not conflict with the key-share locks that foreign-key
    -- checks of concurrent inserts (match_results, gold_transactions) hold.
    -- Lock order: profiles (both, by id) -> wallets (both, by id) -> per player:
    -- challenge rows -> unlock counters. claim_challenge / buy_pack / buy_card_back
    -- take the wallet first as well, so no lock cycle is possible. Because both
    -- profiles stay locked until the end, two results of the same player (or pair)
    -- are recorded one after the other and the counting below sees the earlier one.
    PERFORM 1 FROM public.profiles p WHERE p.id IN (p_player1, p_player2) ORDER BY p.id FOR NO KEY UPDATE;

    -- a wallet for anyone without one (never fail the match over it)
    INSERT INTO public.player_currency (player_id, gold_amount)
    SELECT x.id, 0 FROM unnest(ARRAY[p_player1, p_player2]) AS x(id)
    WHERE x.id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.player_currency pc WHERE pc.player_id = x.id)
    ON CONFLICT (player_id) DO NOTHING;
    PERFORM 1 FROM public.player_currency pc WHERE pc.player_id IN (p_player1, p_player2)
     ORDER BY pc.player_id FOR NO KEY UPDATE;

    -- ---- does this game count? decided once, for both players ------------------
    v_window := make_interval(hours => COALESCE((v_abuse ->> 'window_hours')::integer, 24));
    IF p_end_reason IN ('surrender', 'disconnect')
       AND p_turns < COALESCE((v_abuse ->> 'min_turns')::integer, 4) THEN
        v_block := 'short_game';
    ELSIF NOT v_is_ai THEN
        IF (SELECT count(*) FROM public.match_results m
             WHERE m.mode = 'pvp' AND m.game_id <> p_game_id AND m.created_at > now() - v_window
               AND m.reward_block_reason IS NULL
               AND ((m.player1_id = p_player1 AND m.player2_id = p_player2)
                 OR (m.player1_id = p_player2 AND m.player2_id = p_player1)))
           >= COALESCE((v_abuse ->> 'same_opponent_rewarded_games')::integer, 5) THEN
            v_block := 'same_opponent_cap';
        END IF;
    ELSE
        IF (SELECT count(*) FROM public.match_results m
             WHERE m.mode = 'ai' AND m.game_id <> p_game_id AND m.created_at > now() - v_window
               AND m.player1_id = p_player1 AND m.outcome = 'player1' AND m.player1_rewarded)
           >= COALESCE((v_abuse ->> 'ai_rewarded_wins')::integer, 20) THEN
            v_block := 'ai_daily_cap';
        END IF;
    END IF;

    v_sides := ARRAY[p_player1, p_player2];
    v_summary := jsonb_build_object('gameId', p_game_id, 'mode', p_mode, 'outcome', p_outcome,
                                    'endReason', p_end_reason, 'turns', p_turns, 'duplicate', false,
                                    'rewardBlockedReason', v_block, 'player2', NULL);

    FOR s IN 1..(CASE WHEN v_is_ai THEN 1 ELSE 2 END) LOOP
        v_me := v_sides[s];
        v_result := CASE WHEN p_outcome = 'draw' THEN 'draw'
                         WHEN p_outcome = 'player' || s THEN 'win'
                         ELSE 'loss' END;

        -- what counts for this player (a short game is never a draw)
        IF v_block IS NULL THEN
            v_stats := NOT v_is_ai;  v_rewarded := true;   v_reason := NULL;
        ELSIF v_block = 'short_game' AND v_result = 'loss' THEN
            v_stats := NOT v_is_ai;  v_rewarded := false;  v_reason := 'left_early';
        ELSIF v_block = 'short_game' THEN
            v_stats := false;        v_rewarded := false;  v_reason := 'opponent_left_early';
        ELSE   -- same_opponent_cap, ai_daily_cap
            v_stats := false;        v_rewarded := false;  v_reason := v_block;
        END IF;
        v_counted[s] := v_stats;
        v_paid[s] := v_rewarded;

        -- stats and rank (PvP only)
        SELECT p.rank INTO v_before FROM public.profiles p WHERE p.id = v_me;
        v_after := v_before;
        IF v_stats THEN
            v_after := CASE v_result
                WHEN 'win'  THEN public._add_capped(v_before, COALESCE((v_rank ->> 'win')::integer, 25))
                WHEN 'loss' THEN GREATEST(COALESCE((v_rank ->> 'floor')::integer, 0),
                                          public._add_capped(v_before, -COALESCE((v_rank ->> 'loss')::integer, 25)))
                ELSE public._add_capped(v_before, COALESCE((v_rank ->> 'draw')::integer, 0)) END;
            UPDATE public.profiles
               SET rank = v_after,
                   total_games = public._add_capped(total_games, 1),
                   wins   = public._add_capped(wins,   CASE WHEN v_result = 'win'  THEN 1 ELSE 0 END),
                   losses = public._add_capped(losses, CASE WHEN v_result = 'loss' THEN 1 ELSE 0 END),
                   draws  = public._add_capped(draws,  CASE WHEN v_result = 'draw' THEN 1 ELSE 0 END)
             WHERE id = v_me;
        END IF;

        -- gold (capped at what still fits into the wallet)
        SELECT pc.gold_amount INTO v_balance FROM public.player_currency pc WHERE pc.player_id = v_me;
        v_gold := 0;
        IF v_rewarded THEN
            v_gold := GREATEST(COALESCE(CASE WHEN v_is_ai THEN (v_rewards -> 'ai' -> p_ai_difficulty ->> v_result)::integer
                                             ELSE (v_rewards -> 'pvp' ->> v_result)::integer END, 0), 0);
            v_gold := LEAST(v_gold::bigint, 2147483647::bigint - COALESCE(v_balance, 0))::integer;
        END IF;
        IF v_gold > 0 THEN
            v_balance := public._gold_change(v_me, v_gold, 'match_reward', p_game_id);
        END IF;

        -- challenges, unlock progress
        v_ch := jsonb_build_object('completed', '[]'::jsonb, 'progress', '[]'::jsonb);
        v_backs := '[]'::jsonb;
        IF v_rewarded THEN
            v_ch := public._apply_challenge_progress(v_me, v_result, v_is_ai);
            IF v_is_ai AND p_ai_difficulty = 'hard' AND v_result = 'win' THEN
                INSERT INTO public.player_progress (player_id) VALUES (v_me) ON CONFLICT (player_id) DO NOTHING;
                UPDATE public.player_progress SET hard_ai_wins = public._add_capped(hard_ai_wins, 1), updated_at = now()
                 WHERE player_id = v_me;
            END IF;
            v_backs := public._evaluate_card_back_unlocks(v_me);
        ELSIF v_reason = 'left_early' AND NOT v_is_ai THEN
            PERFORM public._reset_win_streak(v_me);   -- the loss still breaks a win streak
        END IF;

        v_side := jsonb_build_object(
            'playerId', v_me, 'result', v_result,
            'countsForStats', v_stats, 'countsForRewards', v_rewarded, 'rewardBlockedReason', v_reason,
            'gold', v_gold, 'goldBalance', COALESCE(v_balance, 0),
            'rankBefore', v_before, 'rankAfter', v_after, 'rankDelta', v_after::bigint - v_before,   -- (bigint: a rank written through the 1.x hole may be -2^31)
            'completedChallenges', v_ch -> 'completed', 'challengeProgress', v_ch -> 'progress',
            'unlockedCardBacks', v_backs);
        v_summary := v_summary || jsonb_build_object('player' || s, v_side);
    END LOOP;

    UPDATE public.match_results
       SET player1_counted = v_counted[1], player2_counted = v_counted[2],
           player1_rewarded = v_paid[1], player2_rewarded = v_paid[2],
           reward_block_reason = v_block, summary = v_summary
     WHERE game_id = p_game_id;

    -- the players' visible history (PvP only, as in 1.x), excluded games flagged
    IF NOT v_is_ai THEN
        INSERT INTO public.game_history (player_id, opponent_id, winner_id, game_duration, player_deck,
                                         opponent_deck, game_id, end_reason, turns, excluded_reason)
        VALUES (p_player1, p_player2,
                CASE p_outcome WHEN 'player1' THEN p_player1 WHEN 'player2' THEN p_player2 END,
                make_interval(secs => p_duration_seconds),
                COALESCE(p_player1_deck, '[]'::jsonb), COALESCE(p_player2_deck, '[]'::jsonb),
                p_game_id, p_end_reason, p_turns, v_block);
    END IF;

    RETURN v_summary;
END;
$fn$;

-- -----------------------------------------------------------------------------
-- 5. get_match_loadout
-- -----------------------------------------------------------------------------
-- Returns { ok, error: null | 'profile_missing' | 'legal_acceptance_required',
--           userId, username, rank,
--           hero: { id, name, ability_name, ability_description, ability_cost, image },
--           cardBack: { id, slug, name, rarity }   (the equipped back if owned, else the default),
--           deck: { id, name, source: 'active' | 'starter_fallback', problem,
--                   total, cards: [ { id, name, mana_cost, attack, health, effect,
--                                     image, rarity, type, quantity } ] },
--           legal: <status> }
CREATE OR REPLACE FUNCTION public.get_match_loadout(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_prof    public.profiles%ROWTYPE;
    v_deck    public.decks%ROWTYPE;
    v_problem text;
    v_source  text := 'active';
    v_cards   jsonb;
    v_legal   jsonb;
BEGIN
    SELECT * INTO v_prof FROM public.profiles p WHERE p.id = p_user_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'profile_missing', 'userId', p_user_id);
    END IF;

    SELECT * INTO v_deck FROM public.decks d
     WHERE d.user_id = p_user_id AND d.is_active
     ORDER BY d.updated_at DESC NULLS LAST LIMIT 1;
    v_problem := CASE WHEN v_deck.id IS NULL THEN 'no_active_deck' ELSE public.deck_problem(v_deck.id) END;

    IF v_problem IS NULL THEN
        SELECT jsonb_agg(to_jsonb(c) || jsonb_build_object('quantity', dc.quantity) ORDER BY c.mana_cost, c.id)
          INTO v_cards
          FROM public.deck_cards dc JOIN public.cards c ON c.id = dc.card_id
         WHERE dc.deck_id = v_deck.id;
    ELSE
        v_source := 'starter_fallback';
        SELECT jsonb_agg(to_jsonb(c) || jsonb_build_object('quantity', s.quantity) ORDER BY c.mana_cost, c.id)
          INTO v_cards
          FROM public.starter_deck_cards() s JOIN public.cards c ON c.id = s.card_id;
    END IF;

    v_legal := public._legal_status(p_user_id);

    RETURN jsonb_build_object(
        'ok', (v_legal ->> 'accepted')::boolean,
        'error', CASE WHEN (v_legal ->> 'accepted')::boolean THEN NULL ELSE 'legal_acceptance_required' END,
        'userId', v_prof.id, 'username', v_prof.username, 'rank', v_prof.rank,
        'hero', (SELECT jsonb_build_object('id', h.id, 'name', h.name, 'ability_name', h.ability_name,
                                           'ability_description', h.ability_description,
                                           'ability_cost', h.ability_cost, 'image', h.image)
                 FROM public.heroes h WHERE h.id = COALESCE(v_prof.hero_id, 1)),
        -- only a back the player owns (or the default) is ever shown to the opponent
        'cardBack', COALESCE(public._card_back_json(public._effective_card_back_id(p_user_id)),
                             public._card_back_json(1)),
        'deck', jsonb_build_object(
            'id', CASE WHEN v_source = 'active' THEN v_deck.id END,
            'name', CASE WHEN v_source = 'active' THEN v_deck.name ELSE 'Starter Deck' END,
            'source', v_source, 'problem', v_problem,
            'total', (SELECT COALESCE(sum((x ->> 'quantity')::integer), 0) FROM jsonb_array_elements(v_cards) x),
            'cards', COALESCE(v_cards, '[]'::jsonb)),
        'legal', v_legal);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- 6. Owner / support tools (service_role and the SQL editor only)
-- -----------------------------------------------------------------------------
-- admin_adjust_gold(player, delta, note) -> { goldBalance }   (booked as 'admin')
CREATE OR REPLACE FUNCTION public.admin_adjust_gold(p_player uuid, p_delta integer, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
    IF p_note IS NULL OR btrim(p_note) = '' THEN
        RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001', DETAIL = 'a note is required';
    END IF;
    RETURN jsonb_build_object('goldBalance', public._gold_change(p_player, p_delta, 'admin', left(p_note, 200)));
END;
$fn$;

-- grant_card_back(player, card_back_id) -> { granted: true if new }
CREATE OR REPLACE FUNCTION public.grant_card_back(p_player uuid, p_card_back_id integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.card_backs WHERE id = p_card_back_id) THEN
        RAISE EXCEPTION 'unknown_card_back' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object('granted', public._grant_card_back(p_player, p_card_back_id, 'grant'));
END;
$fn$;

-- -----------------------------------------------------------------------------
-- 7. get_my_match_history (2.0 client, signed-in player; own games only)
-- -----------------------------------------------------------------------------
-- get_my_match_history(p_page = 1, p_size = 20; at most 50 per page) ->
--   { page, size, total,
--     games: [ { gameId, playedAt, mode: 'pvp'|'ai', aiDifficulty: null|'easy'|'medium'|'hard',
--                opponentId, opponentUsername, opponentHeroId,        (null in AI games)
--                heroId,                                              (own hero)
--                result: 'win'|'loss'|'draw', endReason: 'heroDefeated'|'surrender'|'disconnect',
--                turns, durationSeconds,
--                rankBefore, rankAfter, rankDelta, gold,
--                countsForStats, countsForRewards,
--                rewardBlockedReason: null|'left_early'|'opponent_left_early'
--                                     |'same_opponent_cap'|'ai_daily_cap',   (this player)
--                excludedReason: null|'short_game'|'same_opponent_cap'|'ai_daily_cap',  (the game)
--                unlockedCardBacks: [ { id, slug, name, rarity } ] } ] }
-- Only the caller's games (from the login); of the opponent only the public
-- username and hero. Heroes are the ones the players had when the result was
-- recorded. Errors: not_signed_in.
CREATE OR REPLACE FUNCTION public.get_my_match_history(p_page integer DEFAULT 1, p_size integer DEFAULT 20)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid   uuid := public._require_uid();
    v_size  integer := LEAST(GREATEST(COALESCE(p_size, 20), 1), 50);
    v_page  integer := GREATEST(COALESCE(p_page, 1), 1);
    v_total bigint;
    v_games jsonb;
BEGIN
    SELECT count(*) INTO v_total FROM public.match_results m WHERE v_uid IN (m.player1_id, m.player2_id);

    SELECT COALESCE(jsonb_agg(x.game ORDER BY x.created_at DESC, x.game_id), '[]'::jsonb) INTO v_games
    FROM (
        SELECT m.created_at, m.game_id,
               jsonb_build_object(
                   'gameId', m.game_id, 'playedAt', m.created_at, 'mode', m.mode,
                   'aiDifficulty', m.ai_difficulty,
                   'opponentId', o.id, 'opponentUsername', o.username,
                   'opponentHeroId', CASE WHEN me.s = 1 THEN m.player2_hero_id ELSE m.player1_hero_id END,
                   'heroId', CASE WHEN me.s = 1 THEN m.player1_hero_id ELSE m.player2_hero_id END,
                   'result', CASE WHEN m.outcome = 'draw' THEN 'draw'
                                  WHEN m.outcome = 'player' || me.s THEN 'win' ELSE 'loss' END,
                   'endReason', m.end_reason, 'turns', m.turns, 'durationSeconds', m.duration_seconds,
                   'rankBefore', side.v -> 'rankBefore', 'rankAfter', side.v -> 'rankAfter',
                   'rankDelta', side.v -> 'rankDelta', 'gold', COALESCE(side.v -> 'gold', '0'::jsonb),
                   'countsForStats', CASE WHEN me.s = 1 THEN m.player1_counted ELSE m.player2_counted END,
                   'countsForRewards', CASE WHEN me.s = 1 THEN m.player1_rewarded ELSE m.player2_rewarded END,
                   'rewardBlockedReason', side.v -> 'rewardBlockedReason',
                   'excludedReason', m.reward_block_reason,
                   'unlockedCardBacks', COALESCE(side.v -> 'unlockedCardBacks', '[]'::jsonb)) AS game
        FROM public.match_results m
        CROSS JOIN LATERAL (SELECT CASE WHEN m.player1_id = v_uid THEN 1 ELSE 2 END AS s) me
        CROSS JOIN LATERAL (SELECT m.summary -> ('player' || me.s) AS v) side
        LEFT JOIN public.profiles o
               ON o.id = CASE WHEN me.s = 1 THEN m.player2_id ELSE m.player1_id END
        WHERE v_uid IN (m.player1_id, m.player2_id)
        ORDER BY m.created_at DESC, m.game_id
        LIMIT v_size OFFSET (v_page - 1)::bigint * v_size
    ) x;

    RETURN jsonb_build_object('page', v_page, 'size', v_size, 'total', v_total, 'games', v_games);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- Function privileges: service_role only (get_my_match_history: players)
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.get_my_match_history(integer, integer)         FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_match_history(integer, integer)      TO authenticated;
REVOKE ALL ON FUNCTION public._rule(text)                                   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._add_capped(integer, integer)                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._apply_challenge_progress(uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._reset_win_streak(uuid)                       FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.record_match_result(text, text, uuid, uuid, text, text, integer, integer, text, jsonb, jsonb)
                                                                             FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_match_loadout(uuid)                        FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.admin_adjust_gold(uuid, integer, text)         FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.grant_card_back(uuid, integer)                 FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_match_result(text, text, uuid, uuid, text, text, integer, integer, text, jsonb, jsonb)
                                                                             TO service_role;
GRANT EXECUTE ON FUNCTION public.get_match_loadout(uuid)                     TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_adjust_gold(uuid, integer, text)      TO service_role;
GRANT EXECUTE ON FUNCTION public.grant_card_back(uuid, integer)              TO service_role;

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
SELECT 'game rules present and well-formed (incl. ai_rewarded_wins)' AS "check",
       (SELECT count(*) = 3 AND bool_and(public._game_rule_ok(key, value))
          FROM public.game_rules WHERE key IN ('match_rewards', 'rank', 'anti_abuse'))
       AND (SELECT value ? 'ai_rewarded_wins' FROM public.game_rules WHERE key = 'anti_abuse')
       AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.game_rules'::regclass
                   AND conname = 'game_rules_value_shape') AS ok,
       (SELECT string_agg(key || '=' || value::text, ' | ' ORDER BY key) FROM public.game_rules) AS detail
UNION ALL
SELECT 'game_history: winner_id nullable (draws), excluded_reason present',
       (SELECT NOT attnotnull FROM pg_attribute
        WHERE attrelid = 'public.game_history'::regclass AND attname = 'winner_id')
       AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.game_history'::regclass
                   AND attname = 'excluded_reason' AND NOT attisdropped), NULL
UNION ALL
SELECT 'match_results: no client access',
       NOT has_table_privilege('anon', 'public.match_results', 'SELECT,INSERT,UPDATE,DELETE')
       AND NOT has_table_privilege('authenticated', 'public.match_results', 'SELECT,INSERT,UPDATE,DELETE'), NULL
UNION ALL
SELECT 'server functions: service_role only',
       has_function_privilege('service_role', 'public.record_match_result(text,text,uuid,uuid,text,text,integer,integer,text,jsonb,jsonb)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.record_match_result(text,text,uuid,uuid,text,text,integer,integer,text,jsonb,jsonb)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.get_match_loadout(uuid)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.get_match_loadout(uuid)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.admin_adjust_gold(uuid,integer,text)', 'EXECUTE'), NULL
UNION ALL
SELECT 'get_my_match_history: signed-in players only (own games), never anon',
       has_function_privilege('authenticated', 'public.get_my_match_history(integer,integer)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.get_my_match_history(integer,integer)', 'EXECUTE')
       AND (SELECT p.prosecdef AND array_to_string(p.proconfig, ',') LIKE '%search_path=""%'
            FROM pg_proc p WHERE p.oid = 'public.get_my_match_history(integer,integer)'::regprocedure), NULL;


-- =============================================================================
-- ROLLBACK (commented). Draw rows (winner_id NULL) must be removed or given a
-- winner before NOT NULL can be restored.
-- =============================================================================
-- BEGIN;
-- DROP FUNCTION IF EXISTS public.get_my_match_history(integer, integer);
-- DROP FUNCTION IF EXISTS public.grant_card_back(uuid, integer);
-- DROP FUNCTION IF EXISTS public.admin_adjust_gold(uuid, integer, text);
-- DROP FUNCTION IF EXISTS public.get_match_loadout(uuid);
-- DROP FUNCTION IF EXISTS public.record_match_result(text, text, uuid, uuid, text, text, integer, integer, text, jsonb, jsonb);
-- DROP FUNCTION IF EXISTS public._reset_win_streak(uuid);
-- DROP FUNCTION IF EXISTS public._apply_challenge_progress(uuid, text, boolean);
-- DROP FUNCTION IF EXISTS public._add_capped(integer, integer);
-- DROP INDEX IF EXISTS public.game_history_game_id_idx;
-- ALTER TABLE public.game_history DROP COLUMN IF EXISTS excluded_reason;
-- ALTER TABLE public.game_history DROP COLUMN IF EXISTS turns;
-- ALTER TABLE public.game_history DROP COLUMN IF EXISTS end_reason;
-- ALTER TABLE public.game_history DROP COLUMN IF EXISTS game_id;
-- ALTER TABLE public.game_history ALTER COLUMN winner_id SET NOT NULL;   -- fails while draws exist
-- DROP TABLE IF EXISTS public.match_results;
-- DROP FUNCTION IF EXISTS public._rule(text);
-- DROP TABLE IF EXISTS public.game_rules;
-- DROP FUNCTION IF EXISTS public._game_rule_ok(text, jsonb);
-- COMMIT;
