-- =============================================================================
-- Mysteria 2.0 — migration a30 — BEFORE 2.0 — card backs
-- =============================================================================
-- WHEN TO APPLY
--   After a20, any time before 2.0. Purely additive: the old client never sees it.
--
-- WHAT THIS FILE DOES (plain language)
--   1. card_backs: the catalogue of the 9 card back designs (read-only for the
--      game). Prices, thresholds and drop rates live in this table, so they can be
--      tuned later with a single UPDATE.
--        id slug                  rarity     how to get it
--        1  sanctum-seal          common     everyone has it (default)
--        2  moonstone-ward        common     Store, 400 gold
--        3  frostglass-lattice    common     Store, 600 gold
--        4  ember-sigil           common     Store, 800 gold
--        5  ley-line-conduit      rare       claim 7 daily-challenge rewards
--        6  astral-astrolabe      rare       claim 4 weekly-challenge rewards
--        7  amethyst-eclipse      epic       rare drop when opening a card pack
--        8  phoenix-pyre          epic       rare drop when opening a card pack
--                                            (Basic 2 %, Premium 6 % per pack; guaranteed
--                                             once 7,500 gold were spent on packs
--                                             without a drop)
--        9  crown-of-the-sanctum  legendary  win 100 games against Hard AI opponents
--                                            (never for sale)
--   2. player_card_backs: which backs a player owns (the default one is implicit).
--   3. profiles.card_back_id: the equipped back (default 1). The game server sends
--      it to the opponent.
--   4. player_progress: the counters behind the unlocks (challenge claims, gold
--      spent on packs since the last epic drop, Hard-AI wins). Written only by the
--      database functions and by the game server's result recording.
--   5. Functions: get_my_card_backs, buy_card_back, equip_card_back (for the 2.0
--      client) and internal helpers for granting, unlock checks and the pack drop.
--      Players can call get_my_card_backs (read-only) from now on; buying and
--      equipping open only with the lock-down migration b20 at the 2.0 release.
--      Until then the 1.x write permissions are still open, and a player could
--      combine them with these functions to collect card backs that are meant
--      to be earned.
--   6. The unlock rules in the catalogue are checked by the database: a typo in
--      a later UPDATE of a price, chance or count is refused instead of breaking
--      every pack purchase or match result.
--
-- WHAT THE OLD CLIENT / 1.x SERVER NOTICE
--   Nothing. (profiles gets one more column with a default; "select *" just
--   returns it.)
--
-- IF SOMETHING FAILS
--   One transaction: an error changes nothing. If it stops with "canceling
--   statement due to lock timeout", nothing changed - run it again a minute later.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- 1. Catalogue
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.card_backs (
    id          smallint PRIMARY KEY,
    slug        text     NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    name        text     NOT NULL,
    rarity      text     NOT NULL CHECK (rarity IN ('common', 'rare', 'epic', 'legendary')),
    unlock_type text     NOT NULL CHECK (unlock_type IN ('default', 'gold', 'challenge', 'pack_drop', 'milestone')),
    price_gold  integer  CHECK (price_gold IS NULL OR price_gold > 0),
    unlock_rule jsonb    NOT NULL DEFAULT '{}'::jsonb,
    description text     NOT NULL,   -- how to unlock it, shown in the UI
    sort_order  smallint NOT NULL,
    is_active   boolean  NOT NULL DEFAULT true,
    CONSTRAINT card_backs_price_only_for_gold CHECK ((unlock_type = 'gold') = (price_gold IS NOT NULL))
);
COMMENT ON TABLE public.card_backs IS
    'Mysteria 2.0 card back catalogue. Read-only for clients; tune prices/rules here.';

