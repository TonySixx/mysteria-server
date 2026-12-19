-- =============================================================================
-- Mysteria 2.0 — migration a20 — BEFORE 2.0 — starter deck for every player
-- =============================================================================
-- WHEN TO APPLY
--   After a10, any time before 2.0 (old client still live). Safe for the old
--   client: it simply finds an active deck where it found none before.
--
-- WHAT THIS FILE DOES (plain language)
--   1. Checks that the 15 starter cards have the expected ids and names (stops with
--      an error if the live card table differs, before changing anything).
--   2. starter_deck_cards(): the one list of the "Starter Deck" - 2 copies each of
--      Nimble Sprite, Shield Bearer, Mana Wyrm, Mana Siphon, Lightning Bolt, Water
--      Elemental, Arcane Guardian, Defensive Scout, Arcane Intellect, Healing
--      Touch, Glacial Burst, Fire Elemental, Arcane Protector, Fireball, Earth
--      Golem = 30 cards, all from the sign-up collection (Arcane Explosion is the
--      starter card left out). The 2.0 server uses the same list as its fallback.
--   3. deck_problem(): tells whether a deck is playable (exactly 30 cards, at most
--      2 copies, 1 for legendaries, every copy owned). NULL = playable.
--   4. give_starter_deck() / ensure_active_deck(): create the Starter Deck (and,
--      for old accounts that never got the sign-up cards, top up exactly the copies
--      the deck needs), or activate the newest playable deck.
--   5. A trigger on new profiles: every new player gets the Starter Deck, active.
--      It runs after the existing "add_starter_cards" and "create_player_currency"
--      triggers (triggers fire in name order) and can never block a registration:
--      if it fails, it logs a warning and the sign-up continues.
--   6. Backfill, once: players with no deck get the Starter Deck (active); players
--      with decks but none active get their newest playable deck activated, or the
--      Starter Deck if none of their decks is playable. Running it again does
--      nothing (everyone then has an active deck).
--   7. starter_decks_created: an internal list of every Starter Deck this file and
--      the trigger create, so the ROLLBACK can remove exactly those (and only while
--      the player has not changed them) - never a deck a player made.
--
-- WHAT THE OLD CLIENT / 1.x SERVER NOTICE
--   New and deck-less players see a "Starter Deck" (active) in their deck list and
--   can press "Find Game" immediately. Nothing else changes.
--
-- IF SOMETHING FAILS
--   One transaction: an error changes nothing. If it stops with "canceling
--   statement due to lock timeout", nothing changed - run it again a minute later.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- 1. The starter cards must be the cards we expect (live drift guard)
-- -----------------------------------------------------------------------------
DO $guard$
DECLARE
    v_bad text;
BEGIN
    SELECT string_agg(format('%s expected "%s" found "%s"', e.id, e.name, COALESCE(c.name, '<missing>')), '; ')
      INTO v_bad
      FROM (VALUES (5, 'Nimble Sprite'), (2, 'Shield Bearer'), (15, 'Mana Wyrm'), (38, 'Mana Siphon'),
                   (8, 'Lightning Bolt'), (3, 'Water Elemental'), (32, 'Arcane Guardian'),
                   (39, 'Defensive Scout'), (10, 'Arcane Intellect'), (9, 'Healing Touch'),
                   (11, 'Glacial Burst'), (1, 'Fire Elemental'), (45, 'Arcane Protector'),
                   (7, 'Fireball'), (4, 'Earth Golem')) AS e(id, name)
      LEFT JOIN public.cards c ON c.id = e.id
     WHERE c.name IS DISTINCT FROM e.name OR c.rarity = 'legendary';
    IF v_bad IS NOT NULL THEN
        RAISE EXCEPTION 'a20: starter deck card ids do not match the live cards: %', v_bad;
    END IF;
END
$guard$;

