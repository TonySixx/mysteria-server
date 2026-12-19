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
--        anti-abuse      a game ended by surrender or disconnect before turn 4 pays
--                        nothing (no gold, no challenge progress, no unlock
--                        progress) to anyone; the loss and the rank still count.
--                        Two players who already had 5 rewarded games against each
--                        other in the last 24 hours get nothing from further games
--                        (rank and stats still count).
--   2. match_results: one internal row per finished match (PvP and AI), written by
--      the game server only. It makes recording idempotent (a retried or
--      duplicated result is never paid twice), stores what each player got, and
--      is what the anti-abuse rules count. No client access.
--   3. game_history (the players' visible PvP history): winner_id may now be empty,
--      which means DRAW; new columns game_id, end_reason, turns.
--   4. record_match_result(...): the game server's single call at the end of a
--      match. In one transaction: stats, rank, gold, challenge progress, card back
--      unlock progress, history row. Concurrency-safe (both players' rows are
--      locked in a fixed order; gold changes are atomic).
--   5. get_match_loadout(user): what the game server needs before a match
--      (validated username, hero, equipped card back, the active deck checked for
--      30 cards / copy limits / ownership, Terms acceptance). If the active deck is
--      not playable the Starter Deck list is used instead.
--   6. admin_adjust_gold / grant_card_back: for the owner and support.
--   All functions in this file are for the game server (service_role) only.
--
-- WHAT THE OLD CLIENT / 1.x SERVER NOTICE
--   Nothing. The 1.x server keeps inserting game_history rows with a winner.
-- =============================================================================

BEGIN;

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

INSERT INTO public.game_rules (key, value, description) VALUES
 ('match_rewards',
  '{"pvp": {"win": 50, "draw": 20, "loss": 0},
    "ai":  {"easy":   {"win": 15, "draw": 5,  "loss": 0},
            "medium": {"win": 25, "draw": 10, "loss": 0},
            "hard":   {"win": 40, "draw": 15, "loss": 0}}}',
  'Gold per match result. AI by difficulty.'),
 ('rank',
  '{"win": 25, "loss": 25, "draw": 0, "floor": 0}',
  'PvP rank change. AI games never change rank.'),
 ('anti_abuse',
  '{"min_turns": 4, "same_opponent_rewarded_games": 5, "window_hours": 24}',
  'Surrender/disconnect before turn min_turns pays nothing. After N rewarded games between '
  'the same two players within window_hours, further games pay nothing.')
ON CONFLICT (key) DO NOTHING;   -- never overwrite numbers the owner has tuned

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
    player1_rewarded    boolean     NOT NULL DEFAULT false,
    player2_rewarded    boolean     NOT NULL DEFAULT false,
    reward_block_reason text        CHECK (reward_block_reason IN ('short_game', 'same_opponent_cap')),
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
CREATE UNIQUE INDEX IF NOT EXISTS game_history_game_id_idx ON public.game_history (game_id) WHERE game_id IS NOT NULL;
COMMENT ON COLUMN public.game_history.winner_id IS 'Winner; NULL = draw (Mysteria 2.0).';