-- The shape every unlock_rule must have (checked on every INSERT/UPDATE):
--   default    {"type": "default"}
--   gold       {"type": "gold"}                       (the price is price_gold)
--   challenge  {"type": "challenge_claims", "reset_period": "daily" | "weekly" | "any", "count": <whole number >= 1>}
--   milestone  {"type": "hard_ai_wins", "count": <whole number >= 1>}
--   pack_drop  {"type": "pack_drop", "chance_by_pack": {"<pack id>": <0..1>, ...}, "pity_gold": <whole number >= 1> | null}
CREATE OR REPLACE FUNCTION public._card_back_rule_ok(p_type text, p_rule jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $fn$
    SELECT COALESCE(CASE p_type
        WHEN 'default' THEN p_rule ->> 'type' = 'default'
        WHEN 'gold'    THEN p_rule ->> 'type' = 'gold'
        WHEN 'challenge' THEN
            p_rule ->> 'type' = 'challenge_claims'
            AND COALESCE(p_rule ->> 'reset_period', 'any') IN ('daily', 'weekly', 'any')
            AND jsonb_typeof(p_rule -> 'count') = 'number'
            AND (p_rule ->> 'count') ~ '^[1-9][0-9]{0,8}$'
        WHEN 'milestone' THEN
            p_rule ->> 'type' = 'hard_ai_wins'
            AND jsonb_typeof(p_rule -> 'count') = 'number'
            AND (p_rule ->> 'count') ~ '^[1-9][0-9]{0,8}$'
        WHEN 'pack_drop' THEN
            p_rule ->> 'type' = 'pack_drop'
            AND jsonb_typeof(p_rule -> 'chance_by_pack') = 'object'
            AND NOT EXISTS (SELECT 1 FROM jsonb_each(p_rule -> 'chance_by_pack') e
                            WHERE e.key !~ '^[1-9][0-9]{0,8}$'
                               OR CASE WHEN jsonb_typeof(e.value) = 'number'
                                       THEN (e.value)::numeric NOT BETWEEN 0 AND 1
                                       ELSE true END)
            AND (jsonb_typeof(p_rule -> 'pity_gold') IS NULL
                 OR jsonb_typeof(p_rule -> 'pity_gold') = 'null'
                 OR (jsonb_typeof(p_rule -> 'pity_gold') = 'number'
                     AND (p_rule ->> 'pity_gold') ~ '^[1-9][0-9]{0,8}$'))
        ELSE false
    END, false)
$fn$;
REVOKE ALL ON FUNCTION public._card_back_rule_ok(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._card_back_rule_ok(text, jsonb) TO service_role;

DO $c$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'public.card_backs'::regclass AND conname = 'card_backs_unlock_rule_shape') THEN
        ALTER TABLE public.card_backs ADD CONSTRAINT card_backs_unlock_rule_shape
            CHECK (public._card_back_rule_ok(unlock_type, unlock_rule));
    END IF;
END
$c$;

-- Seed / update (the migration is the source of truth for these rows).
INSERT INTO public.card_backs AS b (id, slug, name, rarity, unlock_type, price_gold, unlock_rule, description, sort_order)
VALUES
 (1, 'sanctum-seal',         'Sanctum Seal',         'common',    'default',   NULL,
     '{"type": "default"}',
     'Every player has it.', 1),
 (2, 'moonstone-ward',       'Moonstone Ward',       'common',    'gold',      400,
     '{"type": "gold"}',
     'Buy it in the Store for 400 gold.', 2),
 (3, 'frostglass-lattice',   'Frostglass Lattice',   'common',    'gold',      600,
     '{"type": "gold"}',
     'Buy it in the Store for 600 gold.', 3),
 (4, 'ember-sigil',          'Ember Sigil',          'common',    'gold',      800,
     '{"type": "gold"}',
     'Buy it in the Store for 800 gold.', 4),
 (5, 'ley-line-conduit',     'Ley-Line Conduit',     'rare',      'challenge', NULL,
     '{"type": "challenge_claims", "reset_period": "daily", "count": 7}',
     'Claim the reward of a daily challenge 7 times.', 5),
 (6, 'astral-astrolabe',     'Astral Astrolabe',     'rare',      'challenge', NULL,
     '{"type": "challenge_claims", "reset_period": "weekly", "count": 4}',
     'Claim the reward of a weekly challenge 4 times.', 6),
 (7, 'amethyst-eclipse',     'Amethyst Eclipse',     'epic',      'pack_drop', NULL,
     '{"type": "pack_drop", "chance_by_pack": {"1": 0.02, "2": 0.06}, "pity_gold": 7500}',
     'A rare find inside card packs.', 7),
 (8, 'phoenix-pyre',         'Phoenix Pyre',         'epic',      'pack_drop', NULL,
     '{"type": "pack_drop", "chance_by_pack": {"1": 0.02, "2": 0.06}, "pity_gold": 7500}',
     'A rare find inside card packs.', 8),
 (9, 'crown-of-the-sanctum', 'Crown of the Sanctum', 'legendary', 'milestone', NULL,
     '{"type": "hard_ai_wins", "count": 100}',
     'Win 100 games against Hard AI opponents.', 9)
ON CONFLICT (id) DO UPDATE SET
    slug = EXCLUDED.slug, name = EXCLUDED.name, rarity = EXCLUDED.rarity,
    unlock_type = EXCLUDED.unlock_type, price_gold = EXCLUDED.price_gold,
    unlock_rule = EXCLUDED.unlock_rule, description = EXCLUDED.description,
    sort_order = EXCLUDED.sort_order;

-- -----------------------------------------------------------------------------
-- 2. Ownership
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.player_card_backs (
    player_id    uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    card_back_id smallint    NOT NULL REFERENCES public.card_backs(id),
    unlocked_at  timestamptz NOT NULL DEFAULT now(),
    source       text        NOT NULL CHECK (source IN ('purchase', 'challenge', 'pack_drop', 'milestone', 'grant')),
    PRIMARY KEY (player_id, card_back_id)
);
COMMENT ON TABLE public.player_card_backs IS
    'Mysteria 2.0: card backs a player owns (the default back is owned implicitly). '
    'Written only by database functions.';

-- -----------------------------------------------------------------------------
-- 3. Equipped back
-- -----------------------------------------------------------------------------
ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS card_back_id smallint NOT NULL DEFAULT 1 REFERENCES public.card_backs(id);

-- -----------------------------------------------------------------------------
-- 4. Unlock counters
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.player_progress (
    player_id                 uuid        PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
    daily_challenge_claims    integer     NOT NULL DEFAULT 0 CHECK (daily_challenge_claims >= 0),
    weekly_challenge_claims   integer     NOT NULL DEFAULT 0 CHECK (weekly_challenge_claims >= 0),
    total_challenge_claims    integer     NOT NULL DEFAULT 0 CHECK (total_challenge_claims >= 0),
    pack_gold_since_back_drop integer     NOT NULL DEFAULT 0 CHECK (pack_gold_since_back_drop >= 0),
    hard_ai_wins              integer     NOT NULL DEFAULT 0 CHECK (hard_ai_wins >= 0),
    updated_at                timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.player_progress IS
    'Mysteria 2.0: server-computed counters behind card back unlocks. Counting starts '
    'when this table is created (older activity is not counted).';

INSERT INTO public.player_progress (player_id)
SELECT p.id FROM public.profiles p
ON CONFLICT (player_id) DO NOTHING;

-- -----------------------------------------------------------------------------
-- Privileges and RLS for the three tables
-- -----------------------------------------------------------------------------
DO $t$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['card_backs', 'player_card_backs', 'player_progress'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
        EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    END LOOP;
END
$t$;

GRANT SELECT ON TABLE public.card_backs TO anon, authenticated;
DROP POLICY IF EXISTS card_backs_read_all ON public.card_backs;
CREATE POLICY card_backs_read_all ON public.card_backs FOR SELECT TO anon, authenticated USING (true);

GRANT SELECT ON TABLE public.player_card_backs TO authenticated;
DROP POLICY IF EXISTS player_card_backs_own_read ON public.player_card_backs;
CREATE POLICY player_card_backs_own_read ON public.player_card_backs
    FOR SELECT TO authenticated USING (player_id = (SELECT auth.uid()));

GRANT SELECT ON TABLE public.player_progress TO authenticated;
DROP POLICY IF EXISTS player_progress_own_read ON public.player_progress;
CREATE POLICY player_progress_own_read ON public.player_progress
    FOR SELECT TO authenticated USING (player_id = (SELECT auth.uid()));

-- -----------------------------------------------------------------------------
-- 5a. Internal helpers
-- -----------------------------------------------------------------------------
-- Public description of one back (what the client and the opponent see).
CREATE OR REPLACE FUNCTION public._card_back_json(p_id integer)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
    SELECT jsonb_build_object('id', b.id, 'slug', b.slug, 'name', b.name, 'rarity', b.rarity)
    FROM public.card_backs b WHERE b.id = p_id
$fn$;

-- The back a player really shows: the equipped one if it is the default back or
-- owned, otherwise the default back. (Before b20 the 1.x profile write permission
-- lets a player set profiles.card_back_id to anything; b20 resets those, and every
-- reader below uses this function anyway.)
CREATE OR REPLACE FUNCTION public._effective_card_back_id(p_player uuid)
RETURNS smallint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
    SELECT COALESCE(
        (SELECT p.card_back_id FROM public.profiles p
          WHERE p.id = p_player
            AND (EXISTS (SELECT 1 FROM public.card_backs b
                         WHERE b.id = p.card_back_id AND b.unlock_type = 'default')
                 OR EXISTS (SELECT 1 FROM public.player_card_backs o
                            WHERE o.player_id = p.id AND o.card_back_id = p.card_back_id))),
        (SELECT b.id FROM public.card_backs b WHERE b.unlock_type = 'default' ORDER BY b.sort_order, b.id LIMIT 1),
        1::smallint)
$fn$;

-- Grants a back; true if it is new for the player, false if already owned.
CREATE OR REPLACE FUNCTION public._grant_card_back(p_player uuid, p_card_back_id integer, p_source text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
    INSERT INTO public.player_card_backs (player_id, card_back_id, source)
    VALUES (p_player, p_card_back_id, p_source)
    ON CONFLICT (player_id, card_back_id) DO NOTHING;
    RETURN FOUND;
END;
$fn$;

-- Checks every challenge/milestone back against the player's counters and grants
-- the ones now earned. Returns the newly unlocked backs as a JSON array.
CREATE OR REPLACE FUNCTION public._evaluate_card_back_unlocks(p_player uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_prog public.player_progress%ROWTYPE;
    v_back record;
    v_have integer;
    v_need integer;
    v_new  jsonb := '[]'::jsonb;
BEGIN
    INSERT INTO public.player_progress (player_id) VALUES (p_player) ON CONFLICT (player_id) DO NOTHING;
    SELECT * INTO v_prog FROM public.player_progress pp WHERE pp.player_id = p_player;

    FOR v_back IN
        SELECT b.* FROM public.card_backs b
        WHERE b.is_active AND b.unlock_type IN ('challenge', 'milestone')
          AND NOT EXISTS (SELECT 1 FROM public.player_card_backs o
                          WHERE o.player_id = p_player AND o.card_back_id = b.id)
        ORDER BY b.sort_order
    LOOP
        v_need := (v_back.unlock_rule ->> 'count')::integer;
        v_have := CASE v_back.unlock_rule ->> 'type'
                      WHEN 'challenge_claims' THEN
                          CASE v_back.unlock_rule ->> 'reset_period'
                              WHEN 'daily'  THEN v_prog.daily_challenge_claims
                              WHEN 'weekly' THEN v_prog.weekly_challenge_claims
                              ELSE v_prog.total_challenge_claims
                          END
                      WHEN 'hard_ai_wins' THEN v_prog.hard_ai_wins
                      ELSE NULL
                  END;
        IF v_have IS NOT NULL AND v_need IS NOT NULL AND v_have >= v_need THEN
            IF public._grant_card_back(p_player, v_back.id,
                                       CASE v_back.unlock_type WHEN 'challenge' THEN 'challenge' ELSE 'milestone' END) THEN
                v_new := v_new || public._card_back_json(v_back.id);
            END IF;
        END IF;
    END LOOP;

    RETURN v_new;
END;
$fn$;

-- Pack-drop roll, called by buy_pack after the gold was paid. Returns the dropped
-- back (JSON) or NULL. Pool = active pack-drop backs the player does not own.
-- Chance per pack and the pity threshold come from the catalogue's unlock_rule.
CREATE OR REPLACE FUNCTION public._roll_pack_card_back(p_player uuid, p_pack_id integer, p_price integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_rule   jsonb;
    v_pool   smallint[];
    v_chance numeric;
    v_pity   integer;
    v_spent  integer;
    v_pick   smallint;
BEGIN
    SELECT array_agg(b.id ORDER BY b.id), (array_agg(b.unlock_rule ORDER BY b.id))[1]
      INTO v_pool, v_rule
      FROM public.card_backs b
     WHERE b.is_active AND b.unlock_type = 'pack_drop'
       AND NOT EXISTS (SELECT 1 FROM public.player_card_backs o
                       WHERE o.player_id = p_player AND o.card_back_id = b.id);

    IF v_pool IS NULL THEN
        RETURN NULL;                       -- nothing left to drop
    END IF;

    v_chance := COALESCE((v_rule -> 'chance_by_pack' ->> p_pack_id::text)::numeric, 0);
    v_pity   := (v_rule ->> 'pity_gold')::integer;

    INSERT INTO public.player_progress (player_id) VALUES (p_player) ON CONFLICT (player_id) DO NOTHING;
    UPDATE public.player_progress pp
       SET pack_gold_since_back_drop = pp.pack_gold_since_back_drop + GREATEST(p_price, 0),
           updated_at = now()
     WHERE pp.player_id = p_player
    RETURNING pp.pack_gold_since_back_drop INTO v_spent;

    IF random() < v_chance OR (v_pity IS NOT NULL AND v_spent >= v_pity) THEN
        v_pick := v_pool[1 + floor(random() * array_length(v_pool, 1))::integer];
        PERFORM public._grant_card_back(p_player, v_pick, 'pack_drop');
        UPDATE public.player_progress SET pack_gold_since_back_drop = 0, updated_at = now()
         WHERE player_id = p_player;
        RETURN public._card_back_json(v_pick);
    END IF;

    RETURN NULL;
END;
$fn$;

-- -----------------------------------------------------------------------------
-- 5b. Client RPCs (signed-in players only; the player is always auth.uid())
-- -----------------------------------------------------------------------------
-- get_my_card_backs() -> { equippedId, backs: [ { id, slug, name, rarity,
--   unlockType, priceGold, description, owned, unlockedAt, source,
--   progress: { current, target } | null } ] }
CREATE OR REPLACE FUNCTION public.get_my_card_backs()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid  uuid := public._require_uid();
    v_prog public.player_progress%ROWTYPE;
    v_eq   smallint := public._effective_card_back_id(v_uid);
BEGIN
    SELECT * INTO v_prog FROM public.player_progress pp WHERE pp.player_id = v_uid;

    RETURN jsonb_build_object(
        'equippedId', v_eq,
        'backs', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', b.id, 'slug', b.slug, 'name', b.name, 'rarity', b.rarity,
                       'unlockType', b.unlock_type, 'priceGold', b.price_gold,
                       'description', b.description,
                       'owned', b.unlock_type = 'default' OR o.card_back_id IS NOT NULL,
                       'unlockedAt', o.unlocked_at,
                       'source', CASE WHEN b.unlock_type = 'default' THEN 'default' ELSE o.source END,
                       'progress', CASE b.unlock_rule ->> 'type'
                           WHEN 'challenge_claims' THEN jsonb_build_object(
                               'current', CASE b.unlock_rule ->> 'reset_period'
                                              WHEN 'daily'  THEN COALESCE(v_prog.daily_challenge_claims, 0)
                                              WHEN 'weekly' THEN COALESCE(v_prog.weekly_challenge_claims, 0)
                                              ELSE COALESCE(v_prog.total_challenge_claims, 0) END,
                               'target', (b.unlock_rule ->> 'count')::integer)
                           WHEN 'hard_ai_wins' THEN jsonb_build_object(
                               'current', COALESCE(v_prog.hard_ai_wins, 0),
                               'target', (b.unlock_rule ->> 'count')::integer)
                           ELSE NULL END)
                   ORDER BY b.sort_order)
            FROM public.card_backs b
            LEFT JOIN public.player_card_backs o ON o.player_id = v_uid AND o.card_back_id = b.id
            WHERE b.is_active OR o.card_back_id IS NOT NULL), '[]'::jsonb));
END;
$fn$;

-- buy_card_back(p_card_back_id) -> { cardBack, goldBalance }
-- Errors: not_signed_in, unknown_card_back, not_purchasable, already_owned, not_enough_gold
CREATE OR REPLACE FUNCTION public.buy_card_back(p_card_back_id integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid     uuid := public._require_uid();
    v_back    public.card_backs%ROWTYPE;
    v_balance integer;
BEGIN
    SELECT * INTO v_back FROM public.card_backs b WHERE b.id = p_card_back_id AND b.is_active;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'unknown_card_back' USING ERRCODE = 'P0001';
    END IF;
    IF v_back.unlock_type <> 'gold' THEN
        RAISE EXCEPTION 'not_purchasable' USING ERRCODE = 'P0001',
            DETAIL = 'This card back cannot be bought; see its description for how to unlock it.';
    END IF;

    -- Lock the wallet first: a second purchase at the same moment waits here and
    -- then sees the back as owned, so the player can never pay twice.
    PERFORM 1 FROM public.player_currency pc WHERE pc.player_id = v_uid FOR NO KEY UPDATE;

    IF NOT public._grant_card_back(v_uid, v_back.id, 'purchase') THEN
        RAISE EXCEPTION 'already_owned' USING ERRCODE = 'P0001';
    END IF;

    -- Raises not_enough_gold (and the whole call, including the grant, is undone).
    v_balance := public._gold_change(v_uid, -v_back.price_gold, 'card_back_purchase', v_back.id::text);

    RETURN jsonb_build_object('cardBack', public._card_back_json(v_back.id), 'goldBalance', v_balance);
END;
$fn$;

-- equip_card_back(p_card_back_id) -> { equippedId }
-- Errors: not_signed_in, unknown_card_back, not_owned
CREATE OR REPLACE FUNCTION public.equip_card_back(p_card_back_id integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid  uuid := public._require_uid();
    v_type text;
BEGIN
    SELECT b.unlock_type INTO v_type FROM public.card_backs b WHERE b.id = p_card_back_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'unknown_card_back' USING ERRCODE = 'P0001';
    END IF;
    IF v_type <> 'default' AND NOT EXISTS (SELECT 1 FROM public.player_card_backs o
                                           WHERE o.player_id = v_uid AND o.card_back_id = p_card_back_id) THEN
        RAISE EXCEPTION 'not_owned' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.profiles SET card_back_id = p_card_back_id WHERE id = v_uid;
    RETURN jsonb_build_object('equippedId', p_card_back_id);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._card_back_json(integer)                       FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._effective_card_back_id(uuid)                  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._grant_card_back(uuid, integer, text)          FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._evaluate_card_back_unlocks(uuid)              FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._roll_pack_card_back(uuid, integer, integer)   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_my_card_backs()                            FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.buy_card_back(integer)                         FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.equip_card_back(integer)                       FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_card_backs()     TO authenticated;
-- buy_card_back / equip_card_back: granted to players by b20 (2.0 release), not here.

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
SELECT 'catalogue: 9 backs = 1 default, 3 gold, 2 challenge, 2 pack drop, 1 milestone' AS "check",
       (SELECT count(*) = 9
               AND count(*) FILTER (WHERE unlock_type = 'default') = 1
               AND count(*) FILTER (WHERE unlock_type = 'gold' AND rarity = 'common') = 3
               AND count(*) FILTER (WHERE unlock_type = 'challenge' AND rarity = 'rare') = 2
               AND count(*) FILTER (WHERE unlock_type = 'pack_drop' AND rarity = 'epic') = 2
               AND count(*) FILTER (WHERE unlock_type = 'milestone' AND rarity = 'legendary') = 1
        FROM public.card_backs) AS ok,
       (SELECT string_agg(id || ' ' || slug || ' ' || rarity || ' ' || unlock_type
                          || COALESCE(' ' || price_gold || 'g', ''), '; ' ORDER BY id)
        FROM public.card_backs) AS detail
UNION ALL
SELECT 'every profile has a valid equipped back',
       NOT EXISTS (SELECT 1 FROM public.profiles p LEFT JOIN public.card_backs b ON b.id = p.card_back_id
                   WHERE b.id IS NULL), NULL
UNION ALL
SELECT 'every profile has a progress row',
       NOT EXISTS (SELECT 1 FROM public.profiles p
                   WHERE NOT EXISTS (SELECT 1 FROM public.player_progress pp WHERE pp.player_id = p.id)), NULL
UNION ALL
SELECT 'clients may read the catalogue but write nothing',
       has_table_privilege('anon', 'public.card_backs', 'SELECT')
       AND NOT has_table_privilege('authenticated', 'public.card_backs', 'INSERT,UPDATE,DELETE,TRUNCATE')
       AND NOT has_table_privilege('authenticated', 'public.player_card_backs', 'INSERT,UPDATE,DELETE,TRUNCATE')
       AND NOT has_table_privilege('authenticated', 'public.player_progress', 'INSERT,UPDATE,DELETE,TRUNCATE')
       AND NOT has_table_privilege('anon', 'public.player_card_backs', 'SELECT'), NULL
UNION ALL
SELECT 'players: get_my_card_backs only; buy/equip closed until b20; helpers: nobody',
       has_function_privilege('authenticated', 'public.get_my_card_backs()', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.get_my_card_backs()', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.buy_card_back(integer)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public.equip_card_back(integer)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.buy_card_back(integer)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public._grant_card_back(uuid,integer,text)', 'EXECUTE')
       AND NOT has_function_privilege('authenticated', 'public._effective_card_back_id(uuid)', 'EXECUTE')
       AND NOT has_function_privilege('service_role', 'public._roll_pack_card_back(uuid,integer,integer)', 'EXECUTE'), NULL
UNION ALL
SELECT 'unlock rules are checked by the database',
       EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.card_backs'::regclass
               AND conname = 'card_backs_unlock_rule_shape' AND convalidated), NULL;


-- =============================================================================
-- ROLLBACK (commented)
-- =============================================================================
-- BEGIN;
-- DROP FUNCTION IF EXISTS public.equip_card_back(integer);
-- DROP FUNCTION IF EXISTS public.buy_card_back(integer);
-- DROP FUNCTION IF EXISTS public.get_my_card_backs();
-- DROP FUNCTION IF EXISTS public._roll_pack_card_back(uuid, integer, integer);
-- DROP FUNCTION IF EXISTS public._evaluate_card_back_unlocks(uuid);
-- DROP FUNCTION IF EXISTS public._grant_card_back(uuid, integer, text);
-- DROP FUNCTION IF EXISTS public._effective_card_back_id(uuid);
-- DROP FUNCTION IF EXISTS public._card_back_json(integer);
-- DROP TABLE IF EXISTS public.player_progress;
-- ALTER TABLE public.profiles DROP COLUMN IF EXISTS card_back_id;
-- DROP TABLE IF EXISTS public.player_card_backs;
-- DROP TABLE IF EXISTS public.card_backs;
-- DROP FUNCTION IF EXISTS public._card_back_rule_ok(text, jsonb);
-- COMMIT;
