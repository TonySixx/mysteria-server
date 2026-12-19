-- =============================================================================
-- Mysteria 2.0 — migration b10 — AT THE 2.0 RELEASE — username rules
-- =============================================================================
-- WHEN TO APPLY
--   Only in the 2.0 release window: after the 2.0 client and server are live,
--   together with b20 (b10 first). NOT before: the old client lets players
--   register names with spaces or other characters, and after this file such a
--   registration would fail.
--
-- WHAT THIS FILE DOES (plain language)
--   1. Renames the existing usernames that break the 2.0 rules (3-20 characters,
--      letters A-Z, digits, "_" and "-", starting with a letter or digit, not a
--      reserved name such as "admin" or an AI opponent's name) and the names that
--      differ from an older player's name only in upper/lower case (the older
--      account keeps its name). The new name stays as close to the old one as
--      possible: accents are removed ("Tomáš" -> "Tomas"), spaces become "_",
--      other characters are dropped, and a number is added when needed
--      ("Al" -> "Al_4821"). Every rename is logged in username_changes, so the
--      affected players can be told; they can pick another name once with
--      set_username.
--   2. From then on the database itself refuses names that break the rules and
--      names that differ from an existing one only in case.
--   3. Removes the duplicate username constraint/index of the old schema
--      (unique_username, idx_profiles_username); profiles_username_key stays.
--
-- IF SOMETHING FAILS
--   One transaction: an error changes nothing. If it stops with "canceling
--   statement due to lock timeout", nothing changed (a game session was using the
--   profiles table for a moment) - run it again a minute later.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
    IF to_regprocedure('public._pick_username(text,uuid)') IS NULL THEN
        RAISE EXCEPTION 'b10: apply the a-migrations (a10..a60) first';
    END IF;
END
$pre$;

-- Nobody registers or renames while this runs.
LOCK TABLE public.profiles IN SHARE ROW EXCLUSIVE MODE;

-- -----------------------------------------------------------------------------
-- 1. Rename violators (oldest account first, so it keeps a contested name)
-- -----------------------------------------------------------------------------
DO $rename$
DECLARE
    r       record;
    v_new   text;
    v_count integer := 0;
BEGIN
    FOR r IN
        SELECT p.id, p.username
        FROM public.profiles p
        WHERE public.username_problem(p.username) IS NOT NULL
           OR EXISTS (SELECT 1 FROM public.profiles q
                      WHERE lower(q.username) = lower(p.username)
                        AND (q.created_at, q.id) < (p.created_at, p.id))
        ORDER BY p.created_at, p.id
    LOOP
        v_new := public._pick_username(r.username, r.id);
        IF v_new IS DISTINCT FROM r.username THEN
            UPDATE public.profiles SET username = v_new WHERE id = r.id;
            INSERT INTO public.username_changes (player_id, old_username, new_username, reason)
            VALUES (r.id, r.username, v_new, 'policy_cleanup');
            v_count := v_count + 1;
        END IF;
    END LOOP;
    RAISE NOTICE 'b10: % username(s) renamed (see public.username_changes, reason policy_cleanup)', v_count;
END
$rename$;

-- -----------------------------------------------------------------------------
-- 2. Enforce the rules in the database
-- -----------------------------------------------------------------------------
DO $c$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_username_rules') THEN
        ALTER TABLE public.profiles
            ADD CONSTRAINT profiles_username_rules CHECK (public.username_problem(username) IS NULL);
    END IF;
END
$c$;
CREATE UNIQUE INDEX IF NOT EXISTS profiles_username_lower_idx ON public.profiles (lower(username));

-- -----------------------------------------------------------------------------
-- 3. Old duplicates
-- -----------------------------------------------------------------------------
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS unique_username;
DROP INDEX IF EXISTS public.idx_profiles_username;

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
SELECT 'no username breaks the 2.0 rules' AS "check",
       NOT EXISTS (SELECT 1 FROM public.profiles WHERE public.username_problem(username) IS NOT NULL) AS ok,
       NULL AS detail
UNION ALL
SELECT 'usernames unique ignoring case',
       NOT EXISTS (SELECT lower(username) FROM public.profiles GROUP BY 1 HAVING count(*) > 1), NULL
UNION ALL
SELECT 'rule constraint and case-insensitive unique index exist',
       EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_username_rules' AND convalidated)
       AND to_regclass('public.profiles_username_lower_idx') IS NOT NULL, NULL
UNION ALL
SELECT 'players renamed by the release clean-up (info; tell them in game)', true,
       (SELECT count(*)::text FROM public.username_changes WHERE reason = 'policy_cleanup');

-- The owner can list the renames (contains usernames; do not paste publicly):
--   SELECT old_username, new_username, changed_at FROM public.username_changes
--   WHERE reason = 'policy_cleanup' ORDER BY changed_at;


-- =============================================================================
-- ROLLBACK (commented). Restores the old constraints; renamed players keep
-- their new names unless you also run the commented UPDATE.
-- =============================================================================
-- BEGIN;
-- ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_username_rules;
-- DROP INDEX IF EXISTS public.profiles_username_lower_idx;
-- ALTER TABLE public.profiles ADD CONSTRAINT unique_username UNIQUE (username);
-- CREATE INDEX IF NOT EXISTS idx_profiles_username ON public.profiles USING btree (username);
-- -- UPDATE public.profiles p SET username = c.old_username
-- --   FROM public.username_changes c
-- --  WHERE c.player_id = p.id AND c.reason = 'policy_cleanup' AND p.username = c.new_username;
-- COMMIT;
