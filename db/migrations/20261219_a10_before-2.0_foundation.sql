-- =============================================================================
-- Mysteria 2.0 — migration a10 — BEFORE 2.0 — foundation
-- =============================================================================
-- WHEN TO APPLY
--   Any time after the phase-0 hotfix (remake-design/sql/01_hotfix_security_phase0.sql),
--   while the old 1.x client and server are still live. Apply the "a" files in
--   order (a10, a20, a30, a40, a50, a60), each file whole, in Supabase Dashboard ->
--   SQL Editor. Running a file twice is harmless. The "b" files are applied only
--   in the 2.0 release window (see docs/BACKEND-DESIGN.md §10).
--
-- WHAT THIS FILE DOES (plain language)
--   1. Checks that phase 0 is applied (stops with an error otherwise).
--   2. Pins search_path on the old trigger/helper functions. Their bodies are not
--      touched; this only makes them work when they fire from inside the new,
--      hardened functions (which run with an empty search_path).
--   3. profiles.draws: 2.0 records real draws.
--   4. Gold can never go below zero (table constraint).
--   5. gold_transactions: a ledger. Every gold change made by the new functions is
--      written there with its reason, plus each wallet's opening balance and the
--      500 sign-up gold. Players can read only their own rows.
--   6. _gold_change(): the only place the new code changes gold. One atomic
--      UPDATE, so two purchases at the same moment cannot overspend. A player
--      without a wallet gets an empty one instead of an error; a balance can
--      never pass the integer limit (2,147,483,647).
--   7. username_problem() / _sanitize_username() / _pick_username(): the 2.0
--      username rules (3-20 characters, letters A-Z, digits, "_" and "-", must
--      start with a letter or digit, not reserved, unique ignoring case).
--      Reserved: staff/system words and the AI opponents' names, also with digits,
--      "_" or "-" added (Admin1, Mod_2, Nyx-the-Seer); ordinary words that merely
--      contain one (Badminton) are fine.
--   8. username_changes: an internal log of every rename (sign-up adjustments,
--      player renames, the release clean-up), so affected players can be told.
--   9. Every profile has a wallet (an empty one is created for the rare account
--      without; the live report of 2026-12-19 shows none).
--
-- WHAT THE OLD CLIENT / 1.x SERVER NOTICE
--   Nothing. No existing table loses a privilege, no existing function body
--   changes, new columns have defaults. A direct client write that would make gold
--   negative now fails (the game never does that).
--
-- IF SOMETHING FAILS
--   The file is one transaction: an error changes nothing. Rollback statements are
--   at the end (commented). The last statement is a read-only verification grid.
--   If it stops with "canceling statement due to lock timeout": nothing changed
--   (a game session was holding a table for a moment) - run the file again a
--   minute later. The file waits at most 5 seconds for a lock and runs at most
--   60 seconds, so it can never freeze the live game.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long (see above)
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- 1. Prerequisite: phase 0 must be applied
-- -----------------------------------------------------------------------------
DO $pre$
BEGIN
    IF has_function_privilege('anon', 'public.delete_player_account(uuid)', 'EXECUTE')
       OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.heroes'::regclass) THEN
        RAISE EXCEPTION 'a10: apply remake-design/sql/01_hotfix_security_phase0.sql first';
    END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- 2. Pin search_path on the legacy functions (bodies unchanged)
-- -----------------------------------------------------------------------------
-- The trigger functions use unqualified table names (player_cards, decks, ...).
-- When they fire inside a function that runs with search_path = '' they would not
-- find their tables. Pinning them to "public" keeps every old flow working.
ALTER FUNCTION public.add_starter_cards()                          SET search_path = public;
ALTER FUNCTION public.create_player_currency()                     SET search_path = public;
ALTER FUNCTION public.check_active_decks()                         SET search_path = public;
ALTER FUNCTION public.check_deck_size()                            SET search_path = public;
ALTER FUNCTION public.update_updated_at_column()                   SET search_path = public;
ALTER FUNCTION public.award_challenge_completion(uuid, integer)    SET search_path = public;
ALTER FUNCTION public.get_player_challenges(uuid)                  SET search_path = public;

