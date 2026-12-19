-- =============================================================================
-- Mysteria 2.0 — migration b20 — AT THE 2.0 RELEASE — lock-down
-- =============================================================================
-- WHEN TO APPLY
--   In the 2.0 release window, right after b10, once the 2.0 client and the 2.0
--   game server are live. Apply it as soon as possible after the deploy: until it
--   runs, the old holes (players writing their own gold, cards, rank) are open,
--   and the 2.0 Store, card-back purchase/equip and challenge claims stay closed
--   (the 2.0 client shows them as "available at release").
--
-- WHAT THIS FILE DOES (plain language)
--   1. Players can no longer write ANY table directly. They keep reading what the
--      game shows them: the catalogue (cards, packs, challenges, heroes, card
--      backs, rules, legal versions), public profiles (leaderboard), and their
--      own gold, cards, decks, challenges, card backs, progress, match history,
--      ledger and acceptances. Every change goes through the checked functions
--      of a30-a60 (buy_pack, save_deck, claim_challenge, ...), which take the
--      player from the login. Anonymous visitors read only the catalogue and the
--      public profiles (also through the leaderboard view of a70, which runs with
--      the reader's own rights, so it never shows more than profiles does). This is applied to every table and function in the
--      schema, not only to the ones listed here, so nothing created by another
--      migration is left open by mistake (see "OTHER MIGRATIONS" below).
--   2. The old functions are switched off for players: create_profile,
--      purchase_card_pack, award_challenge_completion, get_player_challenges,
--      generate_pack_cards (and the trigger functions). The broken old overload
--      purchase_card_pack(uuid, integer) is deleted. delete_player_account stays
--      disabled (accounts are deleted on request by e-mail).
--   3. Opens the four 2.0 functions that were kept closed until now because,
--      combined with the old write permissions, they would have let a player
--      collect card backs: buy_pack, claim_challenge, buy_card_back,
--      equip_card_back.
--   4. A card back equipped without owning it (possible through the old profile
--      write permission) is put back to the default back. Impossible values a
--      player could write through the old permissions are set to 0: a negative
--      rank, negative wins/losses/draws/games, negative challenge progress (the
--      grid shows how many rows were corrected).
--   5. New tables and functions that later migrations create are no longer
--      automatically open to anon/authenticated (default privileges of the
--      postgres role). Each migration grants exactly what it needs.
--   6. Gold ledger: one 'reconcile' row per wallet books the gold the old client
--      and server changed directly since a10, so from now on the ledger of every
--      player adds up to the balance.
--   7. Before it commits, the file checks the result (the same checks as the
--      grid at the end). If any check fails it stops with an error that starts
--      with "b20 NOT applied" and lists the failed checks - and NOTHING has
--      changed. Send that message to the developers.
--
-- WHAT BREAKS FOR THE OLD (1.x) CLIENT AFTER THIS FILE
--   Everything that writes: registration (create_profile), buying packs, saving /
--   deleting / activating decks, choosing a hero, and the whole Challenges panel
--   (it cannot even load: get_player_challenges is switched off, so accepting and
--   claiming fail too). Reading profiles, cards and decks still works. That is
--   intended: the old client is retired at release.
--   The game server (service_role) is not affected by any of this.
--
-- OTHER MIGRATIONS (for developers)
--   A function or table that another migration adds for the 2.0 client stays
--   usable after this file only if its COMMENT starts with
--     [client:anon]           callable / readable by anonymous visitors and players
--     [client:authenticated]  callable / readable by signed-in players only
--   and that migration grants it explicitly. Everything else in the schema loses
--   anon/authenticated access here. Client writes are never allowed: a client-
--   facing function must be SECURITY DEFINER and take the player from auth.uid().
--
-- IF SOMETHING FAILS
--   One transaction: an error changes nothing. If it stops with "canceling
--   statement due to lock timeout", nothing changed (a game session was using a
--   table for a moment) - run it again a minute later.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
    IF to_regprocedure('public.record_match_result(text,text,uuid,uuid,text,text,integer,integer,text,jsonb,jsonb)') IS NULL
       OR to_regprocedure('public.save_deck(uuid,text,jsonb,boolean)') IS NULL
       OR to_regprocedure('public.ensure_my_profile()') IS NULL
       OR to_regprocedure('public._effective_card_back_id(uuid)') IS NULL
       OR to_regprocedure('public.get_my_match_history(integer,integer)') IS NULL THEN
        RAISE EXCEPTION 'b20 NOT applied: apply the a-migrations (a10..a60) first';
    END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- 0. What clients may use after the release (the only place these lists live)