-- -----------------------------------------------------------------------------
-- 2. The starter list (single source of truth)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.starter_deck_cards()
RETURNS TABLE (card_id integer, quantity integer)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $fn$
    SELECT c, 2
    FROM unnest(ARRAY[5, 2, 15, 38, 8, 3, 32, 39, 10, 9, 11, 1, 45, 7, 4]) AS c
$fn$;
COMMENT ON FUNCTION public.starter_deck_cards() IS
    'Mysteria 2.0: the Starter Deck (15 cards x 2 = 30), all from the sign-up collection.';

-- -----------------------------------------------------------------------------
-- 3. Is a deck playable?  NULL = yes, else the reason code
-- -----------------------------------------------------------------------------
-- Reason codes (also used by save_deck / set_active_deck / the game server):
--   deck_not_found | unknown_card | too_many_copies | legendary_limit |
--   deck_size (not exactly 30) | card_not_owned
CREATE OR REPLACE FUNCTION public.deck_problem(p_deck_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
    WITH d AS (
        SELECT dk.id, dk.user_id FROM public.decks dk WHERE dk.id = p_deck_id
    ), dc AS (
        SELECT dc.card_id, COALESCE(dc.quantity, 0) AS quantity, c.id AS known_id, c.rarity,
               COALESCE(pc.quantity, 0) AS owned
        FROM d
        JOIN public.deck_cards dc ON dc.deck_id = d.id
        LEFT JOIN public.cards c ON c.id = dc.card_id
        LEFT JOIN public.player_cards pc ON pc.player_id = d.user_id AND pc.card_id = dc.card_id
    )
    SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM d) THEN 'deck_not_found'
        WHEN EXISTS (SELECT 1 FROM dc WHERE dc.known_id IS NULL) THEN 'unknown_card'
        WHEN EXISTS (SELECT 1 FROM dc WHERE dc.quantity < 1 OR dc.quantity > 2) THEN 'too_many_copies'
        WHEN EXISTS (SELECT 1 FROM dc WHERE dc.rarity = 'legendary' AND dc.quantity > 1) THEN 'legendary_limit'
        WHEN COALESCE((SELECT sum(dc.quantity) FROM dc), 0) <> 30 THEN 'deck_size'
        WHEN EXISTS (SELECT 1 FROM dc WHERE dc.quantity > dc.owned) THEN 'card_not_owned'
        ELSE NULL
    END
$fn$;