-- -----------------------------------------------------------------------------
-- 3. Real draws
-- -----------------------------------------------------------------------------
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS draws integer NOT NULL DEFAULT 0;

DO $c$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_draws_non_negative') THEN
        ALTER TABLE public.profiles ADD CONSTRAINT profiles_draws_non_negative CHECK (draws >= 0);
    END IF;
END
$c$;

-- -----------------------------------------------------------------------------
-- 4. Gold never below zero
-- -----------------------------------------------------------------------------
-- Added NOT VALID (instant) and validated only if no row breaks it today (the live
-- report of 2026-12-19 shows no negative balance).
DO $c$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'public.player_currency'::regclass
                     AND conname = 'player_currency_gold_non_negative') THEN
        ALTER TABLE public.player_currency
            ADD CONSTRAINT player_currency_gold_non_negative CHECK (gold_amount >= 0) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.player_currency WHERE gold_amount < 0) THEN
        ALTER TABLE public.player_currency VALIDATE CONSTRAINT player_currency_gold_non_negative;
    ELSE
        RAISE WARNING 'a10: some balances are negative; constraint left NOT VALID';
    END IF;
END
$c$;

-- -----------------------------------------------------------------------------
-- 5. Gold ledger
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.gold_transactions (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    player_id     uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    delta         integer     NOT NULL CHECK (delta <> 0),
    balance_after integer     NOT NULL CHECK (balance_after >= 0),
    reason        text        NOT NULL CHECK (reason IN ('opening_balance', 'signup', 'pack_purchase',
                                                         'card_back_purchase', 'challenge_reward',
                                                         'match_reward', 'admin', 'reconcile')),
    ref           text,       -- pack id, card back id, challenge id, game id, admin note
    created_at    timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.gold_transactions IS
    'Mysteria 2.0: one row per gold change made by the database functions. Written only by '
    'SECURITY DEFINER functions; players can read their own rows.';

CREATE INDEX IF NOT EXISTS gold_transactions_player_idx
    ON public.gold_transactions (player_id, created_at DESC);
-- A match pays each player at most once, even if the server retries.
CREATE UNIQUE INDEX IF NOT EXISTS gold_transactions_match_once_idx
    ON public.gold_transactions (player_id, ref) WHERE reason = 'match_reward';

-- -----------------------------------------------------------------------------
-- 8. Rename log (internal; no client access)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.username_changes (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    player_id    uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    old_username text,
    new_username text        NOT NULL,
    reason       text        NOT NULL CHECK (reason IN ('signup_adjusted', 'user_rename',
                                                        'policy_cleanup', 'admin')),
    changed_at   timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.username_changes IS
    'Mysteria 2.0: every username change (sign-up name adjusted to the rules, player rename, '
    'release clean-up). Internal: no client access. Deleted with the account.';
CREATE INDEX IF NOT EXISTS username_changes_player_idx
    ON public.username_changes (player_id, changed_at DESC);

-- New tables: RLS on, no client writes. Supabase's default privileges would give
-- anon/authenticated full rights on new tables, so they are revoked explicitly.
DO $t$
DECLARE
    t text;
    s text;
BEGIN
    FOREACH t IN ARRAY ARRAY['gold_transactions', 'username_changes'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
        EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
        s := pg_get_serial_sequence('public.' || t, 'id');
        IF s IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC, anon, authenticated', s);
            EXECUTE format('GRANT ALL ON SEQUENCE %s TO service_role', s);
        END IF;
    END LOOP;
END
$t$;

GRANT SELECT ON TABLE public.gold_transactions TO authenticated;
DROP POLICY IF EXISTS gold_transactions_own_read ON public.gold_transactions;
CREATE POLICY gold_transactions_own_read ON public.gold_transactions
    FOR SELECT TO authenticated USING (player_id = (SELECT auth.uid()));

-- -----------------------------------------------------------------------------
-- 6. _gold_change: the only writer of gold in the new code
-- -----------------------------------------------------------------------------
-- Adds p_delta (negative = spend) atomically: the check "enough gold" and the
-- change are one UPDATE, which locks the wallet row, so concurrent calls queue up
-- and re-check. Raises 'not_enough_gold' and changes nothing if the balance would
-- go below zero, 'gold_limit' if it would pass 2,147,483,647 (callers that pay
-- rewards cap the amount first, see record_match_result). A player without a
-- wallet gets an empty one first ('unknown_player' if the profile does not exist).
-- Writes one ledger row. Returns the new balance.
CREATE OR REPLACE FUNCTION public._gold_change(p_player uuid, p_delta integer, p_reason text,
                                               p_ref text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_balance integer;
BEGIN
    IF p_player IS NULL OR p_delta IS NULL OR p_reason IS NULL THEN
        RAISE EXCEPTION 'invalid_argument' USING ERRCODE = 'P0001',
            DETAIL = '_gold_change: player, delta and reason are required';
    END IF;

    -- Every profile gets a wallet at sign-up (create_player_currency_trigger); an
    -- account that somehow lost it gets an empty one instead of failing.
    IF NOT EXISTS (SELECT 1 FROM public.player_currency pc WHERE pc.player_id = p_player) THEN
        BEGIN
            INSERT INTO public.player_currency (player_id, gold_amount) VALUES (p_player, 0)
            ON CONFLICT (player_id) DO NOTHING;
        EXCEPTION WHEN foreign_key_violation THEN
            RAISE EXCEPTION 'unknown_player' USING ERRCODE = 'P0001';
        END;
    END IF;

    IF p_delta = 0 THEN
        SELECT pc.gold_amount INTO v_balance FROM public.player_currency pc WHERE pc.player_id = p_player;
        RETURN COALESCE(v_balance, 0);
    END IF;

    -- (computed in bigint: near the integer limit the check fails cleanly instead
    -- of raising "integer out of range")
    UPDATE public.player_currency pc
       SET gold_amount = (pc.gold_amount::bigint + p_delta)::integer
     WHERE pc.player_id = p_player
       AND pc.gold_amount::bigint + p_delta BETWEEN 0 AND 2147483647
    RETURNING pc.gold_amount INTO v_balance;

    IF NOT FOUND THEN
        SELECT pc.gold_amount INTO v_balance FROM public.player_currency pc WHERE pc.player_id = p_player;
        IF p_delta > 0 THEN
            RAISE EXCEPTION 'gold_limit' USING ERRCODE = 'P0001',
                DETAIL = format('balance %s cannot grow by %s', v_balance, p_delta);
        END IF;
        RAISE EXCEPTION 'not_enough_gold' USING ERRCODE = 'P0001',
            DETAIL = format('balance %s, needed %s', v_balance, -p_delta);
    END IF;

    INSERT INTO public.gold_transactions (player_id, delta, balance_after, reason, ref)
    VALUES (p_player, p_delta, v_balance, p_reason, p_ref);

    RETURN v_balance;
END;
$fn$;

-- -----------------------------------------------------------------------------
-- 5b. Ledger rows for gold that does not go through _gold_change
-- -----------------------------------------------------------------------------
-- (a) Sign-up: the existing trigger create_player_currency_trigger creates the
--     wallet with 500 gold; this trigger books that as 'signup'. It can never
--     block a registration.
CREATE OR REPLACE FUNCTION public.on_wallet_created_ledger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
    IF NEW.gold_amount > 0 THEN
        BEGIN
            INSERT INTO public.gold_transactions (player_id, delta, balance_after, reason, ref)
            VALUES (NEW.player_id, NEW.gold_amount, NEW.gold_amount, 'signup', NULL);
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'signup ledger row for % failed: % (%)', NEW.player_id, SQLERRM, SQLSTATE;
        END;
    END IF;
    RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS wallet_created_ledger_trigger ON public.player_currency;
CREATE TRIGGER wallet_created_ledger_trigger
    AFTER INSERT ON public.player_currency
    FOR EACH ROW EXECUTE FUNCTION public.on_wallet_created_ledger();

-- (b) A wallet for every profile (an account without one could otherwise not be
--     paid a match reward). Empty, so no ledger row is needed.
INSERT INTO public.player_currency (player_id, gold_amount)
SELECT p.id, 0 FROM public.profiles p
WHERE NOT EXISTS (SELECT 1 FROM public.player_currency pc WHERE pc.player_id = p.id)
ON CONFLICT (player_id) DO NOTHING;

-- (c) Opening balance: one row per existing wallet, so that from now on
--     "sum of the ledger = balance" for gold changed by the new functions.
--     Gold the OLD client/server still changes directly until the 2.0 release is
--     booked once as 'reconcile' by migration b20. Re-running adds nothing.
INSERT INTO public.gold_transactions (player_id, delta, balance_after, reason, ref)
SELECT pc.player_id, pc.gold_amount, pc.gold_amount, 'opening_balance', 'a10'
FROM public.player_currency pc
WHERE pc.gold_amount > 0
  AND NOT EXISTS (SELECT 1 FROM public.gold_transactions g WHERE g.player_id = pc.player_id);

-- -----------------------------------------------------------------------------
-- 7. Username rules
-- -----------------------------------------------------------------------------
-- Returns NULL when the name is allowed, otherwise a reason code:
-- required | too_short | too_long | invalid_characters | reserved.
-- (Uniqueness is checked separately because it needs the table.)
CREATE OR REPLACE FUNCTION public.username_problem(p_username text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $fn$
    SELECT CASE
        WHEN p_username IS NULL OR p_username = '' THEN 'required'
        WHEN char_length(p_username) < 3 THEN 'too_short'
        WHEN char_length(p_username) > 20 THEN 'too_long'
        WHEN p_username !~ '^[A-Za-z0-9][A-Za-z0-9_-]*$' THEN 'invalid_characters'
        -- (1) the WHOLE name, lower case without digits, "_" and "-", is a staff/system
        --     word or an AI opponent's name (game/ai/personalities.js): Admin1, Mod_2,
        --     A_I, Nyx-the-Seer, Sister_Maren are reserved; Badminton, Nyxie, Ai-Lin,
        --     Robot_Wars are not (a short word inside a longer name never counts).
        WHEN lower(regexp_replace(p_username, '[0-9_-]', '', 'g')) = ANY (ARRAY[
                 'admin', 'administrator', 'mod', 'moderator', 'mysteria', 'system', 'support',
                 'operator', 'staff', 'server', 'official', 'root', 'null', 'undefined', 'deleted',
                 'unknown', 'ai', 'bot', 'computer', 'ignis', 'maren', 'sistermaren', 'nyx',
                 'nyxtheseer', 'borin', 'borinstonewall', 'ragna', 'ragnaironfist', 'eira', 'eirafrost'])
            THEN 'reserved'
        -- (2) the first part (before the first "_" or "-", digits ignored) is one of the
        --     staff words: Admin_Bob, Admin1-Bob, Mysteria_Team, Official-News.
        WHEN lower(regexp_replace(p_username, '[0-9]', '', 'g'))
             ~ '^(admin|administrator|moderator|mysteria|official)[_-]' THEN 'reserved'
        ELSE NULL
    END
$fn$;
COMMENT ON FUNCTION public.username_problem(text) IS
    'Mysteria 2.0 username rules: NULL = allowed, else required|too_short|too_long|'
    'invalid_characters|reserved. Uniqueness (ignoring case) is checked separately.';

-- Turns any text into something close that follows the character rules:
-- Latin letters lose their accents (Czech, Slovak, Polish, Hungarian, Romanian,
-- Turkish, Nordic, German, French, Spanish, Portuguese...: Łukasz -> Lukasz,
-- Ørjan -> Orjan, Straße -> Strasse, Æsir -> AEsir), spaces and dots become "_",
-- everything else disappears, no "_"/"-" at either end. May still be too short
-- or reserved (the caller adds a suffix or falls back to "player").
CREATE OR REPLACE FUNCTION public._sanitize_username(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $fn$
    SELECT regexp_replace(
             left(
               regexp_replace(
                 regexp_replace(
                   regexp_replace(
                     translate(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(COALESCE(p_raw, ''), 'ß', 'ss'), 'ẞ', 'SS'), 'æ', 'ae'), 'Æ', 'AE'), 'œ', 'oe'), 'Œ', 'OE'), 'þ', 'th'), 'Þ', 'Th'), 'ĳ', 'ij'), 'Ĳ', 'IJ'), 'ŋ', 'ng'), 'Ŋ', 'Ng'), 'ŉ', 'n'),
                               'ÀÁÂÃÄÅÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝàáâãäåçèéêëìíîïðñòóôõöøùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĐđĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦħĨĩĪīĬĭĮįİıĴĵĶķĸĹĺĻļĽľĿŀŁłŃńŅņŇňŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŦŧŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžſȘșȚț .',
                               'AAAAAACEEEEIIIIDNOOOOOOUUUUYaaaaaaceeeeiiiidnoooooouuuuyyAaAaAaCcCcCcCcDdDdEeEeEeEeEeGgGgGgGgHhHhIiIiIiIiIiJjKkkLlLlLlLlLlNnNnNnOoOoOoRrRrRrSsSsSsSsTtTtTtUuUuUuUuUuUuWwYyYZzZzZzsSsTt__'),
                     '[^A-Za-z0-9_-]', '', 'g'),
                   '^[_-]+', ''),
                 '[_-]{2,}', '_', 'g'),
               20),
             '[_-]+$', '')
