-- =============================================================================
-- Local test only: the parts of a Supabase project the migrations rely on.
-- Run as the container superuser (supabase_admin) on an empty postgres:15.8 database,
-- BEFORE db/mysteria_backup.sql. Never run this against Supabase.
-- =============================================================================
-- Emulated (as reported for production by remake-design/sql/00_verify_live_schema.sql):
--   * roles anon, authenticated, service_role (BYPASSRLS), authenticator,
--     supabase_auth_admin; "postgres" is NOT a superuser (it is the SQL editor role
--     and owns everything in public)
--   * schema auth with auth.users (owned by supabase_auth_admin, postgres has all
--     privileges) and auth.uid() / auth.role() / auth.jwt() reading request.jwt.claims
--   * schema extensions with uuid-ossp and pgcrypto
--   * default privileges of postgres and supabase_admin in public: ALL on tables,
--     sequences and functions to anon, authenticated, service_role
-- =============================================================================

CREATE ROLE anon          NOLOGIN NOINHERIT;
CREATE ROLE authenticated NOLOGIN NOINHERIT;
CREATE ROLE service_role  NOLOGIN NOINHERIT BYPASSRLS;
CREATE ROLE authenticator LOGIN NOINHERIT;
GRANT anon, authenticated, service_role TO authenticator;
CREATE ROLE supabase_auth_admin LOGIN NOINHERIT CREATEROLE;
CREATE ROLE postgres LOGIN CREATEROLE CREATEDB BYPASSRLS;
GRANT anon, authenticated, service_role TO postgres;

GRANT ALL ON DATABASE postgres TO postgres;
GRANT USAGE, CREATE ON SCHEMA public TO postgres;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO postgres, anon, authenticated, service_role;
CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION pgcrypto    WITH SCHEMA extensions;

CREATE SCHEMA auth AUTHORIZATION supabase_auth_admin;
GRANT USAGE ON SCHEMA auth TO postgres, anon, authenticated, service_role;

CREATE TABLE auth.users (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email              text UNIQUE,
    raw_user_meta_data jsonb,
    raw_app_meta_data  jsonb,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    email_confirmed_at timestamptz DEFAULT now(),
    last_sign_in_at    timestamptz
);
ALTER TABLE auth.users OWNER TO supabase_auth_admin;
GRANT ALL ON TABLE auth.users TO postgres;

CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT nullif(COALESCE(current_setting('request.jwt.claim.sub', true),
                           nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'), '')::uuid
$$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
    SELECT nullif(COALESCE(current_setting('request.jwt.claim.role', true),
                           nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'), '')::text
$$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT COALESCE(nullif(current_setting('request.jwt.claim', true), ''),
                    nullif(current_setting('request.jwt.claims', true), ''))::jsonb
$$;
ALTER FUNCTION auth.uid()  OWNER TO supabase_auth_admin;
ALTER FUNCTION auth.role() OWNER TO supabase_auth_admin;
ALTER FUNCTION auth.jwt()  OWNER TO supabase_auth_admin;
GRANT EXECUTE ON FUNCTION auth.uid(), auth.role(), auth.jwt() TO PUBLIC;

-- Supabase default privileges in public (DEFACL in the live report)
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES    TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Test helpers (schema "test"; local only)
-- -----------------------------------------------------------------------------
SET check_function_bodies = off;   -- helpers refer to tables the dump creates later
CREATE SCHEMA test;
GRANT USAGE ON SCHEMA test TO PUBLIC;

CREATE TABLE test.results (
    id     serial PRIMARY KEY,
    stage  text,
    name   text NOT NULL,
    ok     boolean NOT NULL,
    detail text
);
CREATE TABLE test.users (name text PRIMARY KEY, id uuid NOT NULL UNIQUE);
CREATE TABLE test.kv (k text PRIMARY KEY, v jsonb);
GRANT ALL ON test.results, test.users, test.kv TO PUBLIC;
GRANT ALL ON SEQUENCE test.results_id_seq TO PUBLIC;

-- current stage label for the report
CREATE FUNCTION test.stage(p text) RETURNS void LANGUAGE sql AS $$
    INSERT INTO test.kv (k, v) VALUES ('stage', to_jsonb(p)) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v
$$;

CREATE FUNCTION test.check(p_name text, p_ok boolean, p_detail text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO test.results (stage, name, ok, detail)
    VALUES ((SELECT v #>> '{}' FROM test.kv WHERE k = 'stage'), p_name, COALESCE(p_ok, false), p_detail);
    RAISE NOTICE '% % %', CASE WHEN COALESCE(p_ok, false) THEN 'PASS' ELSE 'FAIL' END, p_name,
        CASE WHEN p_detail IS NULL THEN '' ELSE ' [' || p_detail || ']' END;
    RETURN COALESCE(p_ok, false);
END
$$;

-- Runs p_sql as the current role; passes if it raises an error whose message or
-- SQLSTATE contains p_expect.
CREATE FUNCTION test.raises(p_name text, p_sql text, p_expect text) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v_msg text;
    v_state text;
BEGIN
    BEGIN
        EXECUTE p_sql;
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT, v_state = RETURNED_SQLSTATE;
        RETURN test.check(p_name, position(p_expect IN v_msg) > 0 OR v_state = p_expect,
                          'error ' || v_state || ': ' || v_msg);
    END;
    RETURN test.check(p_name, false, 'no error raised');
END
$$;

-- Runs p_sql; passes if it does NOT raise.
CREATE FUNCTION test.works(p_name text, p_sql text) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v_msg text;
    v_state text;
BEGIN
    EXECUTE p_sql;
    RETURN test.check(p_name, true);
EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT, v_state = RETURNED_SQLSTATE;
    RETURN test.check(p_name, false, 'error ' || v_state || ': ' || v_msg);
END
$$;

CREATE FUNCTION test.u(p_name text) RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT id FROM test.users WHERE name = p_name
$$;

-- "Log in" as a test user for the following statements (combine with SET ROLE).
CREATE FUNCTION test.login(p_name text) RETURNS void LANGUAGE sql AS $$
    SELECT set_config('request.jwt.claims',
                      json_build_object('sub', test.u(p_name), 'role', 'authenticated')::text, false);
$$;
CREATE FUNCTION test.logout() RETURNS void LANGUAGE sql AS $$
    SELECT set_config('request.jwt.claims', '', false);
$$;

-- Creates a login the way the auth service does (no profile; triggers decide).
CREATE FUNCTION test.new_login(p_name text, p_meta jsonb, p_created timestamptz DEFAULT now()) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
    v_id uuid := gen_random_uuid();
BEGIN
    INSERT INTO test.users (name, id) VALUES (p_name, v_id);
    INSERT INTO auth.users (id, email, raw_user_meta_data, created_at)
    VALUES (v_id, lower(regexp_replace(p_name, '[^A-Za-z0-9]', '', 'g')) || '_' || left(v_id::text, 8) || '@test.local',
            p_meta, p_created);
    RETURN v_id;
END
$$;

CREATE FUNCTION test.put(p_k text, p_v jsonb) RETURNS jsonb LANGUAGE sql AS $$
    INSERT INTO test.kv (k, v) VALUES (p_k, p_v) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v RETURNING v
$$;
CREATE FUNCTION test.get(p_k text) RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT v FROM test.kv WHERE k = p_k
$$;

-- A sign-up from the 2.0 client: username + acceptance in the user metadata.
CREATE FUNCTION test.signup20(p_name text, p_username text DEFAULT NULL, p_age_confirmed boolean DEFAULT true)
RETURNS uuid LANGUAGE sql AS $$
    SELECT test.new_login(p_name, jsonb_build_object(
        'username', COALESCE(p_username, p_name),
        'legal', jsonb_build_object('terms_version', '1.0', 'privacy_version', '1.0',
                                    'age_confirmed', p_age_confirmed, 'accepted_at', now(),
                                    'source', 'registration'),
        'privacy_version_seen', '1.0'));
$$;

-- record_match_result with test names (run as service_role or superuser)
CREATE FUNCTION test.match(p_game text, p_mode text, p_p1 text, p_p2 text, p_outcome text,
                           p_reason text DEFAULT 'heroDefeated', p_turns int DEFAULT 10,
                           p_difficulty text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
    RETURN public.record_match_result(p_game, p_mode, test.u(p_p1), test.u(p_p2), p_outcome, p_reason,
                                      p_turns, 300, p_difficulty, '[]'::jsonb, '[]'::jsonb);
END
$$;

CREATE FUNCTION test.gold(p_name text) RETURNS integer LANGUAGE sql STABLE AS $$
    SELECT gold_amount FROM public.player_currency WHERE player_id = test.u(p_name)
$$;  -- (public.player_currency exists once the dump is loaded; SQL bodies are checked lazily below)

-- "A day later": moves a player's recorded matches 25 hours into the past, so the
-- rolling 24-hour anti-abuse windows (pair cap, AI cap) no longer see them.
CREATE FUNCTION test.age_matches(p_name text) RETURNS void LANGUAGE sql AS $$
    UPDATE public.match_results SET created_at = created_at - interval '25 hours'
     WHERE test.u(p_name) IN (player1_id, player2_id)
$$;

-- One side of a match summary as "rewardBlockedReason/countsForStats/countsForRewards/rankDelta/gold"
CREATE FUNCTION test.side(p_summary jsonb, p_side text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT concat_ws('/', COALESCE(p_summary #>> ARRAY[p_side, 'rewardBlockedReason'], '-'),
                     p_summary #>> ARRAY[p_side, 'countsForStats'], p_summary #>> ARRAY[p_side, 'countsForRewards'],
                     p_summary #>> ARRAY[p_side, 'rankDelta'], p_summary #>> ARRAY[p_side, 'gold'])
$$;

-- A player's record as "rank/total/wins/losses/draws"
CREATE FUNCTION test.record(p_name text) RETURNS text LANGUAGE sql STABLE AS $$
    SELECT concat_ws('/', rank, total_games, wins, losses, draws) FROM public.profiles WHERE id = test.u(p_name)
$$;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA test TO PUBLIC;
