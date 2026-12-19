-- =============================================================================
-- Mysteria 2.0 — migration b20 — AT THE 2.0 RELEASE — lock-down
-- =============================================================================
-- WHEN TO APPLY
--   In the 2.0 release window, right after b10, once the 2.0 client and the 2.0
--   game server are live. Apply it as soon as possible after the deploy: until it
--   runs, the old holes (players writing their own gold, cards, rank) are open.
--
-- WHAT THIS FILE DOES (plain language)
--   1. Players can no longer write ANY table directly. They keep reading what the
--      game shows them: the catalogue (cards, packs, challenges, heroes, card
--      backs, rules, legal versions), public profiles (leaderboard), and their
--      own gold, cards, decks, challenges, card backs, progress, match history,
--      ledger and acceptances. Every change goes through the checked functions
--      of a30-a60 (buy_pack, save_deck, claim_challenge, ...), which take the
--      player from the login. Anonymous visitors read only the catalogue and the
--      public profiles.
--   2. The old functions are switched off for players: create_profile,
--      purchase_card_pack, award_challenge_completion, get_player_challenges,
--      generate_pack_cards (and the trigger functions). The broken old overload
--      purchase_card_pack(uuid, integer) is deleted. delete_player_account stays
--      disabled (accounts are deleted on request by e-mail).
--   3. New tables and functions that later migrations create are no longer
--      automatically open to anon/authenticated (default privileges of the
--      postgres role). Each migration grants exactly what it needs.
--   4. Gold ledger: one 'reconcile' row per wallet books the gold the old client
--      and server changed directly since a10, so from now on the ledger of every
--      player adds up to the balance.
--
-- WHAT BREAKS FOR THE OLD (1.x) CLIENT AFTER THIS FILE
--   Everything that writes: registration (create_profile), buying packs, saving /
--   deleting / activating decks, accepting / claiming challenges, choosing a hero.
--   Reading still works. That is intended: the old client is retired at release.
--   The game server (service_role) is not affected by any of this.
-- =============================================================================

BEGIN;

DO $pre$
BEGIN
    IF to_regprocedure('public.record_match_result(text,text,uuid,uuid,text,text,integer,integer,text,jsonb,jsonb)') IS NULL
       OR to_regprocedure('public.save_deck(uuid,text,jsonb,boolean)') IS NULL
       OR to_regprocedure('public.ensure_my_profile()') IS NULL THEN
        RAISE EXCEPTION 'b20: apply the a-migrations (a10..a60) first';
    END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- 1a. Policies: remove every policy on the ten 1.x tables, then add read-only ones
-- -----------------------------------------------------------------------------
DO $drop$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT pol.policyname, pol.tablename
        FROM pg_policies pol
        WHERE pol.schemaname = 'public'
          AND pol.tablename IN ('profiles', 'player_currency', 'player_cards', 'decks', 'deck_cards',
                                'player_challenges', 'game_history', 'cards', 'card_packs', 'challenges',
                                'heroes')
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
-- 1b. Table privileges: SELECT only (RLS above decides which rows)
-- -----------------------------------------------------------------------------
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

-- The 2.0 tables were created closed (a10-a60); make sure nothing re-opened them.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
    ON TABLE public.gold_transactions, public.username_changes, public.card_backs, public.player_card_backs,
             public.player_progress, public.legal_documents, public.legal_acceptances, public.game_rules,
             public.match_results
    FROM PUBLIC, anon, authenticated;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Old functions off for players
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.purchase_card_pack(uuid, integer);   -- broken old overload

REVOKE EXECUTE ON FUNCTION public.create_profile(uuid, text, integer)          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purchase_card_pack(integer, uuid)            FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.award_challenge_completion(uuid, integer)    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_player_challenges(uuid)                  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.generate_pack_cards(integer, uuid)           FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.delete_player_account(uuid)                  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.add_starter_cards()                          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.create_player_currency()                     FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.check_active_decks()                         FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.check_deck_size()                            FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.update_updated_at_column()                   FROM PUBLIC, anon, authenticated;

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
-- 4. Ledger reconcile (no gold can change while this runs)
-- -----------------------------------------------------------------------------
LOCK TABLE public.player_currency IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO public.gold_transactions (player_id, delta, balance_after, reason, ref)
SELECT pc.player_id, pc.gold_amount - COALESCE(l.total, 0), pc.gold_amount, 'reconcile', 'b20'
FROM public.player_currency pc
LEFT JOIN (SELECT g.player_id, sum(g.delta) AS total FROM public.gold_transactions g GROUP BY g.player_id) l
       ON l.player_id = pc.player_id