$fn$;

-- Picks the username for a new profile: the requested one if it follows the rules
-- and is free (ignoring case); otherwise the closest allowed name with a numeric
-- suffix; as a last resort player_<12 hex>. Never raises for bad input.
CREATE OR REPLACE FUNCTION public._pick_username(p_requested text, p_user uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_base text;
    v_try  text;
BEGIN
    IF public.username_problem(p_requested) IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.profiles p
                       WHERE lower(p.username) = lower(p_requested) AND p.id IS DISTINCT FROM p_user) THEN
        RETURN p_requested;
    END IF;

    v_base := public._sanitize_username(p_requested);
    IF v_base = '' OR public.username_problem(v_base) = 'reserved' THEN
        v_base := 'player';
    END IF;

    -- (a base that is too short, e.g. "Al", becomes long enough with the suffix)
    IF public.username_problem(v_base) IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.profiles p
                       WHERE lower(p.username) = lower(v_base) AND p.id IS DISTINCT FROM p_user) THEN
        RETURN v_base;
    END IF;

    FOR i IN 1..50 LOOP
        v_try := left(v_base, 15) || '_' || (1000 + floor(random() * 9000))::int::text;
        IF public.username_problem(v_try) IS NULL
           AND NOT EXISTS (SELECT 1 FROM public.profiles p
                           WHERE lower(p.username) = lower(v_try) AND p.id IS DISTINCT FROM p_user) THEN
            RETURN v_try;
        END IF;
    END LOOP;

    RETURN 'player_' || left(replace(p_user::text, '-', ''), 12);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- The signed-in caller, or the error every client RPC returns without a session
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._require_uid()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $fn$
DECLARE
    v_uid uuid := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'not_signed_in' USING ERRCODE = '42501',
            DETAIL = 'This action needs a signed-in player.';
    END IF;
    RETURN v_uid;