-- -----------------------------------------------------------------------------
-- Session-only helper (pg_temp: gone when the SQL editor session ends).
CREATE OR REPLACE FUNCTION pg_temp.b20_allowed(p_what text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $l$
    SELECT CASE p_what
        -- tables signed-in players may read (rows still filtered by RLS)
        WHEN 'authenticated_read' THEN ARRAY[
            'profiles', 'player_currency', 'player_cards', 'decks', 'deck_cards', 'player_challenges',
            'game_history', 'cards', 'card_packs', 'challenges', 'heroes', 'gold_transactions',
            'card_backs', 'player_card_backs', 'player_progress', 'legal_documents',
            'legal_acceptances', 'game_rules', 'leaderboard']
        -- tables anonymous visitors may read
        WHEN 'anon_read' THEN ARRAY[
            'profiles', 'cards', 'card_packs', 'challenges', 'heroes', 'card_backs', 'game_rules',
            'legal_documents', 'leaderboard']
        -- functions signed-in players may call (the 2.0 client RPCs)
        WHEN 'authenticated_rpc' THEN ARRAY[
            'accept_challenge(integer)', 'accept_terms(text,text,boolean)', 'buy_card_back(integer)',
            'buy_pack(integer)', 'check_username(text)', 'claim_challenge(integer)', 'delete_deck(uuid)',
            'ensure_my_profile()', 'equip_card_back(integer)', 'get_my_card_backs()', 'get_my_challenges()',
            'get_my_match_history(integer,integer)',
            'save_deck(uuid,text,jsonb,boolean)', 'set_active_deck(uuid)', 'set_hero(integer)',
            'set_username(text)', 'username_problem(text)']
        -- functions anonymous visitors may call
        WHEN 'anon_rpc' THEN ARRAY['check_username(text)', 'username_problem(text)']
    END
$l$;

-- name(type,type) of a function, independent of the search_path
CREATE OR REPLACE FUNCTION pg_temp.b20_sig(p_oid oid)
RETURNS text
LANGUAGE sql
STABLE
AS $s$
    SELECT p.proname || '(' || replace(oidvectortypes(p.proargtypes), ', ', ',') || ')'
    FROM pg_catalog.pg_proc p WHERE p.oid = p_oid
$s$;

-- -----------------------------------------------------------------------------
-- 1a. Policies: remove every policy on the eleven 1.x tables and every write
--     policy anywhere in the schema, then add read-only ones
-- -----------------------------------------------------------------------------
DO $drop$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT pol.policyname, pol.tablename
        FROM pg_policies pol
        WHERE pol.schemaname = 'public'
          AND (pol.tablename IN ('profiles', 'player_currency', 'player_cards', 'decks', 'deck_cards',
                                 'player_challenges', 'game_history', 'cards', 'card_packs', 'challenges',
                                 'heroes')
               OR pol.cmd <> 'SELECT')
    LOOP
        EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
    END LOOP;
END
$drop$;

-- catalogue and public profiles: everyone (also not signed in)
CREATE POLICY cards_read_all       ON public.cards       FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY card_packs_read_all  ON public.card_packs  FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY challenges_read_all  ON public.challenges  FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY heroes_read_all      ON public.heroes      FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY profiles_read_public ON public.profiles    FOR SELECT TO anon, authenticated USING (true);
-- own data: signed-in owner only
CREATE POLICY player_currency_own_read   ON public.player_currency   FOR SELECT TO authenticated
    USING (player_id = (SELECT auth.uid()));
CREATE POLICY player_cards_own_read      ON public.player_cards      FOR SELECT TO authenticated
    USING (player_id = (SELECT auth.uid()));
CREATE POLICY decks_own_read             ON public.decks             FOR SELECT TO authenticated
    USING (user_id = (SELECT auth.uid()));
CREATE POLICY deck_cards_own_read        ON public.deck_cards        FOR SELECT TO authenticated
    USING (EXISTS (SELECT 1 FROM public.decks d WHERE d.id = deck_cards.deck_id AND d.user_id = (SELECT auth.uid())));
CREATE POLICY player_challenges_own_read ON public.player_challenges FOR SELECT TO authenticated
    USING (player_id = (SELECT auth.uid()));
CREATE POLICY game_history_own_read      ON public.game_history      FOR SELECT TO authenticated
    USING ((SELECT auth.uid()) IN (player_id, opponent_id));

-- -----------------------------------------------------------------------------
-- 1b. Table privileges
-- -----------------------------------------------------------------------------
-- The 1.x tables: SELECT only (RLS above decides which rows).
REVOKE ALL ON TABLE public.profiles, public.player_currency, public.player_cards, public.decks,
                    public.deck_cards, public.player_challenges, public.game_history, public.cards,
                    public.card_packs, public.challenges, public.heroes
    FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.profiles, public.player_currency, public.player_cards, public.decks,
                      public.deck_cards, public.player_challenges, public.game_history, public.cards,
                      public.card_packs, public.challenges, public.heroes
    TO authenticated;
GRANT SELECT ON TABLE public.profiles, public.cards, public.card_packs, public.challenges, public.heroes
    TO anon;

-- Every table, view and column in the schema, whichever migration created it:
-- no client writes; reading only where allowed above or marked [client:...].
DO $rel$
DECLARE
    r      record;
    v_note text;
BEGIN
    FOR r IN
        SELECT c.oid, c.oid::regclass AS rel, c.relname
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    LOOP
        v_note := COALESCE(obj_description(r.oid, 'pg_class'), '');
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE %s '
                       'FROM PUBLIC, anon, authenticated', r.rel);
        EXECUTE format('REVOKE SELECT ON TABLE %s FROM PUBLIC', r.rel);
        IF NOT (r.relname = ANY (pg_temp.b20_allowed('authenticated_read'))
                OR v_note LIKE '[client:authenticated]%' OR v_note LIKE '[client:anon]%') THEN
            EXECUTE format('REVOKE SELECT ON TABLE %s FROM authenticated', r.rel);
        END IF;
        IF NOT (r.relname = ANY (pg_temp.b20_allowed('anon_read')) OR v_note LIKE '[client:anon]%') THEN
            EXECUTE format('REVOKE SELECT ON TABLE %s FROM anon', r.rel);
        END IF;
    END LOOP;

    -- column-level grants (GRANT UPDATE (col) ...) are separate from table grants
    FOR r IN
        SELECT c.oid::regclass AS rel, a.attname
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
    LOOP
        EXECUTE format('REVOKE ALL (%I) ON TABLE %s FROM PUBLIC, anon, authenticated', r.attname, r.rel);
    END LOOP;
