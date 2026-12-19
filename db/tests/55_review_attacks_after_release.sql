-- =============================================================================
-- Local test only (regression of the independent review, attacks 2 and 3), after
-- the b-migrations. Run as superuser.
-- =============================================================================
\set ON_ERROR_STOP 1
SET client_min_messages = notice;

-- =============================================================================
-- Attack 2: rank farming with short games and past the same-opponent cap.
-- AtkCarol surrenders 10 games on turn 1 (AtkBob wins), then they play 8 normal
-- games. Owner rules: each short game is a normal loss for the leaver and nothing
-- for the winner; of the normal games 5 count (cap), the other 3 count for nobody.
-- =============================================================================
SET ROLE supabase_auth_admin;
SELECT test.signup20('AtkBob');
SELECT test.signup20('AtkCarol');
RESET ROLE;
SELECT test.put('atk2_start', jsonb_build_object('bob', test.record('AtkBob'), 'carol', test.record('AtkCarol')));
SET ROLE service_role;
SELECT test.match('atk2-short-' || g, 'pvp', 'AtkBob', 'AtkCarol', 'player1', 'surrender', 1) FROM generate_series(1, 10) g;
SELECT test.match('atk2-cap-' || g, 'pvp', 'AtkBob', 'AtkCarol', 'player1', 'heroDefeated', 12) FROM generate_series(1, 8) g;
RESET ROLE;
SELECT test.check('attack 2: winner of 10 short games + 8 normal games gains only 5 x 25 rank, 5 wins, 5 games, 5 x 50 gold',
       test.record('AtkBob') = '1125/5/5/0/0' AND test.gold('AtkBob') = 500 + 5 * 50,
       test.get('atk2_start') ->> 'bob' || ' -> ' || test.record('AtkBob') || ' gold ' || test.gold('AtkBob'));
SELECT test.check('attack 2: the leaver loses 25 per short game (floor 0) and 25 per counted game; capped games change nothing',
       test.record('AtkCarol') = '625/15/0/15/0' AND test.gold('AtkCarol') = 500,
       test.get('atk2_start') ->> 'carol' || ' -> ' || test.record('AtkCarol'));
SELECT test.check('attack 2: all 18 games in the history, 10 flagged short_game, 3 flagged same_opponent_cap',
       (SELECT count(*) FILTER (WHERE excluded_reason = 'short_game') = 10
               AND count(*) FILTER (WHERE excluded_reason = 'same_opponent_cap') = 3
               AND count(*) FILTER (WHERE excluded_reason IS NULL) = 5
        FROM public.game_history WHERE game_id LIKE 'atk2-%'));