END;
$fn$;

-- -----------------------------------------------------------------------------
-- Function privileges: internal helpers are callable by nobody through the API.
-- (Supabase's default privileges would let anon/authenticated execute them.)
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._gold_change(uuid, integer, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._sanitize_username(text)                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._pick_username(text, uuid)               FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._require_uid()                           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.on_wallet_created_ledger()               FROM PUBLIC, anon, authenticated, service_role;
-- The rule check itself is a pure function; the 2.0 client may use it for messages.
REVOKE ALL ON FUNCTION public.username_problem(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.username_problem(text) TO anon, authenticated, service_role;

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
-- Every row must show ok = true.
SELECT 'legacy trigger functions have a pinned search_path' AS "check",
       bool_and(COALESCE(array_to_string(p.proconfig, ','), '') LIKE '%search_path=%') AS ok,
       string_agg(p.proname, ', ') FILTER (WHERE COALESCE(array_to_string(p.proconfig, ','), '') NOT LIKE '%search_path=%') AS detail
FROM pg_proc p
WHERE p.oid IN ('public.add_starter_cards()'::regprocedure, 'public.create_player_currency()'::regprocedure,
                'public.check_active_decks()'::regprocedure, 'public.check_deck_size()'::regprocedure,
                'public.update_updated_at_column()'::regprocedure)
UNION ALL
SELECT 'profiles.draws exists',
       EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'draws'), NULL
UNION ALL
SELECT 'gold >= 0 constraint validated',
       EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'player_currency_gold_non_negative' AND convalidated), NULL
UNION ALL
SELECT 'new tables: RLS on, no client write privilege',
       bool_and(c.relrowsecurity
                AND NOT has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')
                AND NOT has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')
                AND NOT has_table_privilege('anon', c.oid, 'SELECT')),
       NULL
FROM pg_class c WHERE c.oid IN ('public.gold_transactions'::regclass, 'public.username_changes'::regclass)
UNION ALL
SELECT 'internal helpers not executable by anon/authenticated',
       NOT has_function_privilege('anon', 'public._gold_change(uuid,integer,text,text)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public._gold_change(uuid,integer,text,text)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public._pick_username(text,uuid)', 'EXECUTE'), NULL
UNION ALL
SELECT 'every wallet with gold has an opening/sign-up ledger row',
       NOT EXISTS (SELECT 1 FROM public.player_currency pc
                   WHERE pc.gold_amount > 0
                     AND NOT EXISTS (SELECT 1 FROM public.gold_transactions g WHERE g.player_id = pc.player_id)),
       NULL
UNION ALL
SELECT 'every profile has a wallet',
       NOT EXISTS (SELECT 1 FROM public.profiles p
                   WHERE NOT EXISTS (SELECT 1 FROM public.player_currency pc WHERE pc.player_id = p.id)), NULL
UNION ALL
SELECT 'username rules sample',
       public.username_problem('Merlin') IS NULL AND public.username_problem('ab') = 'too_short'
       AND public.username_problem('<b>x</b>') = 'invalid_characters'
       AND public.username_problem('Ignis') = 'reserved' AND public.username_problem('Admin1') = 'reserved'
       AND public.username_problem('Badminton') IS NULL AND public.username_problem('Ai-Lin') IS NULL
       AND public._sanitize_username('Łukasz Øster-Straße') = 'Lukasz_Oster-Strasse', NULL
UNION ALL
SELECT 'existing usernames breaking the 2.0 rules (renamed by b10 at release; info only)',
       true,
       (SELECT count(*)::text FROM public.profiles p
        WHERE public.username_problem(p.username) IS NOT NULL
           OR EXISTS (SELECT 1 FROM public.profiles q
                      WHERE lower(q.username) = lower(p.username) AND q.id <> p.id));


-- =============================================================================
-- ROLLBACK (commented; only if something unexpected broke)
-- =============================================================================
-- BEGIN;
-- DROP TRIGGER IF EXISTS wallet_created_ledger_trigger ON public.player_currency;
-- DROP FUNCTION IF EXISTS public.on_wallet_created_ledger();
-- DROP FUNCTION IF EXISTS public._require_uid();
-- DROP FUNCTION IF EXISTS public._pick_username(text, uuid);
-- DROP FUNCTION IF EXISTS public._sanitize_username(text);
-- DROP FUNCTION IF EXISTS public.username_problem(text);   -- fails if b10 already uses it in a CHECK
-- DROP FUNCTION IF EXISTS public._gold_change(uuid, integer, text, text);
-- DROP TABLE IF EXISTS public.username_changes;
-- DROP TABLE IF EXISTS public.gold_transactions;
-- ALTER TABLE public.player_currency DROP CONSTRAINT IF EXISTS player_currency_gold_non_negative;
-- ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_draws_non_negative;
-- ALTER TABLE public.profiles DROP COLUMN IF EXISTS draws;
-- ALTER FUNCTION public.add_starter_cards()                       RESET search_path;
-- ALTER FUNCTION public.create_player_currency()                  RESET search_path;
-- ALTER FUNCTION public.check_active_decks()                      RESET search_path;
-- ALTER FUNCTION public.check_deck_size()                         RESET search_path;
-- ALTER FUNCTION public.update_updated_at_column()                RESET search_path;
-- ALTER FUNCTION public.award_challenge_completion(uuid, integer) RESET search_path;
-- ALTER FUNCTION public.get_player_challenges(uuid)               RESET search_path;
-- COMMIT;
-- (Later files depend on this one: roll them back first, in reverse order.
--  Empty wallets created for accounts without one are kept; they are harmless.)