-- -----------------------------------------------------------------------------
-- Challenge progress after a match (port of GameManager.processRewardsAndChallenges)
-- -----------------------------------------------------------------------------
-- Rules (unchanged from 1.x except draws):
--   games_played +1 for every rewarded game; games_won +1 for a win;
--   win_streak +1 for a win, back to 0 for a loss or a draw, ignored in AI games.
-- Only accepted, not yet completed challenges move. Expired daily/weekly rows are
-- reset first. Returns { completed: [...], progress: [...] }.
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
                IF p_result = 'win' THEN v_new := v_new + 1; v_moved := true; ELSE v_new := 0; END IF;
            WHEN 'games_played' THEN
                v_new := v_new + 1; v_moved := true;
            WHEN 'games_won' THEN
                IF p_result = 'win' THEN v_new := v_new + 1; v_moved := true; END IF;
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
-- Returns (and stores) the summary:
--   { gameId, mode, outcome, endReason, turns, duplicate: false,
--     rewardBlockedReason: null | 'short_game' | 'same_opponent_cap',
--     player1: <side>, player2: <side> | null }
--   <side> = { playerId, result: 'win'|'loss'|'draw', countsForRewards,
--              rewardBlockedReason, gold, goldBalance, rankBefore, rankAfter, rankDelta,
--              completedChallenges: [{challengeId, challengeName, reward}],
--              challengeProgress:   [{challengeId, challengeName, currentProgress, targetProgress}],
--              unlockedCardBacks:   [{id, slug, name, rarity}] }
-- Errors: invalid_argument, self_match, unknown_player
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
    v_rewards  jsonb := public._rule('match_rewards');
    v_rank     jsonb := public._rule('rank');
    v_abuse    jsonb := public._rule('anti_abuse');
    v_is_ai    boolean := p_mode = 'ai';
    v_short    boolean;
    v_cap      integer;
    v_window   interval;
    v_sides    uuid[];
    v_me       uuid;
    v_opp      uuid;
    v_result   text;
    v_capped   boolean;
    v_rewarded boolean;
    v_block    text;
    v_gold     integer;
    v_balance  integer;
    v_before   integer;
    v_after    integer;
    v_ch       jsonb;
    v_backs    jsonb;
    v_side     jsonb;
    v_summary  jsonb;
    v_flags    boolean[] := ARRAY[false, false];
    v_any_blk  text;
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
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_player1)
       OR (p_player2 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_player2)) THEN
        RAISE EXCEPTION 'unknown_player' USING ERRCODE = 'P0001';
    END IF;

    -- ---- idempotency: the primary key is the lock ---------------------------
    INSERT INTO public.match_results (game_id, mode, player1_id, player2_id, ai_difficulty, outcome,
                                      end_reason, turns, duration_seconds)
    VALUES (p_game_id, p_mode, p_player1, p_player2, CASE WHEN v_is_ai THEN p_ai_difficulty END,
            p_outcome, p_end_reason, p_turns, p_duration_seconds)
    ON CONFLICT (game_id) DO NOTHING;
    IF NOT FOUND THEN
        SELECT m.summary INTO v_summary FROM public.match_results m WHERE m.game_id = p_game_id;
        RETURN COALESCE(v_summary, '{}'::jsonb) || jsonb_build_object('duplicate', true);
    END IF;

    -- ---- lock both players in a fixed order (no deadlocks, no lost updates) ---
    -- NO KEY UPDATE: does not conflict with the key-share locks that foreign-key
    -- checks of concurrent inserts (match_results, gold_transactions) hold.
    PERFORM 1 FROM public.profiles p WHERE p.id IN (p_player1, p_player2) ORDER BY p.id FOR NO KEY UPDATE;

    v_short  := p_end_reason IN ('surrender', 'disconnect')
                AND p_turns < COALESCE((v_abuse ->> 'min_turns')::integer, 4);
    v_cap    := COALESCE((v_abuse ->> 'same_opponent_rewarded_games')::integer, 5);
    v_window := make_interval(hours => COALESCE((v_abuse ->> 'window_hours')::integer, 24));
    v_sides  := ARRAY[p_player1, p_player2];
    -- Lock order inside: profiles (both, by id) -> per player: wallet -> challenge
    -- rows -> unlock counters. claim_challenge / buy_pack / buy_card_back take the
    -- wallet first as well, so no lock cycle is possible.
    PERFORM 1 FROM public.player_currency pc WHERE pc.player_id IN (p_player1, p_player2)
     ORDER BY pc.player_id FOR NO KEY UPDATE;

    v_summary := jsonb_build_object('gameId', p_game_id, 'mode', p_mode, 'outcome', p_outcome,
                                    'endReason', p_end_reason, 'turns', p_turns, 'duplicate', false,
                                    'player2', NULL);

    FOR s IN 1..(CASE WHEN v_is_ai THEN 1 ELSE 2 END) LOOP
        v_me  := v_sides[s];
        v_opp := v_sides[3 - s];
        v_result := CASE WHEN p_outcome = 'draw' THEN 'draw'
                         WHEN p_outcome = 'player' || s THEN 'win'
                         ELSE 'loss' END;

        -- anti-abuse
        v_capped := false;
        IF NOT v_is_ai AND NOT v_short THEN
            SELECT count(*) >= v_cap INTO v_capped
            FROM public.match_results m
            WHERE m.mode = 'pvp' AND m.game_id <> p_game_id AND m.created_at > now() - v_window
              AND ((m.player1_id = v_me AND m.player2_id = v_opp AND m.player1_rewarded)
                OR (m.player2_id = v_me AND m.player1_id = v_opp AND m.player2_rewarded));
        END IF;
        v_block := CASE WHEN v_short THEN 'short_game' WHEN v_capped THEN 'same_opponent_cap' END;
        v_rewarded := v_block IS NULL;
        v_flags[s] := v_rewarded;
        v_any_blk := COALESCE(v_any_blk, v_block);

        -- stats and rank (PvP only; recorded even when rewards are blocked)
        SELECT p.rank INTO v_before FROM public.profiles p WHERE p.id = v_me;
        v_after := v_before;
        IF NOT v_is_ai THEN
            v_after := CASE v_result
                WHEN 'win'  THEN v_before + COALESCE((v_rank ->> 'win')::integer, 25)
                WHEN 'loss' THEN GREATEST(COALESCE((v_rank ->> 'floor')::integer, 0),
                                          v_before - COALESCE((v_rank ->> 'loss')::integer, 25))
                ELSE v_before + COALESCE((v_rank ->> 'draw')::integer, 0) END;
            UPDATE public.profiles
               SET rank = v_after,
                   total_games = total_games + 1,
                   wins   = wins   + CASE WHEN v_result = 'win'  THEN 1 ELSE 0 END,
                   losses = losses + CASE WHEN v_result = 'loss' THEN 1 ELSE 0 END,
                   draws  = draws  + CASE WHEN v_result = 'draw' THEN 1 ELSE 0 END
             WHERE id = v_me;
        END IF;

        -- gold
        v_gold := 0;
        IF v_rewarded THEN
            v_gold := COALESCE(CASE WHEN v_is_ai THEN (v_rewards -> 'ai' -> p_ai_difficulty ->> v_result)::integer
                                    ELSE (v_rewards -> 'pvp' ->> v_result)::integer END, 0);
        END IF;
        IF v_gold > 0 THEN
            v_balance := public._gold_change(v_me, v_gold, 'match_reward', p_game_id);
        ELSE
            SELECT pc.gold_amount INTO v_balance FROM public.player_currency pc WHERE pc.player_id = v_me;
        END IF;

        -- challenges, unlock progress
        v_ch := jsonb_build_object('completed', '[]'::jsonb, 'progress', '[]'::jsonb);
        v_backs := '[]'::jsonb;
        IF v_rewarded THEN
            v_ch := public._apply_challenge_progress(v_me, v_result, v_is_ai);
            IF v_is_ai AND p_ai_difficulty = 'hard' AND v_result = 'win' THEN
                INSERT INTO public.player_progress (player_id) VALUES (v_me) ON CONFLICT (player_id) DO NOTHING;
                UPDATE public.player_progress SET hard_ai_wins = hard_ai_wins + 1, updated_at = now()
                 WHERE player_id = v_me;
            END IF;
            v_backs := public._evaluate_card_back_unlocks(v_me);
        END IF;

        v_side := jsonb_build_object(
            'playerId', v_me, 'result', v_result, 'countsForRewards', v_rewarded,
            'rewardBlockedReason', v_block, 'gold', v_gold, 'goldBalance', COALESCE(v_balance, 0),
            'rankBefore', v_before, 'rankAfter', v_after, 'rankDelta', v_after - v_before,
            'completedChallenges', v_ch -> 'completed', 'challengeProgress', v_ch -> 'progress',
            'unlockedCardBacks', v_backs);
        v_summary := v_summary || jsonb_build_object('player' || s, v_side);
    END LOOP;

    v_summary := v_summary || jsonb_build_object('rewardBlockedReason', v_any_blk);

    UPDATE public.match_results
       SET player1_rewarded = v_flags[1], player2_rewarded = v_flags[2],
           reward_block_reason = v_any_blk, summary = v_summary
     WHERE game_id = p_game_id;

    -- the players' visible history (PvP only, as in 1.x)
    IF NOT v_is_ai THEN
        INSERT INTO public.game_history (player_id, opponent_id, winner_id, game_duration, player_deck,
                                         opponent_deck, game_id, end_reason, turns)
        VALUES (p_player1, p_player2,
                CASE p_outcome WHEN 'player1' THEN p_player1 WHEN 'player2' THEN p_player2 END,
                make_interval(secs => p_duration_seconds),
                COALESCE(p_player1_deck, '[]'::jsonb), COALESCE(p_player2_deck, '[]'::jsonb),
                p_game_id, p_end_reason, p_turns);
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
--           cardBack: { id, slug, name, rarity },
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
        'cardBack', COALESCE(public._card_back_json(v_prof.card_back_id), public._card_back_json(1)),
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
-- Function privileges: service_role only
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._rule(text)                                   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._apply_challenge_progress(uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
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
SELECT 'game rules present' AS "check",
       (SELECT count(*) = 3 FROM public.game_rules WHERE key IN ('match_rewards', 'rank', 'anti_abuse')) AS ok,
       (SELECT string_agg(key || '=' || value::text, ' | ' ORDER BY key) FROM public.game_rules) AS detail
UNION ALL
SELECT 'game_history.winner_id nullable (draws)',
       (SELECT NOT attnotnull FROM pg_attribute
        WHERE attrelid = 'public.game_history'::regclass AND attname = 'winner_id'), NULL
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
       AND NOT has_function_privilege('authenticated', 'public.admin_adjust_gold(uuid,integer,text)', 'EXECUTE'), NULL;


-- =============================================================================
-- ROLLBACK (commented). Draw rows (winner_id NULL) must be removed or given a
-- winner before NOT NULL can be restored.
-- =============================================================================
-- BEGIN;
-- DROP FUNCTION IF EXISTS public.grant_card_back(uuid, integer);
-- DROP FUNCTION IF EXISTS public.admin_adjust_gold(uuid, integer, text);
-- DROP FUNCTION IF EXISTS public.get_match_loadout(uuid);
-- DROP FUNCTION IF EXISTS public.record_match_result(text, text, uuid, uuid, text, text, integer, integer, text, jsonb, jsonb);
-- DROP FUNCTION IF EXISTS public._apply_challenge_progress(uuid, text, boolean);
-- DROP INDEX IF EXISTS public.game_history_game_id_idx;
-- ALTER TABLE public.game_history DROP COLUMN IF EXISTS turns;
-- ALTER TABLE public.game_history DROP COLUMN IF EXISTS end_reason;
-- ALTER TABLE public.game_history DROP COLUMN IF EXISTS game_id;
-- ALTER TABLE public.game_history ALTER COLUMN winner_id SET NOT NULL;   -- fails while draws exist
-- DROP TABLE IF EXISTS public.match_results;
-- DROP FUNCTION IF EXISTS public._rule(text);
-- DROP TABLE IF EXISTS public.game_rules;
-- COMMIT;