END
$rel$;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Functions: only the 2.0 client RPCs stay callable by players
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.purchase_card_pack(uuid, integer);   -- broken old overload

-- Every function in the schema: nothing for PUBLIC (PostgreSQL's default); anon /
-- authenticated keep EXECUTE only on the lists above or when marked [client:...].
-- This switches off create_profile, purchase_card_pack, award_challenge_completion,
-- get_player_challenges, generate_pack_cards, delete_player_account and the trigger
-- functions for players. (Triggers still fire; the game server keeps its grants.)
DO $fn$
DECLARE
    r      record;
    v_sig  text;
    v_note text;
BEGIN
    FOR r IN
        SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
    LOOP
        v_sig  := pg_temp.b20_sig(r.oid);
        v_note := COALESCE(obj_description(r.oid, 'pg_proc'), '');
        EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', r.oid::regprocedure);
        IF NOT (v_sig = ANY (pg_temp.b20_allowed('authenticated_rpc'))
                OR v_note LIKE '[client:authenticated]%' OR v_note LIKE '[client:anon]%') THEN
            EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM anon, authenticated', r.oid::regprocedure);
        ELSIF NOT (v_sig = ANY (pg_temp.b20_allowed('anon_rpc')) OR v_note LIKE '[client:anon]%') THEN
            EXECUTE format('REVOKE EXECUTE ON ROUTINE %s FROM anon', r.oid::regprocedure);
        END IF;
    END LOOP;
END
$fn$;

-- The four functions held back until the release (a30/a50), now open:
GRANT EXECUTE ON FUNCTION public.buy_pack(integer), public.claim_challenge(integer),
                          public.buy_card_back(integer), public.equip_card_back(integer)
    TO authenticated;
-- (the other client RPCs were granted by a10-a50; granting again is harmless)
GRANT EXECUTE ON FUNCTION public.get_my_challenges(), public.accept_challenge(integer),
                          public.save_deck(uuid, text, jsonb, boolean), public.delete_deck(uuid),
                          public.set_active_deck(uuid), public.set_hero(integer), public.get_my_card_backs(),
                          public.ensure_my_profile(), public.accept_terms(text, text, boolean),
                          public.get_my_match_history(integer, integer),
                          public.set_username(text), public.check_username(text), public.username_problem(text)
    TO authenticated;
GRANT EXECUTE ON FUNCTION public.check_username(text), public.username_problem(text) TO anon;

-- -----------------------------------------------------------------------------
-- 3. Future objects created by postgres are closed by default
-- -----------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
-- PostgreSQL itself lets PUBLIC execute every new function; that default can only
-- be removed globally for the role (it then applies to postgres' functions in all
-- schemas).
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 4. Equipped card backs: only owned ones (or the default)
-- -----------------------------------------------------------------------------
-- (counts for the grid at the end; a session table, gone when the editor session ends)
CREATE TEMP TABLE IF NOT EXISTS b20_counts (what text PRIMARY KEY, n bigint NOT NULL);
DO $backs$
DECLARE
    v_n integer;
BEGIN
    UPDATE public.profiles p
       SET card_back_id = public._effective_card_back_id(p.id)
     WHERE p.card_back_id IS DISTINCT FROM public._effective_card_back_id(p.id);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    INSERT INTO pg_temp.b20_counts VALUES ('backs', v_n) ON CONFLICT (what) DO UPDATE SET n = EXCLUDED.n;
    RAISE NOTICE 'b20: % equipped card back(s) the player did not own put back to the default', v_n;

    -- impossible values left by the old write permissions (nothing a real game produces)
    UPDATE public.profiles p
       SET rank        = GREATEST(p.rank, 0),
           wins        = GREATEST(p.wins, 0),
           losses      = GREATEST(p.losses, 0),
           draws       = GREATEST(p.draws, 0),
           total_games = GREATEST(p.total_games, 0)
     WHERE p.rank < 0 OR p.wins < 0 OR p.losses < 0 OR p.draws < 0 OR p.total_games < 0;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    INSERT INTO pg_temp.b20_counts VALUES ('profiles', v_n) ON CONFLICT (what) DO UPDATE SET n = EXCLUDED.n;
    UPDATE public.player_challenges pc SET progress = 0 WHERE pc.progress < 0;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    INSERT INTO pg_temp.b20_counts VALUES ('progress', v_n) ON CONFLICT (what) DO UPDATE SET n = EXCLUDED.n;
END
$backs$;

-- -----------------------------------------------------------------------------
-- 5. Ledger reconcile (no gold can change while this runs)
-- -----------------------------------------------------------------------------
LOCK TABLE public.player_currency IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO public.gold_transactions (player_id, delta, balance_after, reason, ref)
SELECT pc.player_id, pc.gold_amount - COALESCE(l.total, 0), pc.gold_amount, 'reconcile', 'b20'
FROM public.player_currency pc
LEFT JOIN (SELECT g.player_id, sum(g.delta) AS total FROM public.gold_transactions g GROUP BY g.player_id) l
       ON l.player_id = pc.player_id
WHERE pc.gold_amount <> COALESCE(l.total, 0);

-- -----------------------------------------------------------------------------
-- 6. Check the result BEFORE committing (any failure undoes the whole file)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pg_temp.b20_verify()
RETURNS TABLE ("check" text, ok boolean, detail text)
LANGUAGE sql
STABLE
AS $v$
WITH rel AS (
    SELECT c.oid, c.relname, c.relkind, c.relrowsecurity, COALESCE(obj_description(c.oid, 'pg_class'), '') AS note
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
), fn AS (
    SELECT p.oid, pg_temp.b20_sig(p.oid) AS sig, COALESCE(obj_description(p.oid, 'pg_proc'), '') AS note,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_x,
           has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_x
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
), colacl AS (
    SELECT c.relname || '.' || a.attname || ':' || x.privilege_type AS what
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(a.attacl) x
    WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
      AND (x.grantee = 0 OR x.grantee IN (SELECT r.oid FROM pg_roles r WHERE r.rolname IN ('anon', 'authenticated')))
), bad AS (
    SELECT 'no table or view writable by anon/authenticated' AS "check",
           (SELECT string_agg(relname, ', ') FROM rel
             WHERE has_table_privilege('anon', oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_table_privilege('authenticated', oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS detail
    UNION ALL
    SELECT 'no column-level privilege for PUBLIC/anon/authenticated',
           (SELECT string_agg(what, ', ') FROM colacl)
    UNION ALL
    SELECT 'RLS on for every table',
           (SELECT string_agg(relname, ', ') FROM rel WHERE relkind IN ('r', 'p') AND NOT relrowsecurity)
    UNION ALL
    SELECT 'only SELECT policies remain',
           (SELECT string_agg(tablename || '.' || policyname, ', ') FROM pg_policies
             WHERE schemaname = 'public' AND cmd <> 'SELECT')
    UNION ALL
    SELECT 'anon reads only the catalogue and public profiles (or [client:anon] objects)',
           (SELECT string_agg(relname, ', ') FROM rel
             WHERE has_table_privilege('anon', oid, 'SELECT')
               AND relname <> ALL (pg_temp.b20_allowed('anon_read')) AND note NOT LIKE '[client:anon]%')
    UNION ALL
    SELECT 'signed-in players read only their game data (or [client:...] objects)',
           (SELECT string_agg(relname, ', ') FROM rel
             WHERE has_table_privilege('authenticated', oid, 'SELECT')
               AND relname <> ALL (pg_temp.b20_allowed('authenticated_read'))
               AND note NOT LIKE '[client:authenticated]%' AND note NOT LIKE '[client:anon]%')
    UNION ALL
    SELECT 'every view clients can read runs with the caller''s rights (security_invoker, RLS applies)',
           (SELECT string_agg(relname, ', ') FROM rel
             WHERE relkind IN ('v', 'm')
               AND (has_table_privilege('anon', oid, 'SELECT') OR has_table_privilege('authenticated', oid, 'SELECT'))
               AND NOT COALESCE((SELECT c.reloptions FROM pg_class c WHERE c.oid = rel.oid) @> ARRAY['security_invoker=true'], false))
    UNION ALL
    SELECT 'no sequence usable by anon/authenticated',
           (SELECT string_agg(c.relname, ', ') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind = 'S'
               AND (has_sequence_privilege('anon', c.oid, 'USAGE,SELECT,UPDATE')
                 OR has_sequence_privilege('authenticated', c.oid, 'USAGE,SELECT,UPDATE')))
    UNION ALL
    SELECT 'players can call all 17 client RPCs',
           (SELECT string_agg(x.sig, ', ') FROM unnest(pg_temp.b20_allowed('authenticated_rpc')) AS x(sig)
             WHERE NOT EXISTS (SELECT 1 FROM fn WHERE fn.sig = x.sig AND fn.auth_x))
    UNION ALL
    SELECT 'players can call nothing else (except [client:...] functions)',
           (SELECT string_agg(sig, ', ') FROM fn
             WHERE auth_x AND sig <> ALL (pg_temp.b20_allowed('authenticated_rpc'))
               AND note NOT LIKE '[client:authenticated]%' AND note NOT LIKE '[client:anon]%')
    UNION ALL
    SELECT 'anon can call check_username and username_problem and nothing else (except [client:anon])',
           COALESCE((SELECT string_agg(x.sig || ' missing', ', ') FROM unnest(pg_temp.b20_allowed('anon_rpc')) AS x(sig)
                      WHERE NOT EXISTS (SELECT 1 FROM fn WHERE fn.sig = x.sig AND fn.anon_x)),
                    (SELECT string_agg(sig, ', ') FROM fn
                      WHERE anon_x AND sig <> ALL (pg_temp.b20_allowed('anon_rpc')) AND note NOT LIKE '[client:anon]%'))
    UNION ALL
    SELECT 'every equipped card back is owned (or the default)',
           (SELECT count(*)::text || ' profiles' FROM public.profiles p
             WHERE p.card_back_id IS DISTINCT FROM public._effective_card_back_id(p.id) HAVING count(*) > 0)
    UNION ALL
    SELECT 'ledger adds up to every balance',
           (SELECT count(*)::text || ' wallets' FROM public.player_currency pc
             WHERE pc.gold_amount <> COALESCE((SELECT sum(g.delta) FROM public.gold_transactions g
                                               WHERE g.player_id = pc.player_id), 0)
            HAVING count(*) > 0)
)
SELECT "check", detail IS NULL, detail FROM bad
$v$;

DO $assert$
DECLARE
    v_failed text;
BEGIN
    SELECT string_agg(v."check" || ' -> ' || v.detail, '; ') INTO v_failed
      FROM pg_temp.b20_verify() v WHERE NOT v.ok;
    IF v_failed IS NOT NULL THEN
        RAISE EXCEPTION 'b20 NOT applied (nothing was changed): %', v_failed
            USING HINT = 'Send this message to the developers. The old state is fully intact.';
    END IF;
END
$assert$;

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement). These are
-- the checks the file already passed before committing; every row shows ok = true.
-- =============================================================================
SELECT * FROM pg_temp.b20_verify()
UNION ALL
SELECT 'info: client functions added by other migrations ([client:...] marker)', true,
       (SELECT COALESCE(string_agg(pg_temp.b20_sig(p.oid), ', '), 'none') FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND COALESCE(obj_description(p.oid, 'pg_proc'), '') LIKE '[client:%')
UNION ALL
SELECT 'no negative rank, wins, losses, draws, games or challenge progress',
       NOT EXISTS (SELECT 1 FROM public.profiles p
                   WHERE p.rank < 0 OR p.wins < 0 OR p.losses < 0 OR p.draws < 0 OR p.total_games < 0)
       AND NOT EXISTS (SELECT 1 FROM public.player_challenges pc WHERE pc.progress < 0), NULL
UNION ALL
SELECT 'info: equipped card backs put back to the default by this run', true,
       (SELECT n::text FROM pg_temp.b20_counts WHERE what = 'backs')
UNION ALL
SELECT 'info: profiles / challenge rows with negative values set to 0 by this run', true,
       (SELECT string_agg(n::text, ' / ' ORDER BY what DESC) FROM pg_temp.b20_counts WHERE what IN ('profiles', 'progress'))
UNION ALL
SELECT 'info: reconcile rows booked by b20 (all runs)', true,
       (SELECT count(*)::text FROM public.gold_transactions WHERE reason = 'reconcile');


-- =============================================================================
-- ROLLBACK (commented) — back to the state after a60 (old client writes again).
-- Only for an emergency return to the 1.x client.
-- =============================================================================
-- BEGIN;
-- SET LOCAL lock_timeout = '5s';
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
-- GRANT ALL ON TABLE public.profiles, public.player_currency, public.player_cards, public.decks,
--                    public.deck_cards, public.player_challenges, public.game_history TO anon, authenticated;
-- GRANT SELECT ON TABLE public.cards, public.card_packs, public.challenges, public.heroes TO anon, authenticated;
-- GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;
-- REVOKE ALL ON SEQUENCE public.gold_transactions_id_seq, public.legal_acceptances_id_seq,
--                        public.username_changes_id_seq FROM anon, authenticated;   -- 2.0 ones: closed before b20 too
-- GRANT EXECUTE ON FUNCTION public.create_profile(uuid, text, integer)       TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.purchase_card_pack(integer, uuid)         TO authenticated;
-- GRANT EXECUTE ON FUNCTION public.award_challenge_completion(uuid, integer) TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.get_player_challenges(uuid)               TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.generate_pack_cards(integer, uuid)        TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.add_starter_cards(), public.create_player_currency(),
--                           public.check_active_decks(), public.check_deck_size(),
--                           public.update_updated_at_column()                TO PUBLIC, anon, authenticated;
-- -- the four 2.0 functions go back to "closed until the release" (as after a60)
-- REVOKE EXECUTE ON FUNCTION public.buy_pack(integer), public.claim_challenge(integer),
--                            public.buy_card_back(integer), public.equip_card_back(integer) FROM authenticated;
-- DROP POLICY IF EXISTS cards_read_all ON public.cards;
-- DROP POLICY IF EXISTS card_packs_read_all ON public.card_packs;
-- DROP POLICY IF EXISTS challenges_read_all ON public.challenges;
-- DROP POLICY IF EXISTS heroes_read_all ON public.heroes;
-- DROP POLICY IF EXISTS profiles_read_public ON public.profiles;
-- DROP POLICY IF EXISTS player_currency_own_read ON public.player_currency;
-- DROP POLICY IF EXISTS player_cards_own_read ON public.player_cards;
-- DROP POLICY IF EXISTS decks_own_read ON public.decks;
-- DROP POLICY IF EXISTS deck_cards_own_read ON public.deck_cards;
-- DROP POLICY IF EXISTS player_challenges_own_read ON public.player_challenges;
-- DROP POLICY IF EXISTS game_history_own_read ON public.game_history;
-- -- the 1.x policies, exactly as in production on 2026-12-19, and the phase-0 heroes policy:
-- CREATE POLICY "hotfix01_heroes_read" ON public.heroes FOR SELECT TO anon, authenticated USING (true);
-- CREATE POLICY "Cards are viewable by everyone" ON public.cards FOR SELECT USING (true);
-- CREATE POLICY "Everyone can view card packs" ON public.card_packs FOR SELECT USING (true);
-- CREATE POLICY "Everyone can view challenges" ON public.challenges FOR SELECT USING (true);
-- CREATE POLICY "Enable insert for authentication users only" ON public.profiles FOR INSERT WITH CHECK ((auth.uid() IS NOT NULL));
-- CREATE POLICY "Public profiles are viewable by everyone" ON public.profiles FOR SELECT USING (true);
-- CREATE POLICY "Users can insert their own profile" ON public.profiles FOR INSERT WITH CHECK ((auth.uid() = id));
-- CREATE POLICY "Users can update own profile" ON public.profiles FOR UPDATE USING ((auth.uid() = id));
-- CREATE POLICY "Game history insertable by server only" ON public.game_history FOR INSERT WITH CHECK (true);
-- CREATE POLICY "Game history viewable by participants" ON public.game_history FOR SELECT USING (((auth.uid() = player_id) OR (auth.uid() = opponent_id)));
-- CREATE POLICY "Users can accept new challenges" ON public.player_challenges FOR INSERT WITH CHECK ((auth.uid() = player_id));
-- CREATE POLICY "Users can delete own challenges" ON public.player_challenges FOR DELETE USING ((auth.uid() = player_id));
-- CREATE POLICY "Users can update own challenges" ON public.player_challenges FOR UPDATE USING ((auth.uid() = player_id));
-- CREATE POLICY "Users can view own challenge progress" ON public.player_challenges FOR SELECT USING ((auth.uid() = player_id));
-- CREATE POLICY "Users can view own challenges" ON public.player_challenges FOR SELECT USING ((auth.uid() = player_id));
-- CREATE POLICY "Users can delete cards from own decks" ON public.deck_cards FOR DELETE USING ((EXISTS ( SELECT 1 FROM public.decks WHERE ((decks.id = deck_cards.deck_id) AND (decks.user_id = auth.uid())))));
-- CREATE POLICY "Users can insert cards to own decks" ON public.deck_cards FOR INSERT WITH CHECK ((EXISTS ( SELECT 1 FROM public.decks WHERE ((decks.id = deck_cards.deck_id) AND (decks.user_id = auth.uid())))));
-- CREATE POLICY "Users can update cards in own decks" ON public.deck_cards FOR UPDATE USING ((EXISTS ( SELECT 1 FROM public.decks WHERE ((decks.id = deck_cards.deck_id) AND (decks.user_id = auth.uid())))));
-- CREATE POLICY "Users can view own deck cards" ON public.deck_cards FOR SELECT USING ((EXISTS ( SELECT 1 FROM public.decks WHERE ((decks.id = deck_cards.deck_id) AND (decks.user_id = auth.uid())))));
-- CREATE POLICY "Users can delete own decks" ON public.decks FOR DELETE USING ((auth.uid() = user_id));
-- CREATE POLICY "Users can insert own decks" ON public.decks FOR INSERT WITH CHECK ((auth.uid() = user_id));
-- CREATE POLICY "Users can update own decks" ON public.decks FOR UPDATE USING ((auth.uid() = user_id));
-- CREATE POLICY "Users can view own decks" ON public.decks FOR SELECT USING ((auth.uid() = user_id));
-- CREATE POLICY "Users can insert own cards" ON public.player_cards FOR INSERT WITH CHECK ((auth.uid() = player_id));
-- CREATE POLICY "Users can update own cards" ON public.player_cards FOR UPDATE USING ((auth.uid() = player_id)) WITH CHECK ((auth.uid() = player_id));
-- CREATE POLICY "Users can view own cards" ON public.player_cards FOR SELECT USING ((auth.uid() = player_id));
-- CREATE POLICY "Users can update own currency" ON public.player_currency FOR UPDATE USING ((auth.uid() = player_id)) WITH CHECK ((auth.uid() = player_id));
-- CREATE POLICY "Users can view own currency" ON public.player_currency FOR SELECT USING ((auth.uid() = player_id));
-- COMMIT;
-- (The dropped overload purchase_card_pack(uuid, integer) was broken and is not restored.
--  Card backs put back to the default, negative values set to 0 and the reconcile ledger
--  rows stay; all are correct in either version. Functions of other migrations that b20 closed must be re-granted by
--  their own migration.)
