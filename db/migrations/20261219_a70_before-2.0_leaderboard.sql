-- =============================================================================
-- Mysteria 2.0 — migration a70 — BEFORE 2.0 — leaderboard view
-- =============================================================================
-- WHEN TO APPLY
--   After a10..a60 (needs profiles.draws from a10 and profiles.card_back_id from
--   a30), any time before the 2.0 client goes live. Read-only: it changes no data
--   and the 1.x client does not use it. Works before and after b20.
--   If it stops with "lock timeout", nothing changed: run it again a minute later.
--
-- WHAT THIS FILE DOES (plain language)
--   Creates the read-only view public.leaderboard for the 2.0 client's leaderboard:
--   only public profile fields, the win rate (wins / total games, as a fraction
--   0..1, shown only from 10 games on), and a fixed position for each of the three
--   sort orders, so equal values always come out in the same order.
--   The view runs with the caller's rights (security_invoker): it shows exactly the
--   profile rows the caller may read anyway.
--
-- COLUMNS
--   id uuid, username text, rank integer, wins integer, losses integer,
--   draws integer, total_games integer, hero_id integer, card_back_id smallint,
--   win_rate numeric (4 decimals; NULL below 10 games),
--   rank_position bigint      rank desc, wins desc, total_games asc, id
--   wins_position bigint      wins desc, rank desc, total_games asc, id
--   win_rate_position bigint  win_rate desc, total_games desc, rank desc, id
--                             (NULL when win_rate is NULL)
--
-- CLIENT USE (supabase-js), top 100:
--   .from('leaderboard').select('*').order('rank_position').limit(100)
--   .from('leaderboard').select('*').order('wins_position').limit(100)
--   .from('leaderboard').select('*').not('win_rate', 'is', null).order('win_rate_position').limit(100)
--
-- Changing the 10-game threshold: edit MIN_GAMES (two places below) and run the
-- file again.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $pre$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'draws')
       OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'card_back_id') THEN
        RAISE EXCEPTION 'a70: apply a10..a60 first (profiles.draws and profiles.card_back_id are missing)';
    END IF;
END
$pre$;

-- DROP + CREATE (not CREATE OR REPLACE) so a re-run may also change column types.
DROP VIEW IF EXISTS public.leaderboard;

CREATE VIEW public.leaderboard
WITH (security_invoker = true, security_barrier = true) AS
WITH base AS (
    SELECT p.id,
           p.username,
           p.rank,
           p.wins,
           p.losses,
           p.draws,
           p.total_games,
           p.hero_id,
           p.card_back_id,
           CASE WHEN p.total_games >= 10   -- MIN_GAMES
                THEN round(p.wins::numeric / p.total_games, 4)
           END AS win_rate
    FROM public.profiles p
)
SELECT b.id,
       b.username,
       b.rank,
       b.wins,
       b.losses,
       b.draws,
       b.total_games,
       b.hero_id,
       b.card_back_id,
       b.win_rate,
       row_number() OVER (ORDER BY b.rank DESC, b.wins DESC, b.total_games ASC, b.id) AS rank_position,
       row_number() OVER (ORDER BY b.wins DESC, b.rank DESC, b.total_games ASC, b.id) AS wins_position,
       CASE WHEN b.win_rate IS NOT NULL THEN
           row_number() OVER (ORDER BY b.win_rate DESC NULLS LAST, b.total_games DESC, b.rank DESC, b.id)
       END AS win_rate_position
FROM base b;

COMMENT ON VIEW public.leaderboard IS
    'Mysteria 2.0 leaderboard: public profile fields, win rate from 10 games (MIN_GAMES), '
    'stable positions for the rank / wins / win-rate orders. Read-only.';

REVOKE ALL ON TABLE public.leaderboard FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.leaderboard TO anon, authenticated;

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
SELECT 'view public.leaderboard exists and runs with the caller''s rights' AS "check",
       EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relname = 'leaderboard' AND c.relkind = 'v'
                 AND c.reloptions @> ARRAY['security_invoker=true']) AS ok,
       NULL AS detail
UNION ALL
SELECT 'only public profile fields + win rate + positions',
       (SELECT array_agg(column_name::text ORDER BY ordinal_position) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'leaderboard')
       = ARRAY['id', 'username', 'rank', 'wins', 'losses', 'draws', 'total_games', 'hero_id', 'card_back_id',
               'win_rate', 'rank_position', 'wins_position', 'win_rate_position'],
       (SELECT string_agg(column_name::text, ', ' ORDER BY ordinal_position) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'leaderboard')
UNION ALL
SELECT 'anon and authenticated may read, nobody may write through it',
       has_table_privilege('anon', 'public.leaderboard', 'SELECT')
       AND has_table_privilege('authenticated', 'public.leaderboard', 'SELECT')
       AND NOT has_table_privilege('anon', 'public.leaderboard', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       AND NOT has_table_privilege('authenticated', 'public.leaderboard', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
       NULL
UNION ALL
SELECT 'no win rate below 10 games',
       NOT EXISTS (SELECT 1 FROM public.leaderboard WHERE total_games < 10 AND win_rate IS NOT NULL), NULL
UNION ALL
SELECT 'positions are unique and gap-free',
       (SELECT count(DISTINCT rank_position) = count(*) AND count(DISTINCT wins_position) = count(*)
               AND COALESCE(max(rank_position), 0) = count(*)
               AND COALESCE(max(win_rate_position), 0) = count(win_rate)
        FROM public.leaderboard), NULL
UNION ALL
SELECT 'players on the leaderboard (info)', true, (SELECT count(*)::text FROM public.leaderboard);


-- =============================================================================
-- ROLLBACK (commented). The view holds no data.
-- =============================================================================
-- BEGIN;
-- DROP VIEW IF EXISTS public.leaderboard;
-- COMMIT;