-- -----------------------------------------------------------------------------
-- 4. Create the Starter Deck / make sure a player has an active deck
-- -----------------------------------------------------------------------------
-- Every Starter Deck created here is listed, so that a rollback can tell it apart
-- from a deck a player built and happened to name "Starter Deck". The row goes
-- away with the deck. Internal: no client access.
CREATE TABLE IF NOT EXISTS public.starter_decks_created (
    deck_id    uuid        PRIMARY KEY REFERENCES public.decks(id) ON DELETE CASCADE,
    player_id  uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.starter_decks_created IS
    'Mysteria 2.0: Starter Decks created by the database (backfill, sign-up, last deck deleted). '
    'Used only by the a20 rollback. Internal: no client access.';
CREATE INDEX IF NOT EXISTS starter_decks_created_player_idx ON public.starter_decks_created (player_id);
ALTER TABLE public.starter_decks_created ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.starter_decks_created FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.starter_decks_created TO service_role;

CREATE OR REPLACE FUNCTION public.give_starter_deck(p_player uuid, p_activate boolean DEFAULT true)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_deck uuid;
BEGIN
    -- The player must own every copy in the deck. New players already do (the
    -- sign-up trigger gives 2 of each); this only tops up accounts created before
    -- that trigger existed. It never lowers a quantity.
    INSERT INTO public.player_cards (player_id, card_id, quantity)
    SELECT p_player, s.card_id, s.quantity FROM public.starter_deck_cards() s
    ON CONFLICT (player_id, card_id) DO UPDATE
        SET quantity = EXCLUDED.quantity
        WHERE public.player_cards.quantity < EXCLUDED.quantity;

    INSERT INTO public.decks (user_id, name, is_active)
    VALUES (p_player, 'Starter Deck', false)
    RETURNING id INTO v_deck;

    INSERT INTO public.deck_cards (deck_id, card_id, quantity)
    SELECT v_deck, s.card_id, s.quantity FROM public.starter_deck_cards() s;

    INSERT INTO public.starter_decks_created (deck_id, player_id) VALUES (v_deck, p_player);

    IF p_activate THEN
        -- the existing trigger ensure_single_active_deck deactivates the others
        UPDATE public.decks SET is_active = true WHERE id = v_deck;
    END IF;

    RETURN v_deck;
END;
$fn$;

-- Returns what it did: already_active | activated_existing | created_starter
CREATE OR REPLACE FUNCTION public.ensure_active_deck(p_player uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_deck uuid;
BEGIN
    IF EXISTS (SELECT 1 FROM public.decks d WHERE d.user_id = p_player AND d.is_active) THEN
        RETURN 'already_active';
    END IF;

    SELECT d.id INTO v_deck
    FROM public.decks d
    WHERE d.user_id = p_player AND public.deck_problem(d.id) IS NULL
    ORDER BY d.updated_at DESC NULLS LAST, d.created_at DESC NULLS LAST, d.id
    LIMIT 1;

    IF v_deck IS NOT NULL THEN
        UPDATE public.decks SET is_active = true WHERE id = v_deck;
        RETURN 'activated_existing';
    END IF;

    PERFORM public.give_starter_deck(p_player, true);
    RETURN 'created_starter';
END;
$fn$;

-- -----------------------------------------------------------------------------
-- 5. New profiles get the Starter Deck (never blocks a registration)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.on_profile_created_starter_deck()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
    BEGIN
        PERFORM public.ensure_active_deck(NEW.id);
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'starter deck for profile % failed: % (%)', NEW.id, SQLERRM, SQLSTATE;
    END;
    RETURN NULL;
END;
$fn$;

-- Name chosen so that it fires after add_starter_cards_trigger and
-- create_player_currency_trigger (AFTER triggers fire in alphabetical order).
DROP TRIGGER IF EXISTS create_starter_deck_trigger ON public.profiles;
CREATE TRIGGER create_starter_deck_trigger
    AFTER INSERT ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION public.on_profile_created_starter_deck();

-- Internal functions: no API access.
REVOKE ALL ON FUNCTION public.starter_deck_cards()               FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.deck_problem(uuid)                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.give_starter_deck(uuid, boolean)   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.ensure_active_deck(uuid)           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.on_profile_created_starter_deck()  FROM PUBLIC, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. Backfill existing players (idempotent: a second run reports only already_active)
-- -----------------------------------------------------------------------------
DO $backfill$
DECLARE
    v_report text;
BEGIN
    WITH done AS (
        SELECT public.ensure_active_deck(p.id) AS outcome
        FROM (SELECT id FROM public.profiles ORDER BY created_at, id) p
    )
    SELECT string_agg(x.outcome || '=' || x.n, ', ' ORDER BY x.outcome)
      INTO v_report
      FROM (SELECT outcome, count(*) AS n FROM done GROUP BY outcome) x;
    RAISE NOTICE 'a20 starter-deck backfill: %', COALESCE(v_report, 'no profiles');
END
$backfill$;

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
SELECT 'starter list = 30 cards, 15 distinct, no legendary' AS "check",
       (SELECT sum(quantity) = 30 AND count(*) = 15 FROM public.starter_deck_cards())
       AND NOT EXISTS (SELECT 1 FROM public.starter_deck_cards() s JOIN public.cards c ON c.id = s.card_id
                       WHERE c.rarity = 'legendary') AS ok,
       NULL AS detail
UNION ALL
SELECT 'trigger create_starter_deck_trigger exists',
       EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'create_starter_deck_trigger'
               AND tgrelid = 'public.profiles'::regclass AND tgenabled <> 'D'), NULL
UNION ALL
SELECT 'every profile has an active deck',
       NOT EXISTS (SELECT 1 FROM public.profiles p
                   WHERE NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.user_id = p.id AND d.is_active)),
       (SELECT count(*)::text || ' profiles without an active deck' FROM public.profiles p
        WHERE NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.user_id = p.id AND d.is_active))