WHERE pc.gold_amount <> COALESCE(l.total, 0);

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
WITH t AS (
    SELECT c.oid, c.relname, c.relrowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
)
SELECT 'no table writable by anon/authenticated' AS "check",
       NOT EXISTS (SELECT 1 FROM t WHERE has_table_privilege('anon', t.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                                      OR has_table_privilege('authenticated', t.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS ok,
       (SELECT string_agg(t.relname, ', ') FROM t
        WHERE has_table_privilege('authenticated', t.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS detail
UNION ALL
SELECT 'RLS on for every public table',
       NOT EXISTS (SELECT 1 FROM t WHERE NOT t.relrowsecurity),
       (SELECT string_agg(t.relname, ', ') FROM t WHERE NOT t.relrowsecurity)
UNION ALL
SELECT 'only SELECT policies remain',
       NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT'),
       (SELECT string_agg(tablename || '.' || policyname, ', ') FROM pg_policies
        WHERE schemaname = 'public' AND cmd <> 'SELECT')
UNION ALL
SELECT 'anon reads only catalogue + public profiles',
       NOT EXISTS (SELECT 1 FROM t WHERE has_table_privilege('anon', t.oid, 'SELECT')
                   AND t.relname NOT IN ('profiles', 'cards', 'card_packs', 'challenges', 'heroes',
                                         'card_backs', 'game_rules', 'legal_documents')),
       (SELECT string_agg(t.relname, ', ') FROM t WHERE has_table_privilege('anon', t.oid, 'SELECT')
        AND t.relname NOT IN ('profiles', 'cards', 'card_packs', 'challenges', 'heroes',
                              'card_backs', 'game_rules', 'legal_documents'))
UNION ALL
SELECT 'no sequence usable by anon/authenticated',
       NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = 'public' AND c.relkind = 'S'
                     AND (has_sequence_privilege('anon', c.oid, 'USAGE,UPDATE')
                       OR has_sequence_privilege('authenticated', c.oid, 'USAGE,UPDATE'))), NULL
UNION ALL
SELECT 'functions callable by authenticated = exactly the 2.0 client RPCs',
       (SELECT array_agg(p.oid::regprocedure::text ORDER BY p.oid::regprocedure::text) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND has_function_privilege('authenticated', p.oid, 'EXECUTE'))
       = ARRAY['accept_challenge(integer)', 'accept_terms(text,text,boolean)', 'buy_card_back(integer)',
               'buy_pack(integer)', 'check_username(text)', 'claim_challenge(integer)', 'delete_deck(uuid)',
               'ensure_my_profile()', 'equip_card_back(integer)', 'get_my_card_backs()', 'get_my_challenges()',
               'save_deck(uuid,text,jsonb,boolean)', 'set_active_deck(uuid)', 'set_hero(integer)',
               'set_username(text)', 'username_problem(text)'],
       (SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND has_function_privilege('authenticated', p.oid, 'EXECUTE'))
UNION ALL
SELECT 'functions callable by anon = check_username, username_problem',
       (SELECT array_agg(p.oid::regprocedure::text ORDER BY p.oid::regprocedure::text) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND has_function_privilege('anon', p.oid, 'EXECUTE'))
       = ARRAY['check_username(text)', 'username_problem(text)'],
       (SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND has_function_privilege('anon', p.oid, 'EXECUTE'))
UNION ALL
SELECT 'ledger adds up to every balance',
       NOT EXISTS (SELECT 1 FROM public.player_currency pc
                   WHERE pc.gold_amount <> COALESCE((SELECT sum(g.delta) FROM public.gold_transactions g
                                                     WHERE g.player_id = pc.player_id), 0)), NULL;


-- =============================================================================
-- ROLLBACK (commented) — back to the state after a60 (old client writes again).
-- Only for an emergency return to the 1.x client.
-- =============================================================================
-- BEGIN;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
-- GRANT ALL ON TABLE public.profiles, public.player_currency, public.player_cards, public.decks,
--                    public.deck_cards, public.player_challenges, public.game_history TO anon, authenticated;
-- GRANT SELECT ON TABLE public.cards, public.card_packs, public.challenges, public.heroes TO anon, authenticated;
-- GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.create_profile(uuid, text, integer)       TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.purchase_card_pack(integer, uuid)         TO authenticated;
-- GRANT EXECUTE ON FUNCTION public.award_challenge_completion(uuid, integer) TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.get_player_challenges(uuid)               TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.generate_pack_cards(integer, uuid)        TO PUBLIC, anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.add_starter_cards(), public.create_player_currency(),
--                           public.check_active_decks(), public.check_deck_size(),
--                           public.update_updated_at_column()                TO PUBLIC, anon, authenticated;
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
-- (The dropped overload purchase_card_pack(uuid, integer) was broken and is not restored.)
