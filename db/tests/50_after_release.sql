-- =============================================================================
-- Local test only: state after the "b" release migrations (applied twice).
-- =============================================================================
\set ON_ERROR_STOP 1
SET client_min_messages = notice;

-- =============================================================================
-- A. Usernames (b10)
-- =============================================================================
SELECT test.check('b10: every rule-breaking legacy name renamed close to the original',
       (SELECT username FROM public.profiles WHERE id = test.u('U_space'))  = 'John_Doe'
       AND (SELECT username FROM public.profiles WHERE id = test.u('U_accent')) = 'Tomas'
       AND (SELECT username ~ '^ab_[0-9]{4}$' FROM public.profiles WHERE id = test.u('U_short'))
       AND (SELECT username FROM public.profiles WHERE id = test.u('U_html'))   = 'Xbyb'
       AND (SELECT username FROM public.profiles WHERE id = test.u('U_long'))   = 'a_very_long_username'
       AND (SELECT username ~ '^player(_[0-9]{4})?$' FROM public.profiles WHERE id = test.u('U_admin'))
       AND (SELECT username ~ '^player(_[0-9]{4})?$' FROM public.profiles WHERE id = test.u('U_ai'))
       AND (SELECT username <> 'Admin1' AND public.username_problem(username) IS NULL
            FROM public.profiles WHERE id = test.u('U_admin1'))
       AND (SELECT username FROM public.profiles WHERE id = test.u('U_badminton')) = 'Badminton',
       (SELECT string_agg(old_username || ' -> ' || new_username, '; ' ORDER BY changed_at)
        FROM public.username_changes WHERE reason = 'policy_cleanup'));
SELECT test.check('b10: of a case-duplicate pair the older account keeps the name',
       (SELECT username FROM public.profiles WHERE id = test.u('U_merlin_old')) = 'merlin'
       AND (SELECT username ~ '^Merlin_[0-9]{4}$' FROM public.profiles WHERE id = test.u('U_merlin_new')));
SELECT test.check('b10: 9 renames logged once (second run renamed nothing)',
       (SELECT count(*) FROM public.username_changes WHERE reason = 'policy_cleanup') = 9);
SELECT test.raises('b10: database refuses a rule-breaking name',
                   format($$UPDATE public.profiles SET username = 'bad name' WHERE id = %L$$, test.u('Neo')), 'profiles_username_rules');
SELECT test.raises('b10: database refuses a case-duplicate',
                   format($$UPDATE public.profiles SET username = 'MERLIN' WHERE id = %L$$, test.u('Neo')), '23505');

-- =============================================================================
-- B. Lock-down (b20): direct client writes are refused
-- =============================================================================
SELECT test.check('b20: the legendary back Mallory wrote into her profile before b20 is back to the default',
       (SELECT card_back_id FROM public.profiles WHERE id = test.u('Mallory')) = 1
       AND NOT EXISTS (SELECT 1 FROM public.profiles p
                       WHERE p.card_back_id IS DISTINCT FROM public._effective_card_back_id(p.id)));
SELECT test.check('b20: the gold Mallory wrote before b20 is booked as one reconcile ledger row',
       (SELECT count(*) FROM public.gold_transactions WHERE player_id = test.u('Mallory') AND reason = 'reconcile') = 1
       AND (SELECT sum(delta) FROM public.gold_transactions WHERE player_id = test.u('Mallory')) = test.gold('Mallory'));