UNION ALL
-- The next two rows are information about 1.x data that a20 does not touch (it never
-- edits or deactivates a player's deck). The 2.0 server plays the newest active deck
-- and falls back to the Starter Deck list when that deck is not playable, so a
-- non-zero number here does not stop anyone from playing.
SELECT 'players with MORE than one active deck (info: old 1.x data, not caused by a20; '
       'list: SELECT user_id FROM decks WHERE is_active GROUP BY 1 HAVING count(*) > 1)', true,
       (SELECT count(*)::text FROM (SELECT d.user_id FROM public.decks d WHERE d.is_active
                                    GROUP BY d.user_id HAVING count(*) > 1) x)
UNION ALL
SELECT 'active decks that are not playable (info: old 1.x data, not caused by a20; '
       'list: SELECT id, user_id, deck_problem(id) FROM decks WHERE is_active AND deck_problem(id) IS NOT NULL)', true,
       (SELECT count(*)::text || COALESCE(' (' || string_agg(DISTINCT public.deck_problem(d.id), ', ') || ')', '')
        FROM public.decks d WHERE d.is_active AND public.deck_problem(d.id) IS NOT NULL)
UNION ALL
SELECT 'Starter Decks created by the database (info)', true,
       (SELECT count(*)::text FROM public.starter_decks_created)
UNION ALL
SELECT 'API cannot call the internal deck functions or read the Starter Deck list',
       NOT has_function_privilege('authenticated', 'public.give_starter_deck(uuid,boolean)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public.ensure_active_deck(uuid)', 'EXECUTE')
       AND NOT has_table_privilege('authenticated', 'public.starter_decks_created', 'SELECT,INSERT,UPDATE,DELETE')
       AND NOT has_table_privilege('anon', 'public.starter_decks_created', 'SELECT,INSERT,UPDATE,DELETE'), NULL;


-- =============================================================================
-- ROLLBACK (commented). Removes the trigger and functions.
-- Starter Decks: by default they stay (they are ordinary decks the players now
-- use). To remove them as well, run the optional DELETE first: it removes only
-- decks this file or its trigger created AND that still hold exactly the Starter
-- Deck cards (a deck the player has edited, or built and named "Starter Deck"
-- on their own, is never touched). Cards topped up for old accounts are kept.
-- =============================================================================
-- BEGIN;
-- -- optional:
-- DELETE FROM public.decks d
--  USING public.starter_decks_created s
--  WHERE d.id = s.deck_id
--    AND NOT EXISTS (   -- the deck's contents still equal the Starter Deck list, card for card
--        (SELECT dc.card_id, dc.quantity FROM public.deck_cards dc WHERE dc.deck_id = d.id
--         EXCEPT SELECT x.card_id, x.quantity FROM public.starter_deck_cards() x)
--        UNION ALL
--        (SELECT x.card_id, x.quantity FROM public.starter_deck_cards() x
--         EXCEPT SELECT dc.card_id, dc.quantity FROM public.deck_cards dc WHERE dc.deck_id = d.id));
-- -- (players left without an active deck simply pick one in the deck builder)
-- DROP TABLE IF EXISTS public.starter_decks_created;
-- DROP TRIGGER IF EXISTS create_starter_deck_trigger ON public.profiles;
-- DROP FUNCTION IF EXISTS public.on_profile_created_starter_deck();
-- DROP FUNCTION IF EXISTS public.ensure_active_deck(uuid);
-- DROP FUNCTION IF EXISTS public.give_starter_deck(uuid, boolean);
-- DROP FUNCTION IF EXISTS public.deck_problem(uuid);           -- later files use it
-- DROP FUNCTION IF EXISTS public.starter_deck_cards();          -- later files use it
-- COMMIT;