-- =============================================================================
-- Attack 3: every write on every table and sequence, as anon and as a player
-- =============================================================================
CREATE TEMP TABLE probe (role text, object text, op text, sqlstate text);
GRANT ALL ON probe TO PUBLIC;
-- runs p_sql; a statement that is NOT refused is undone (ZZ001) and reported as OK
CREATE FUNCTION pg_temp.try(p_role text, p_obj text, p_op text, p_sql text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_state text;
BEGIN
    BEGIN
        EXECUTE p_sql;
        RAISE EXCEPTION 'not refused' USING ERRCODE = 'ZZ001';
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
    END;
    INSERT INTO probe VALUES (p_role, p_obj, p_op, CASE v_state WHEN 'ZZ001' THEN 'OK' ELSE v_state END);
END
$$;
GRANT EXECUTE ON FUNCTION pg_temp.try(text, text, text, text) TO PUBLIC;

DO $$
DECLARE
    r   record;
    who text;
BEGIN
    FOREACH who IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF who = 'authenticated' THEN PERFORM test.login('Neo'); ELSE PERFORM test.logout(); END IF;
        EXECUTE 'SET LOCAL ROLE ' || who;
        FOR r IN SELECT c.relname,
                        (SELECT a.attname FROM pg_attribute a
                          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                            AND a.attidentity = '' AND a.attgenerated = '' ORDER BY a.attnum LIMIT 1) AS col
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1 LOOP
            PERFORM pg_temp.try(who, r.relname, 'INSERT', format('INSERT INTO public.%I DEFAULT VALUES', r.relname));
            PERFORM pg_temp.try(who, r.relname, 'UPDATE', format('UPDATE public.%I SET %I = %I', r.relname, r.col, r.col));
            PERFORM pg_temp.try(who, r.relname, 'DELETE', format('DELETE FROM public.%I', r.relname));
            PERFORM pg_temp.try(who, r.relname, 'TRUNCATE', format('TRUNCATE public.%I CASCADE', r.relname));
        END LOOP;
        FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relkind = 'S' LOOP
            PERFORM pg_temp.try(who, r.relname, 'nextval', format('SELECT nextval(%L)', 'public.' || r.relname));
            PERFORM pg_temp.try(who, r.relname, 'setval', format('SELECT setval(%L, 1)', 'public.' || r.relname));
        END LOOP;
        RESET ROLE;
    END LOOP;
END
$$;
SELECT test.check('attack 3: every INSERT/UPDATE/DELETE/TRUNCATE on every table and every sequence call is refused (42501) for anon and players',
       NOT EXISTS (SELECT 1 FROM probe WHERE sqlstate <> '42501')
       AND (SELECT count(*) FROM probe) > 100,
       (SELECT string_agg(role || ' ' || op || ' ' || object || ' -> ' || sqlstate, '; ') FROM probe WHERE sqlstate <> '42501'));
SELECT test.check('attack 3: no view can be written by anon or players',
       NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
                     AND (has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                       OR has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))));
SELECT test.check('attack 3: players can execute exactly the 17 client RPCs, anon exactly 2',
       (SELECT array_agg(x.sig ORDER BY x.sig)
          FROM (SELECT p.proname || '(' || replace(oidvectortypes(p.proargtypes), ', ', ',') || ')' AS sig
                FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'public' AND has_function_privilege('authenticated', p.oid, 'EXECUTE')) x)
       = ARRAY['accept_challenge(integer)', 'accept_terms(text,text,boolean)', 'buy_card_back(integer)',
               'buy_pack(integer)', 'check_username(text)', 'claim_challenge(integer)', 'delete_deck(uuid)',
               'ensure_my_profile()', 'equip_card_back(integer)', 'get_my_card_backs()', 'get_my_challenges()',
               'get_my_match_history(integer,integer)',
               'save_deck(uuid,text,jsonb,boolean)', 'set_active_deck(uuid)', 'set_hero(integer)',
               'set_username(text)', 'username_problem(text)']
       AND (SELECT array_agg(p.proname ORDER BY p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND has_function_privilege('anon', p.oid, 'EXECUTE'))
           = ARRAY['check_username'::name, 'username_problem'::name]);
SELECT test.check('attack 3: no column-level privilege for anon / players',
       NOT EXISTS (SELECT 1 FROM pg_attribute a
                   JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                   CROSS JOIN LATERAL aclexplode(a.attacl) x
                   WHERE n.nspname = 'public' AND a.attacl IS NOT NULL
                     AND (x.grantee = 0 OR x.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')))));

SELECT test.login('Neo');
SET ROLE authenticated;
SELECT test.check('attack 3: a player sees no other player''s private rows',
       (SELECT count(*) FROM public.gold_transactions WHERE player_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.legal_acceptances WHERE user_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.player_currency WHERE player_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.player_cards WHERE player_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.decks WHERE user_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.deck_cards dc
             WHERE NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.id = dc.deck_id AND d.user_id = auth.uid())) = 0
       AND (SELECT count(*) FROM public.player_card_backs WHERE player_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.player_progress WHERE player_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.player_challenges WHERE player_id <> auth.uid()) = 0
       AND (SELECT count(*) FROM public.game_history WHERE auth.uid() NOT IN (player_id, opponent_id)) = 0);
RESET ROLE;
SELECT test.logout();