SELECT test.login('Neo');
SET ROLE authenticated;
SELECT test.raises('lock-down: own gold',          $$UPDATE public.player_currency SET gold_amount = 999999 WHERE player_id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: insert own wallet', $$INSERT INTO public.player_currency (player_id, gold_amount) VALUES (auth.uid(), 1)$$, '42501');
SELECT test.raises('lock-down: own cards insert',  $$INSERT INTO public.player_cards (player_id, card_id, quantity) VALUES (auth.uid(), 13, 2)$$, '42501');
SELECT test.raises('lock-down: own cards update',  $$UPDATE public.player_cards SET quantity = 99 WHERE player_id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: rank / stats',      $$UPDATE public.profiles SET rank = 5000, wins = 999 WHERE id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: hero by update',    $$UPDATE public.profiles SET hero_id = 2 WHERE id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: username by update', $$UPDATE public.profiles SET username = 'Hacker' WHERE id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: equipped back by update', $$UPDATE public.profiles SET card_back_id = 9 WHERE id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: challenge insert',  $$INSERT INTO public.player_challenges (player_id, challenge_id, progress, completed) VALUES (auth.uid(), 4, 20, true)$$, '42501');
SELECT test.raises('lock-down: challenge progress', $$UPDATE public.player_challenges SET progress = 99, completed = true WHERE player_id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: challenge delete',  $$DELETE FROM public.player_challenges WHERE player_id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: game history insert', $$INSERT INTO public.game_history (player_id, opponent_id, winner_id, game_duration, player_deck, opponent_deck) VALUES (auth.uid(), auth.uid(), auth.uid(), '1 second', '[]', '[]')$$, '42501');
SELECT test.raises('lock-down: deck insert',       $$INSERT INTO public.decks (user_id, name) VALUES (auth.uid(), 'x')$$, '42501');
SELECT test.raises('lock-down: deck_cards insert', $$INSERT INTO public.deck_cards (deck_id, card_id, quantity) SELECT id, 13, 1 FROM public.decks WHERE user_id = auth.uid() LIMIT 1$$, '42501');
SELECT test.raises('lock-down: deck delete',       $$DELETE FROM public.decks WHERE user_id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: card back grant',   $$INSERT INTO public.player_card_backs (player_id, card_back_id, source) VALUES (auth.uid(), 9, 'grant')$$, '42501');
SELECT test.raises('lock-down: unlock counters',   $$UPDATE public.player_progress SET hard_ai_wins = 1000 WHERE player_id = auth.uid()$$, '42501');
SELECT test.raises('lock-down: acceptance insert', $$INSERT INTO public.legal_acceptances (user_id, terms_version, privacy_version, age_confirmed, source) VALUES (auth.uid(), '1.0', '1.0', true, 'registration')$$, '42501');
SELECT test.raises('lock-down: catalogue write',   $$UPDATE public.cards SET mana_cost = 0$$, '42501');
SELECT test.raises('lock-down: card back prices',  $$UPDATE public.card_backs SET price_gold = 1$$, '42501');
SELECT test.raises('lock-down: game rules',        $$UPDATE public.game_rules SET value = '{}'$$, '42501');
SELECT test.raises('lock-down: sequences',         $$SELECT nextval('public.cards_id_seq')$$, '42501');
SELECT test.raises('old RPC off: create_profile',  $$SELECT * FROM public.create_profile(auth.uid(), 'x', 99999)$$, '42501');
SELECT test.raises('old RPC off: purchase_card_pack', $$SELECT public.purchase_card_pack(1, auth.uid())$$, '42501');
SELECT test.raises('old RPC off: award_challenge_completion', $$SELECT public.award_challenge_completion(auth.uid(), 2)$$, '42501');
SELECT test.raises('old RPC off: get_player_challenges', $$SELECT * FROM public.get_player_challenges(auth.uid())$$, '42501');
SELECT test.raises('old RPC off: generate_pack_cards', $$SELECT * FROM public.generate_pack_cards(2, auth.uid())$$, '42501');
SELECT test.raises('old RPC off: delete_player_account', $$SELECT public.delete_player_account(auth.uid())$$, '42501');
SELECT test.raises('old overload purchase_card_pack(uuid, integer) removed', $$SELECT public.purchase_card_pack(auth.uid(), 1)$$, '42883');

-- reads that the 2.0 client keeps doing directly
SELECT test.check('reads: own gold, cards, decks + cards, challenges, history, backs, progress, ledger, acceptances',
       (SELECT count(*) FROM public.player_currency) = 1 AND (SELECT count(*) FROM public.player_cards) > 0
       AND (SELECT count(*) FROM public.decks) = 20 AND (SELECT count(*) FROM public.deck_cards) > 0
       AND (SELECT count(*) FROM public.player_challenges) = 0
       AND (SELECT bool_and(auth.uid() IN (player_id, opponent_id)) FROM public.game_history)
       AND (SELECT count(*) FROM public.player_card_backs) = 1
       AND (SELECT count(DISTINCT player_id) FROM public.gold_transactions) = 1
       AND (SELECT count(*) FROM public.legal_acceptances) = 1);
SELECT test.check('reads: catalogue and leaderboard (all public profiles)',
       (SELECT count(*) FROM public.cards) = 154 AND (SELECT count(*) FROM public.heroes) = 6
       AND (SELECT count(*) FROM public.card_backs) = 9 AND (SELECT count(*) FROM public.profiles) > 30);
SELECT test.raises('match_results stays internal', $$SELECT 1 FROM public.match_results LIMIT 1$$, '42501');

-- the 2.0 RPCs still work after the lock-down
SELECT test.check('RPC after lock-down: ensure_my_profile', public.ensure_my_profile() #>> '{profile,username}' = 'Neo');
SELECT test.check('RPC after lock-down: buy_pack', jsonb_array_length(public.buy_pack(1) -> 'cards') = 3);
SELECT test.check('RPC after lock-down: save_deck + set_active_deck + delete_deck',
       (SELECT public.set_active_deck((public.save_deck(d.id, 'Renamed', (SELECT v FROM test.kv WHERE k = 'deck15')) ->> 'deckId')::uuid)
               ->> 'activeDeckId' = d.id::text
        FROM public.decks d WHERE d.user_id = auth.uid() AND d.name = 'bulk 1')
       AND public.delete_deck((SELECT id FROM public.decks WHERE name = 'bulk 2')) ->> 'deletedId' IS NOT NULL);
SELECT test.check('RPC after lock-down: accept_challenge / get_my_challenges',
       public.accept_challenge(4) ->> 'challengeId' = '4' AND (SELECT count(*) FROM public.get_my_challenges()) = 1);
SELECT test.check('RPC after lock-down: set_hero, equip_card_back, get_my_card_backs',
       public.set_hero(2) ->> 'heroId' = '2' AND (public.equip_card_back(1) ->> 'equippedId')::int = 1
       AND jsonb_array_length(public.get_my_card_backs() -> 'backs') = 9);
SELECT test.check('RPC after lock-down: buy_card_back + equip_card_back (opened by b20)',
       (public.buy_card_back(3) ->> 'goldBalance') IS NOT NULL AND (public.equip_card_back(3) ->> 'equippedId')::int = 3);
SELECT test.raises('RPC after lock-down: claim_challenge is callable (not completed -> not_claimable, not 42501)',
       $$SELECT public.claim_challenge(4)$$, 'not_claimable');
SELECT test.check('RPC after lock-down: accept_terms, check_username',
       (public.accept_terms('1.0', '1.0', true) ->> 'accepted')::boolean
       AND public.check_username('merlin') ->> 'problem' = 'taken');
RESET ROLE;

-- anonymous visitors
SELECT test.logout();
SET ROLE anon;
SELECT test.check('anon: catalogue, public profiles, card backs, rules, legal versions readable',
       (SELECT count(*) FROM public.cards) = 154 AND (SELECT count(*) FROM public.profiles) > 30
       AND (SELECT count(*) FROM public.card_backs) = 9 AND (SELECT count(*) FROM public.game_rules) = 3
       AND (SELECT count(*) FROM public.legal_documents) = 2);
SELECT test.raises('anon: no gold',        $$SELECT count(*) FROM public.player_currency$$, '42501');
SELECT test.raises('anon: no decks',       $$SELECT count(*) FROM public.decks$$, '42501');
SELECT test.raises('anon: no history',     $$SELECT count(*) FROM public.game_history$$, '42501');
SELECT test.raises('anon: no RPC writes',  $$SELECT public.buy_pack(1)$$, '42501');
SELECT test.raises('anon: no claims',      $$SELECT public.claim_challenge(2)$$, '42501');
SELECT test.raises('anon: no card backs',  $$SELECT public.get_my_card_backs()$$, '42501');
SELECT test.check('anon: check_username for the registration form', public.check_username('Brand_New') ->> 'available' = 'true');
RESET ROLE;

-- =============================================================================
-- C. Sign-up, the game server and the 1.x server after the release
-- =============================================================================
SET ROLE supabase_auth_admin;
SELECT test.signup20('Late', 'Late Comer');
RESET ROLE;
SELECT test.check('2.0 sign-up after release: profile (name adjusted to the rules), 500 gold, active Starter Deck, acceptance',
       (SELECT username FROM public.profiles WHERE id = test.u('Late')) = 'Late_Comer'
       AND test.gold('Late') = 500
       AND EXISTS (SELECT 1 FROM public.decks WHERE user_id = test.u('Late') AND is_active AND name = 'Starter Deck')
       AND EXISTS (SELECT 1 FROM public.legal_acceptances WHERE user_id = test.u('Late')));

SET ROLE service_role;
SELECT test.check('game server after release: loadout + result recording',
       (public.get_match_loadout(test.u('Late')) ->> 'ok')::boolean
       AND (test.match('late-1', 'pvp', 'Late', 'Neo', 'player1', 'heroDefeated', 10) #>> '{player1,gold}')::int = 50);
SELECT test.raises('capability probe after release: invalid_argument, nothing written',
       $$SELECT public.record_match_result('', 'capability-probe', '00000000-0000-0000-0000-000000000000', NULL,
                                           'draw', 'capability-probe', 0, 0, NULL, '[]'::jsonb, '[]'::jsonb)$$,
       'invalid_argument');
SELECT test.works('1.x server (service_role) still writes directly',
       format('UPDATE public.player_currency SET gold_amount = gold_amount WHERE player_id = %L', test.u('Late')));
RESET ROLE;

-- =============================================================================
-- D. Ledger and default privileges
-- =============================================================================
SELECT test.check('ledger adds up to the balance for EVERY wallet (b20 reconcile + later activity)',
       NOT EXISTS (SELECT 1 FROM public.player_currency pc
                   WHERE pc.gold_amount <> (SELECT COALESCE(sum(delta), 0) FROM public.gold_transactions g
                                            WHERE g.player_id = pc.player_id)),
       (SELECT count(*)::text || ' reconcile rows' FROM public.gold_transactions WHERE reason = 'reconcile'));

SET ROLE postgres;
CREATE TABLE public.zz_future_table (x int);
CREATE FUNCTION public.zz_future_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
RESET ROLE;
SELECT test.check('future tables/functions of postgres are closed by default',
       NOT has_table_privilege('anon', 'public.zz_future_table', 'SELECT')
       AND NOT has_table_privilege('authenticated', 'public.zz_future_table', 'INSERT')
       AND NOT has_function_privilege('anon', 'public.zz_future_fn()', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.zz_future_fn()', 'EXECUTE'));
DROP TABLE public.zz_future_table;
DROP FUNCTION public.zz_future_fn();

-- =============================================================================
-- E. The leaderboard view of a70 (when present) after the lock-down
-- =============================================================================
DO $$
BEGIN
    IF to_regclass('public.leaderboard') IS NULL THEN
        PERFORM test.check('leaderboard view (a70) not applied in this run - skipped', true);
        RETURN;
    END IF;
    PERFORM test.check('leaderboard: runs with the reader''s rights (security_invoker), so RLS of profiles applies',
        (SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = 'public.leaderboard'::regclass));
    PERFORM test.check('leaderboard: every column is a public profile column or computed from them (no e-mail, no auth data)',
        NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'leaderboard'
                      AND column_name NOT IN (SELECT column_name FROM information_schema.columns
                                              WHERE table_schema = 'public' AND table_name = 'profiles')
                      AND column_name NOT IN ('win_rate', 'rank_position', 'wins_position', 'win_rate_position'))
        AND NOT EXISTS (SELECT 1 FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid
                        WHERE r.ev_class = 'public.leaderboard'::regclass AND d.refobjid <> 'public.leaderboard'::regclass
                          AND d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
                          AND d.refobjid <> 'public.profiles'::regclass),
        (SELECT string_agg(column_name::text, ', ' ORDER BY ordinal_position) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'leaderboard'));
    PERFORM test.check('leaderboard: readable by anon and players, writable by nobody',
        has_table_privilege('anon', 'public.leaderboard', 'SELECT')
        AND has_table_privilege('authenticated', 'public.leaderboard', 'SELECT')
        AND NOT has_table_privilege('anon', 'public.leaderboard', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT has_table_privilege('authenticated', 'public.leaderboard', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'));
END
$$;
SELECT test.logout();
SET ROLE anon;
DO $$
BEGIN
    IF to_regclass('public.leaderboard') IS NOT NULL THEN
        PERFORM test.check('leaderboard: anon sees the same players as in profiles',
            (SELECT count(*) FROM public.leaderboard) = (SELECT count(*) FROM public.profiles));
    END IF;
END
$$;
RESET ROLE;

-- =============================================================================
-- F. Impossible values (re-check N1): b20 set the negative ones written through
--    the 1.x hole to 0; and record_match_result copes with -2^31 / 2^31-1 in every
--    column it computes with (rank, total_games, wins, losses, draws, challenge
--    progress, gold), for both players, in wins, losses, draws and AI games.
-- =============================================================================
SELECT test.check('b20: negative stats and progress written before the release are 0, positive extremes kept',
       test.record('Minnie') = '25/0/0/0/0'
       AND NOT EXISTS (SELECT 1 FROM public.player_challenges WHERE player_id = test.u('Minnie') AND progress < 0)
       AND test.record('Maxine') = '2147483622/2147483647/2147483647/2147483647/2147483647',
       test.record('Minnie') || ' | ' || test.record('Maxine'));
SELECT test.age_matches('Minnie');
UPDATE public.profiles SET rank = -2147483648, wins = -2147483648, losses = -2147483648,
                           draws = 0, total_games = -2147483648 WHERE id = test.u('Minnie');   -- (draws: CHECK >= 0 since a10)
UPDATE public.player_challenges SET progress = -2147483648, completed = false WHERE player_id = test.u('Minnie');
UPDATE public.player_currency SET gold_amount = 2147483640 WHERE player_id = test.u('Minnie');
UPDATE public.profiles SET rank = 2147483647, wins = 2147483647, losses = 2147483647,
                           draws = 2147483647, total_games = 2147483647 WHERE id = test.u('Maxine');
UPDATE public.player_challenges SET progress = 2147483647, completed = false WHERE player_id = test.u('Maxine');
UPDATE public.player_currency SET gold_amount = 2147483647 WHERE player_id = test.u('Maxine');
SET ROLE service_role;
SELECT test.put('xp1', test.match('x-post-1', 'pvp', 'Maxine', 'Minnie', 'player1'));
SELECT test.put('xp1_rec', to_jsonb(test.record('Minnie') || ' | ' || test.record('Maxine')));
SELECT test.put('xp2', test.match('x-post-2', 'pvp', 'Minnie', 'Maxine', 'player1'));
SELECT test.put('xp3', test.match('x-post-3', 'pvp', 'Minnie', 'Maxine', 'draw'));
SELECT test.put('xp4', test.match('x-post-4', 'ai', 'Minnie', NULL, 'player1', 'heroDefeated', 10, 'easy'));
SELECT test.put('xp5', test.match('x-post-5', 'ai', 'Maxine', NULL, 'player1', 'heroDefeated', 10, 'hard'));
SELECT test.put('xp6', test.match('x-post-6', 'ai', 'Minnie', NULL, 'player2', 'heroDefeated', 10, 'hard'));
RESET ROLE;
SELECT test.check('extremes after b20: all 6 games (win, loss, draw, AI) recorded; the 3 PvP ones also in the history',
       (SELECT count(*) FROM public.match_results WHERE game_id LIKE 'x-post-%') = 6
       AND (SELECT count(*) FROM public.game_history WHERE game_id LIKE 'x-post-%') = 3);
SELECT test.check('extremes after b20: loss at rank -2^31 -> rank 0, rankDelta 2^31; win at rank 2^31-1 stays there, gold capped',
       test.side(test.get('xp1'), 'player2') = '-/true/true/2147483648/0'
       AND test.side(test.get('xp1'), 'player1') = '-/true/true/0/0'
       AND test.get('xp1_rec') #>> '{}' = '0/-2147483647/-2147483648/-2147483647/0 | 2147483647/2147483647/2147483647/2147483647/2147483647',
       test.side(test.get('xp1'), 'player1') || ' | ' || test.side(test.get('xp1'), 'player2') || ' | ' || (test.get('xp1_rec') #>> '{}'));
SELECT test.check('extremes after b20: win from 0 (+25), loss from 2^31-1 (-25), draw; wallet capped at 2^31-1',
       test.side(test.get('xp2'), 'player1') = '-/true/true/25/7' AND test.side(test.get('xp2'), 'player2') = '-/true/true/-25/0'
       AND test.side(test.get('xp3'), 'player1') = '-/true/true/0/0' AND test.side(test.get('xp3'), 'player2') = '-/true/true/0/0'
       AND test.gold('Minnie') = 2147483647 AND test.gold('Maxine') = 2147483647
       AND test.record('Minnie') = '25/-2147483645/-2147483647/-2147483647/1'
       AND test.record('Maxine') = '2147483622/2147483647/2147483647/2147483647/2147483647',
       test.side(test.get('xp2'), 'player1') || ' | ' || test.side(test.get('xp2'), 'player2') || ' | '
       || test.side(test.get('xp3'), 'player1') || ' | ' || test.record('Minnie') || ' | ' || test.record('Maxine'));
SELECT test.check('extremes after b20: challenge progress at -2^31 moves up, at 2^31-1 completes, never errors',
       NOT EXISTS (SELECT 1 FROM public.player_challenges pc JOIN public.challenges c ON c.id = pc.challenge_id
                    WHERE pc.player_id = test.u('Minnie') AND c.condition_type IN ('games_played', 'games_won')
                      AND pc.progress = -2147483648)
       AND NOT EXISTS (SELECT 1 FROM public.player_challenges pc JOIN public.challenges c ON c.id = pc.challenge_id
                        WHERE pc.player_id = test.u('Maxine') AND c.condition_type IN ('games_played', 'games_won')
                          AND NOT pc.completed)
       AND jsonb_array_length(test.get('xp5') #> '{player1,completedChallenges}') >= 0,
       (SELECT string_agg(c.condition_type || '=' || pc.progress, ', ') FROM public.player_challenges pc
          JOIN public.challenges c ON c.id = pc.challenge_id WHERE pc.player_id = test.u('Minnie')));
SELECT test.login('Minnie');
SET ROLE authenticated;
SELECT test.check('extremes after b20: the match history shows rankDelta 2^31 for that loss',
       (SELECT (g ->> 'rankDelta')::bigint FROM jsonb_array_elements(public.get_my_match_history(1, 50) -> 'games') g
         WHERE g ->> 'gameId' = 'x-post-1') = 2147483648);
RESET ROLE;
SELECT test.logout();
