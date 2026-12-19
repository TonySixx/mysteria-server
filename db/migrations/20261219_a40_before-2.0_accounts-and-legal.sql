-- =============================================================================
-- Mysteria 2.0 — migration a40 — BEFORE 2.0 — accounts, sign-up and legal acceptance
-- =============================================================================
-- WHEN TO APPLY
--   After a30, any time before 2.0.
--
-- WHAT THIS FILE DOES (plain language)
--   1. legal_documents: which Terms of Service / Privacy Policy versions exist and
--      which are current (Terms 1.0, Privacy 1.0). To publish new Terms later, add
--      a row and mark it current: every player is then asked to accept again.
--   2. legal_acceptances: one row each time a player accepts (versions, the
--      "I am at least 15" confirmation, where it happened, and the SERVER time).
--      Players can read their own rows; nobody can change or delete them through
--      the API. The 2.0 game server refuses to start a match until the current
--      Terms are accepted. (The client also keeps a copy in the login's user
--      metadata, as the owner asked; the database row is the authoritative one,
--      because user metadata can be edited by the user at any time.)
--   3. A trigger on new logins (auth.users): when the 2.0 client registers, it
--      sends the username and the acceptance with the sign-up; the trigger creates
--      the profile and records the acceptance immediately. Sign-ups from the OLD
--      client (no acceptance in the request) are left alone: the old client still
--      creates its profile with create_profile, exactly as today. The trigger can
--      never block a sign-up. If the Supabase project does not allow a trigger on
--      auth.users, the file continues without it (the 2.0 client's
--      ensure_my_profile call then does the same job at first login).
--   4. Client functions for the 2.0 client:
--        ensure_my_profile()            first call after every sign-in: creates the
--                                       profile if it is missing, mirrors the
--                                       acceptance from the login metadata, returns
--                                       the account (profile, gold, legal status)
--        accept_terms(terms, privacy, age_confirmed)
--        check_username(name)           for the registration form (also anonymous)
--        set_username(name)             once every 30 days
--
-- WHAT THE OLD CLIENT / 1.x SERVER NOTICE
--   Nothing. Old sign-ups run exactly as today.
--
-- IF SOMETHING FAILS
--   One transaction: an error changes nothing. If it stops with "canceling
--   statement due to lock timeout", nothing changed - run it again a minute later.
--   A WARNING "no permission for a trigger on auth.users" is not a failure: the
--   file completes and ensure_my_profile does that job (see point 3).
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- 1. Legal document versions
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.legal_documents (
    document     text        NOT NULL CHECK (document IN ('terms', 'privacy')),
    version      text        NOT NULL CHECK (version ~ '^[0-9]+(\.[0-9]+)*$'),
    published_at timestamptz NOT NULL DEFAULT now(),
    is_current   boolean     NOT NULL DEFAULT false,
    PRIMARY KEY (document, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS legal_documents_one_current_idx
    ON public.legal_documents (document) WHERE is_current;
COMMENT ON TABLE public.legal_documents IS
    'Mysteria 2.0: published Terms / Privacy Policy versions. Exactly one current per document. '
    'A new current terms version makes every player accept again.';

INSERT INTO public.legal_documents (document, version, is_current)
SELECT d, '1.0', true FROM unnest(ARRAY['terms', 'privacy']) AS d
WHERE NOT EXISTS (SELECT 1 FROM public.legal_documents x WHERE x.document = d);

-- -----------------------------------------------------------------------------
-- 2. Acceptance records
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.legal_acceptances (
    id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id         uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    terms_version   text        NOT NULL,
    privacy_version text        NOT NULL,
    age_confirmed   boolean     NOT NULL CHECK (age_confirmed),
    source          text        NOT NULL CHECK (source IN ('registration', 'login_prompt')),
    accepted_at     timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.legal_acceptances IS
    'Mysteria 2.0: append-only record of Terms/Privacy acceptance, with server time. '
    'Written only by database functions; deleted with the account.';
CREATE INDEX IF NOT EXISTS legal_acceptances_user_idx ON public.legal_acceptances (user_id, accepted_at DESC);

DO $t$
DECLARE
    t text;
    s text;
BEGIN
    FOREACH t IN ARRAY ARRAY['legal_documents', 'legal_acceptances'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
        EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    END LOOP;
    s := pg_get_serial_sequence('public.legal_acceptances', 'id');
    EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC, anon, authenticated', s);
    EXECUTE format('GRANT ALL ON SEQUENCE %s TO service_role', s);
END
$t$;

GRANT SELECT ON TABLE public.legal_documents TO anon, authenticated;
DROP POLICY IF EXISTS legal_documents_read_all ON public.legal_documents;
CREATE POLICY legal_documents_read_all ON public.legal_documents FOR SELECT TO anon, authenticated USING (true);

GRANT SELECT ON TABLE public.legal_acceptances TO authenticated;
DROP POLICY IF EXISTS legal_acceptances_own_read ON public.legal_acceptances;
CREATE POLICY legal_acceptances_own_read ON public.legal_acceptances
    FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));

-- -----------------------------------------------------------------------------
-- Internal helpers
-- -----------------------------------------------------------------------------
-- Legal status of one player as JSON:
-- { accepted, termsVersion, privacyVersion, acceptedAt,
--   currentTermsVersion, currentPrivacyVersion, needsAcceptance }
CREATE OR REPLACE FUNCTION public._legal_status(p_user uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_terms   text;
    v_privacy text;
    v_last    public.legal_acceptances%ROWTYPE;
    v_ok      boolean;
BEGIN
    SELECT version INTO v_terms   FROM public.legal_documents WHERE document = 'terms'   AND is_current;
    SELECT version INTO v_privacy FROM public.legal_documents WHERE document = 'privacy' AND is_current;
    SELECT * INTO v_last FROM public.legal_acceptances la
     WHERE la.user_id = p_user ORDER BY la.accepted_at DESC, la.id DESC LIMIT 1;
    -- Only a new Terms version forces a new acceptance; a Privacy Policy update is a
    -- notice (registration-consent.md §3).
    v_ok := v_last.id IS NOT NULL AND v_last.terms_version = v_terms;
    RETURN jsonb_build_object(
        'accepted',              v_ok,
        'termsVersion',          v_last.terms_version,
        'privacyVersion',        v_last.privacy_version,
        'acceptedAt',            v_last.accepted_at,
        'currentTermsVersion',   v_terms,
        'currentPrivacyVersion', v_privacy,
        'needsAcceptance',       NOT v_ok);
END;
$fn$;

-- Records an acceptance if it is valid (current terms version, age confirmed) and
-- not already recorded for the same versions. Returns true if a row was written.
-- p_strict = true raises the client error codes; false just returns false.
CREATE OR REPLACE FUNCTION public._record_acceptance(p_user uuid, p_terms text, p_privacy text,
                                                     p_age boolean, p_source text, p_strict boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_terms   text;
    v_privacy text;
BEGIN
    SELECT version INTO v_terms   FROM public.legal_documents WHERE document = 'terms'   AND is_current;
    SELECT version INTO v_privacy FROM public.legal_documents WHERE document = 'privacy' AND is_current;

    IF p_terms IS DISTINCT FROM v_terms OR p_privacy IS DISTINCT FROM v_privacy THEN
        IF p_strict THEN
            RAISE EXCEPTION 'legal_version_mismatch' USING ERRCODE = 'P0001',
                DETAIL = format('current terms %s, privacy %s', v_terms, v_privacy);
        END IF;
        RETURN false;
    END IF;
    IF p_age IS NOT TRUE THEN
        IF p_strict THEN
            RAISE EXCEPTION 'age_not_confirmed' USING ERRCODE = 'P0001';
        END IF;
        RETURN false;
    END IF;
    IF p_source IS NULL OR p_source NOT IN ('registration', 'login_prompt') THEN
        p_source := 'login_prompt';
    END IF;

    IF EXISTS (SELECT 1 FROM public.legal_acceptances la
               WHERE la.user_id = p_user AND la.terms_version = p_terms AND la.privacy_version = p_privacy) THEN
        RETURN false;                                   -- already recorded
    END IF;

    INSERT INTO public.legal_acceptances (user_id, terms_version, privacy_version, age_confirmed, source)
    VALUES (p_user, p_terms, p_privacy, true, p_source);
    RETURN true;
END;
$fn$;

-- Creates the profile for a login if it has none. Username = the requested one if
-- it follows the 2.0 rules and is free, otherwise the closest free allowed name
-- (logged in username_changes as 'signup_adjusted'). Returns the profile id, or
-- NULL if the profile already existed. Never raises for a bad name.
CREATE OR REPLACE FUNCTION public._create_profile(p_user uuid, p_requested text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_name text;
BEGIN
    IF EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user) THEN
        RETURN NULL;
    END IF;

    FOR attempt IN 1..5 LOOP
        v_name := public._pick_username(CASE WHEN attempt = 1 THEN p_requested
                                             ELSE COALESCE(p_requested, 'player') || '_' || attempt END,
                                        p_user);
        BEGIN
            INSERT INTO public.profiles (id, username) VALUES (p_user, v_name);
            IF v_name IS DISTINCT FROM p_requested THEN
                INSERT INTO public.username_changes (player_id, old_username, new_username, reason)
                VALUES (p_user, p_requested, v_name, 'signup_adjusted');
            END IF;
            RETURN p_user;
        EXCEPTION WHEN unique_violation THEN
            -- either the same login was created concurrently (then we are done) or
            -- another player took the name a moment ago (then try another name)
            IF EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user) THEN
                RETURN NULL;
            END IF;
        END;
    END LOOP;

    RAISE EXCEPTION 'profile_create_failed' USING ERRCODE = 'P0001';
END;
$fn$;

-- The account as the 2.0 client needs it after sign-in.
CREATE OR REPLACE FUNCTION public._account_json(p_user uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
    SELECT jsonb_build_object(
        'profile', jsonb_build_object(
            'id', p.id, 'username', p.username, 'rank', p.rank,
            'totalGames', p.total_games, 'wins', p.wins, 'losses', p.losses, 'draws', p.draws,
            'heroId', p.hero_id, 'cardBackId', public._effective_card_back_id(p.id), 'createdAt', p.created_at),
        'gold', COALESCE((SELECT pc.gold_amount FROM public.player_currency pc WHERE pc.player_id = p.id), 0),
        'legal', public._legal_status(p.id))
    FROM public.profiles p
    WHERE p.id = p_user
$fn$;

-- -----------------------------------------------------------------------------
-- 3. New logins from the 2.0 client get their profile and acceptance at once
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_meta  jsonb := COALESCE(NEW.raw_user_meta_data, '{}'::jsonb);
    v_legal jsonb := v_meta -> 'legal';
BEGIN
    -- Old client: no acceptance in the sign-up request -> it calls create_profile.
    IF v_legal IS NULL OR jsonb_typeof(v_legal) <> 'object' THEN
        RETURN NULL;
    END IF;

    BEGIN
        PERFORM public._create_profile(NEW.id, v_meta ->> 'username');
    EXCEPTION WHEN OTHERS THEN
        -- Never block a sign-up; ensure_my_profile repairs it at first sign-in.
        RAISE WARNING 'handle_new_user: profile for % failed: % (%)', NEW.id, SQLERRM, SQLSTATE;
        RETURN NULL;
    END;
    BEGIN
        PERFORM public._record_acceptance(NEW.id, v_legal ->> 'terms_version', v_legal ->> 'privacy_version',
                                          COALESCE((v_legal -> 'age_confirmed') = 'true'::jsonb, false),
                                          'registration', false);
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'handle_new_user: acceptance for % failed: % (%)', NEW.id, SQLERRM, SQLSTATE;
    END;
    RETURN NULL;
END;
$fn$;

-- Created only if missing: dropping a trigger needs ownership of auth.users, which
-- the SQL editor role does not have; the function above is replaced in place instead.
DO $trg$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger
                   WHERE tgname = 'on_auth_user_created' AND tgrelid = 'auth.users'::regclass) THEN
        CREATE TRIGGER on_auth_user_created
            AFTER INSERT ON auth.users
            FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'a40: no permission for a trigger on auth.users; continuing without it '
                  '(ensure_my_profile creates profiles at first sign-in instead)';
END
$trg$;

-- -----------------------------------------------------------------------------
-- 4. Client functions
-- -----------------------------------------------------------------------------
-- ensure_my_profile() -> account
--   { profile: {...}, gold, legal: {...}, created: bool, usernameAdjusted: bool }
-- Idempotent; the 2.0 client calls it after every sign-in and session restore.
CREATE OR REPLACE FUNCTION public.ensure_my_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid     uuid := public._require_uid();
    v_meta    jsonb;
    v_legal   jsonb;
    v_created boolean := false;
    v_account jsonb;
BEGIN
    SELECT COALESCE(u.raw_user_meta_data, '{}'::jsonb) INTO v_meta FROM auth.users u WHERE u.id = v_uid;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'not_signed_in' USING ERRCODE = '42501', DETAIL = 'Login no longer exists.';
    END IF;

    v_created := public._create_profile(v_uid, v_meta ->> 'username') IS NOT NULL;

    -- Mirror an acceptance the client stored in the login metadata (registration or
    -- the login prompt). The database row gets the server time. Where it happened
    -- is decided here, never taken from the metadata (the user can edit it): an
    -- acceptance mirrored while this very call creates the profile belongs to the
    -- registration, any later one to the login prompt.
    v_legal := v_meta -> 'legal';
    IF jsonb_typeof(v_legal) = 'object' THEN
        PERFORM public._record_acceptance(v_uid, v_legal ->> 'terms_version', v_legal ->> 'privacy_version',
                                          COALESCE((v_legal -> 'age_confirmed') = 'true'::jsonb, false),
                                          CASE WHEN v_created THEN 'registration' ELSE 'login_prompt' END, false);
    END IF;

    v_account := public._account_json(v_uid);
    RETURN v_account || jsonb_build_object(
        'created', v_created,
        'usernameAdjusted', v_created AND (v_account #>> '{profile,username}') IS DISTINCT FROM (v_meta ->> 'username'));
END;
$fn$;

-- accept_terms(p_terms_version, p_privacy_version, p_age_confirmed) -> legal status
-- Errors: not_signed_in, profile_missing, legal_version_mismatch, age_not_confirmed
CREATE OR REPLACE FUNCTION public.accept_terms(p_terms_version text, p_privacy_version text,
                                               p_age_confirmed boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid uuid := public._require_uid();
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = v_uid) THEN
        RAISE EXCEPTION 'profile_missing' USING ERRCODE = 'P0001', HINT = 'Call ensure_my_profile first.';
    END IF;
    PERFORM public._record_acceptance(v_uid, p_terms_version, p_privacy_version, p_age_confirmed,
                                      'login_prompt', true);
    RETURN public._legal_status(v_uid);
END;
$fn$;

-- check_username(p_username) -> { username, available, problem }
-- problem: null | required | too_short | too_long | invalid_characters | reserved | taken
-- Callable without signing in (registration form). Says nothing else about the owner.
CREATE OR REPLACE FUNCTION public.check_username(p_username text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_problem text := public.username_problem(p_username);
BEGIN
    IF v_problem IS NULL AND EXISTS (SELECT 1 FROM public.profiles p
                                     WHERE lower(p.username) = lower(p_username)
                                       AND p.id IS DISTINCT FROM auth.uid()) THEN
        v_problem := 'taken';
    END IF;
    RETURN jsonb_build_object('username', p_username, 'available', v_problem IS NULL, 'problem', v_problem);
END;
$fn$;

-- set_username(p_username) -> { username }
-- Errors: not_signed_in, profile_missing, required|too_short|too_long|invalid_characters|reserved,
--         taken, rename_too_soon (one player rename per 30 days)
CREATE OR REPLACE FUNCTION public.set_username(p_username text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid     uuid := public._require_uid();
    v_old     text;
    v_problem text := public.username_problem(p_username);
    v_last    timestamptz;
BEGIN
    SELECT p.username INTO v_old FROM public.profiles p WHERE p.id = v_uid FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'profile_missing' USING ERRCODE = 'P0001';
    END IF;
    IF v_problem IS NOT NULL THEN
        RAISE EXCEPTION '%', v_problem USING ERRCODE = 'P0001';
    END IF;
    IF v_old = p_username THEN
        RETURN jsonb_build_object('username', v_old);
    END IF;

    SELECT max(c.changed_at) INTO v_last FROM public.username_changes c
     WHERE c.player_id = v_uid AND c.reason = 'user_rename';
    IF v_last > now() - interval '30 days' THEN
        RAISE EXCEPTION 'rename_too_soon' USING ERRCODE = 'P0001',
            DETAIL = format('next rename possible after %s', v_last + interval '30 days');
    END IF;

    IF EXISTS (SELECT 1 FROM public.profiles p WHERE lower(p.username) = lower(p_username) AND p.id <> v_uid) THEN
        RAISE EXCEPTION 'taken' USING ERRCODE = 'P0001';
    END IF;

    BEGIN
        UPDATE public.profiles SET username = p_username WHERE id = v_uid;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'taken' USING ERRCODE = 'P0001';
    END;
    INSERT INTO public.username_changes (player_id, old_username, new_username, reason)
    VALUES (v_uid, v_old, p_username, 'user_rename');

    RETURN jsonb_build_object('username', p_username);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._legal_status(uuid)                                    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._record_acceptance(uuid, text, text, boolean, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._create_profile(uuid, text)                            FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._account_json(uuid)                                    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.handle_new_user()                                      FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.ensure_my_profile()                                    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.accept_terms(text, text, boolean)                      FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.check_username(text)                                   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_username(text)                                     FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ensure_my_profile()               TO authenticated;
GRANT EXECUTE ON FUNCTION public.accept_terms(text, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.check_username(text)              TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_username(text)                TO authenticated;
-- The auth service inserts logins as supabase_auth_admin; the trigger function runs
-- as its owner (SECURITY DEFINER), so no extra grant is needed for it.

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
SELECT 'current legal versions: terms 1.0, privacy 1.0' AS "check",
       (SELECT string_agg(document || ' ' || version, ', ' ORDER BY document)
        FROM public.legal_documents WHERE is_current) = 'privacy 1.0, terms 1.0' AS ok,
       NULL AS detail
UNION ALL
SELECT 'sign-up trigger on auth.users (info; either way is fine)',
       true,
       CASE WHEN EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'on_auth_user_created'
                         AND tgrelid = 'auth.users'::regclass AND tgenabled <> 'D')
            THEN 'installed'
            ELSE 'NOT installed: ensure_my_profile creates the profile at the first 2.0 sign-in instead' END
UNION ALL
SELECT 'acceptances: own read only, no client writes',
       has_table_privilege('authenticated', 'public.legal_acceptances', 'SELECT')
       AND NOT has_table_privilege('authenticated', 'public.legal_acceptances', 'INSERT,UPDATE,DELETE,TRUNCATE')
       AND NOT has_table_privilege('anon', 'public.legal_acceptances', 'SELECT'), NULL
UNION ALL
SELECT 'RPC grants: ensure_my_profile/accept_terms/set_username authenticated, check_username also anon',
       has_function_privilege('authenticated', 'public.ensure_my_profile()', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.ensure_my_profile()', 'EXECUTE')
       AND has_function_privilege('anon', 'public.check_username(text)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.set_username(text)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public._create_profile(uuid,text)', 'EXECUTE'), NULL
UNION ALL
SELECT 'logins without a profile (info; repaired by ensure_my_profile at their next sign-in)', true,
       (SELECT count(*)::text FROM auth.users u WHERE NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = u.id))
UNION ALL
SELECT 'players who must accept the Terms at their first 2.0 sign-in (info)', true,
       (SELECT count(*)::text FROM public.profiles p
        WHERE NOT EXISTS (SELECT 1 FROM public.legal_acceptances la WHERE la.user_id = p.id));


-- =============================================================================
-- ROLLBACK (commented)
-- =============================================================================
-- Runs in the SQL editor as it is (role postgres). What it cannot undo, and why
-- that is harmless: the trigger on_auth_user_created on auth.users (if a40 could
-- create it) stays, because only the owner of auth.users (Supabase's auth
-- service) may drop a trigger there - "must be owner of relation users" for
-- postgres. Its function handle_new_user is therefore kept but turned into a
-- no-op: a sign-up then creates only the auth user, exactly as before a40, and
-- the 1.x client creates the profile itself (create_profile).
-- BEGIN;
-- SET LOCAL lock_timeout = '5s';
-- CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
--   LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$ BEGIN RETURN NEW; END $f$;
-- DROP FUNCTION IF EXISTS public.set_username(text);
-- DROP FUNCTION IF EXISTS public.check_username(text);
-- DROP FUNCTION IF EXISTS public.accept_terms(text, text, boolean);
-- DROP FUNCTION IF EXISTS public.ensure_my_profile();
-- DROP FUNCTION IF EXISTS public._account_json(uuid);
-- DROP FUNCTION IF EXISTS public._create_profile(uuid, text);
-- DROP FUNCTION IF EXISTS public._record_acceptance(uuid, text, text, boolean, text, boolean);
-- DROP FUNCTION IF EXISTS public._legal_status(uuid);
-- DROP TABLE IF EXISTS public.legal_acceptances;   -- deletes the acceptance records
-- DROP TABLE IF EXISTS public.legal_documents;
-- COMMIT;
