-- =============================================================================
-- Mysteria 2.0 — migration a50 — BEFORE 2.0 — secure player functions (RPCs)
-- =============================================================================
-- WHEN TO APPLY
--   After a40, any time before 2.0.
--
-- WHAT THIS FILE DOES (plain language)
--   Adds the functions the 2.0 client uses for every valuable change. Each one
--   works only for the signed-in player (the player is always taken from the
--   login, never from a parameter), checks everything on the server and changes
--   gold atomically:
--     buy_pack(pack)                     pay + the pack's cards + rare card back drop
--     get_my_challenges()                my accepted challenges (applies resets)
--     accept_challenge(challenge)
--     claim_challenge(challenge)         pays the reward exactly once
--     save_deck(deck, name, cards, make_active)
--                                        exactly 30 cards, max 2 copies (1 for
--                                        legendaries), only owned cards, max 20 decks
--     delete_deck(deck)
--     set_active_deck(deck)              only a playable deck can be active
--     set_hero(hero)
--   The old functions (purchase_card_pack, award_challenge_completion, ...) are
--   NOT changed here; the old client keeps using them until the 2.0 release,
--   when migration b20 switches them off.
--
--   Pack contents become data (the store shows them from the database):
--   card_packs gets card_count (cards per pack, 3) and guaranteed_rarity (the
--   first card's rarity; set once from today's rule: "Basic Pack" -> rare, every
--   other pack -> epic). Together with rarity_distribution (weights of the other
--   cards) they decide what buy_pack gives. The database refuses malformed values.
--   With these values buy_pack draws exactly what the old generate_pack_cards
--   draws (proven card for card with the same random seed in the tests); the old
--   function itself is not changed. Changing a pack:
--     UPDATE card_packs SET card_count = 4, guaranteed_rarity = 'epic',
--            rarity_distribution = '{"common": 50, "uncommon": 30, "rare": 12, "epic": 6, "legendary": 2}'
--      WHERE id = 1;
--
--   Who may call what, and from when:
--     now (after this file)    get_my_challenges, accept_challenge, save_deck,
--                              delete_deck, set_active_deck, set_hero
--                              (they give nothing the 1.x write permissions do not
--                              already give, and they check more)
--     at the release (b20)     buy_pack, claim_challenge
--                              (until b20 a player can still write their own gold
--                              and challenge progress directly; combined with these
--                              two functions that would earn card backs, which
--                              are meant to be earned and survive the release)
--
-- WHAT THE OLD CLIENT / 1.x SERVER NOTICE
--   Nothing (card_packs rows carry two more columns; the old purchase ignores them).
--
-- IF SOMETHING FAILS
--   One transaction: an error changes nothing. If it stops with "canceling
--   statement due to lock timeout", nothing changed - run it again a minute later.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';        -- never queue behind a busy table for long
SET LOCAL statement_timeout = '60s';

-- -----------------------------------------------------------------------------
-- Pack contents as data: card_packs.card_count, card_packs.guaranteed_rarity
-- -----------------------------------------------------------------------------
-- rarity_distribution must be an object {rarity: weight >= 0}, rarities from the
-- cards table's set, at least one weight > 0.
CREATE OR REPLACE FUNCTION public._pack_distribution_ok(p_dist jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $fn$
    SELECT CASE
        WHEN p_dist IS NULL OR jsonb_typeof(p_dist) <> 'object' THEN false
        ELSE NOT EXISTS (
                 SELECT 1 FROM jsonb_each(p_dist) e
                 WHERE e.key NOT IN ('common', 'uncommon', 'rare', 'epic', 'legendary')
                    OR CASE WHEN jsonb_typeof(e.value) = 'number' THEN (e.value)::numeric < 0 ELSE true END)
             AND COALESCE((SELECT sum(CASE WHEN jsonb_typeof(e.value) = 'number' THEN (e.value)::numeric END)
                           FROM jsonb_each(p_dist) e), 0) > 0
    END
$fn$;
REVOKE ALL ON FUNCTION public._pack_distribution_ok(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public._pack_distribution_ok(jsonb) TO service_role;   -- (CHECK constraints call it)

ALTER TABLE public.card_packs ADD COLUMN IF NOT EXISTS card_count smallint NOT NULL DEFAULT 3;
DO $cols$
BEGIN
    -- Added and seeded once; a later run keeps whatever the owner set (also NULL).
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'card_packs' AND column_name = 'guaranteed_rarity') THEN
        ALTER TABLE public.card_packs ADD COLUMN guaranteed_rarity text;
        -- exactly the 1.x rule of generate_pack_cards
        UPDATE public.card_packs
           SET guaranteed_rarity = CASE WHEN name = 'Basic Pack' THEN 'rare' ELSE 'epic' END;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'card_packs_card_count_range') THEN
        ALTER TABLE public.card_packs ADD CONSTRAINT card_packs_card_count_range CHECK (card_count BETWEEN 1 AND 10);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'card_packs_guaranteed_rarity_valid') THEN
        ALTER TABLE public.card_packs ADD CONSTRAINT card_packs_guaranteed_rarity_valid
            CHECK (guaranteed_rarity IS NULL OR guaranteed_rarity IN ('common', 'uncommon', 'rare', 'epic', 'legendary'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'card_packs_distribution_shape') THEN
        ALTER TABLE public.card_packs ADD CONSTRAINT card_packs_distribution_shape
            CHECK (public._pack_distribution_ok(rarity_distribution));
    END IF;
END
$cols$;
COMMENT ON COLUMN public.card_packs.card_count IS
    'Cards per pack (1-10). Read by buy_pack (2.0); the 1.x purchase always gives 3.';
COMMENT ON COLUMN public.card_packs.guaranteed_rarity IS
    'Rarity of the first card (NULL = no guaranteed card); the other cards are drawn by '
    'rarity_distribution weights. Read by buy_pack (2.0); the 1.x purchase decides by the pack name.';

-- Internal: the card ids of one pack, in order. Same draws as the 1.x
-- generate_pack_cards (same queries, same order of random() calls), but the count
-- and the guarantee come from the row instead of the pack name. A slot whose rarity
-- has no card stops the purchase (pack_unavailable) instead of giving fewer cards.
CREATE OR REPLACE FUNCTION public._pack_cards(p_pack_id integer)
RETURNS TABLE (card_id integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_count      integer;
    v_guaranteed text;
    v_dist       jsonb;
    v_rarities   text[] := ARRAY[]::text[];
    v_weights    float8[] := ARRAY[]::float8[];
    v_total      float8 := 0;
    v_pick       float8;
    v_cum        float8;
    v_rarity     text;
    v_w          record;
BEGIN
    SELECT cp.card_count, cp.guaranteed_rarity, cp.rarity_distribution
      INTO v_count, v_guaranteed, v_dist
      FROM public.card_packs cp WHERE cp.id = p_pack_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'unknown_pack' USING ERRCODE = 'P0001';
    END IF;

    IF v_guaranteed IS NOT NULL THEN
        RETURN QUERY SELECT c.id FROM public.cards c WHERE c.rarity = v_guaranteed ORDER BY random() LIMIT 1;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'pack_unavailable' USING ERRCODE = 'P0001',
                DETAIL = format('no card of rarity %s', v_guaranteed);
        END IF;
        v_count := v_count - 1;
    END IF;

    FOR v_w IN SELECT e.key AS rarity, e.value::float8 AS weight FROM jsonb_each_text(v_dist) e LOOP
        v_rarities := array_append(v_rarities, v_w.rarity);
        v_weights := array_append(v_weights, v_w.weight);
        v_total := v_total + v_w.weight;
    END LOOP;

    FOR i IN 1..v_count LOOP
        v_pick := random() * v_total;
        v_cum := 0;
        v_rarity := NULL;
        FOR j IN 1..array_length(v_rarities, 1) LOOP
            v_cum := v_cum + v_weights[j];
            IF v_pick <= v_cum THEN
                v_rarity := v_rarities[j];
                EXIT;
            END IF;
        END LOOP;
        RETURN QUERY SELECT c.id FROM public.cards c WHERE c.rarity = v_rarity ORDER BY random() LIMIT 1;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'pack_unavailable' USING ERRCODE = 'P0001',
                DETAIL = format('no card of rarity %s', COALESCE(v_rarity, '(none)'));
        END IF;
    END LOOP;
END;
$fn$;
REVOKE ALL ON FUNCTION public._pack_cards(integer) FROM PUBLIC, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- buy_pack(p_pack_id) -> { packId, cards: [card + isNew], goldBalance, cardBack | null }
--   card = { id, name, mana_cost, attack, health, effect, image, rarity, type,
--            isNew (first copy), owned (copies now owned) }
--   Errors: not_signed_in, unknown_pack, not_enough_gold, pack_unavailable (a
--   rarity of the pack has no card; nothing is paid)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.buy_pack(p_pack_id integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid     uuid := public._require_uid();
    v_price   integer;
    v_balance integer;
    v_card    record;
    v_owned   integer;
    v_cards   jsonb := '[]'::jsonb;
    v_back    jsonb;
BEGIN
    SELECT cp.price INTO v_price FROM public.card_packs cp WHERE cp.id = p_pack_id;
    IF v_price IS NULL THEN
        RAISE EXCEPTION 'unknown_pack' USING ERRCODE = 'P0001';
    END IF;

    -- Pay first: one atomic UPDATE; concurrent purchases queue on the wallet row.
    v_balance := public._gold_change(v_uid, -v_price, 'pack_purchase', p_pack_id::text);

    FOR v_card IN
        SELECT c.* FROM public._pack_cards(p_pack_id) g
        JOIN public.cards c ON c.id = g.card_id
    LOOP
        INSERT INTO public.player_cards (player_id, card_id, quantity)
        VALUES (v_uid, v_card.id, 1)
        ON CONFLICT (player_id, card_id) DO UPDATE SET quantity = LEAST(GREATEST(public.player_cards.quantity, 0)::bigint + 1, 2147483647)::integer
        RETURNING quantity INTO v_owned;

        v_cards := v_cards || jsonb_build_object(
            'id', v_card.id, 'name', v_card.name, 'mana_cost', v_card.mana_cost,
            'attack', v_card.attack, 'health', v_card.health, 'effect', v_card.effect,
            'image', v_card.image, 'rarity', v_card.rarity, 'type', v_card.type,
            'isNew', v_owned = 1, 'owned', v_owned);
    END LOOP;

    v_back := public._roll_pack_card_back(v_uid, p_pack_id, v_price);

    RETURN jsonb_build_object('packId', p_pack_id, 'cards', v_cards,
                              'goldBalance', v_balance, 'cardBack', v_back);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- Challenges
-- -----------------------------------------------------------------------------
-- Internal: reset expired daily/weekly rows of one player (same rule as the old
-- get_player_challenges: daily after 1 day, weekly after 7 days since last reset).
CREATE OR REPLACE FUNCTION public._reset_expired_challenges(p_player uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $fn$
    UPDATE public.player_challenges pc
       SET progress = 0, completed = false, reward_claimed = false, last_reset = now()
      FROM public.challenges c
     WHERE pc.challenge_id = c.id
       AND pc.player_id = p_player
       AND ((c.reset_period = 'daily'  AND pc.last_reset < now() - interval '1 day')
         OR (c.reset_period = 'weekly' AND pc.last_reset < now() - interval '7 days'));
$fn$;

-- get_my_challenges() -> rows (same columns as the old get_player_challenges, plus resets_at)
CREATE OR REPLACE FUNCTION public.get_my_challenges()
RETURNS TABLE (challenge_id integer, player_id uuid, progress integer, completed boolean,
               last_reset timestamptz, reward_claimed boolean, challenge_name text,
               challenge_description text, challenge_reward integer, challenge_condition_type text,
               challenge_condition_value integer, challenge_reset_period text, resets_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid uuid := public._require_uid();
BEGIN
    PERFORM public._reset_expired_challenges(v_uid);
    RETURN QUERY
    SELECT c.id, pc.player_id, pc.progress, pc.completed, pc.last_reset, pc.reward_claimed,
           c.name, c.description, c.reward_gold, c.condition_type, c.condition_value, c.reset_period,
           CASE c.reset_period WHEN 'daily'  THEN pc.last_reset + interval '1 day'
                               WHEN 'weekly' THEN pc.last_reset + interval '7 days' END
    FROM public.player_challenges pc
    JOIN public.challenges c ON c.id = pc.challenge_id
    WHERE pc.player_id = v_uid
    ORDER BY c.id;
END;
$fn$;

-- accept_challenge(p_challenge_id) -> { challengeId, progress, completed }
-- Errors: not_signed_in, unknown_challenge, already_accepted
CREATE OR REPLACE FUNCTION public.accept_challenge(p_challenge_id integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid uuid := public._require_uid();
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.challenges c WHERE c.id = p_challenge_id) THEN
        RAISE EXCEPTION 'unknown_challenge' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.player_challenges (player_id, challenge_id, progress, completed, last_reset, reward_claimed)
    VALUES (v_uid, p_challenge_id, 0, false, now(), false)
    ON CONFLICT (player_id, challenge_id) DO NOTHING;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'already_accepted' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object('challengeId', p_challenge_id, 'progress', 0, 'completed', false);
END;
$fn$;

-- claim_challenge(p_challenge_id) -> { challengeId, gold, goldBalance, unlockedCardBacks: [...] }
-- Pays once. Daily/weekly rows stay (claimed) until their reset; one-off challenges
-- are removed so they can be accepted again (as in 1.x).
-- Errors: not_signed_in, not_claimable (not accepted, not completed, or already claimed)
CREATE OR REPLACE FUNCTION public.claim_challenge(p_challenge_id integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid     uuid := public._require_uid();
    v_ch      public.challenges%ROWTYPE;
    v_balance integer;
    v_backs   jsonb;
BEGIN
    SELECT * INTO v_ch FROM public.challenges c WHERE c.id = p_challenge_id;

    -- Lock order wallet -> challenge rows, the same as record_match_result, so a
    -- claim and a match ending at the same moment cannot deadlock.
    PERFORM 1 FROM public.player_currency pc WHERE pc.player_id = v_uid FOR NO KEY UPDATE;

    -- The conditional UPDATE is the lock: a second claim at the same moment waits,
    -- then finds reward_claimed = true and fails.
    UPDATE public.player_challenges pc
       SET reward_claimed = true
     WHERE pc.player_id = v_uid AND pc.challenge_id = p_challenge_id
       AND pc.completed IS TRUE AND pc.reward_claimed IS NOT TRUE;   -- (both columns are nullable in 1.x)
    IF NOT FOUND OR v_ch.id IS NULL THEN
        RAISE EXCEPTION 'not_claimable' USING ERRCODE = 'P0001';
    END IF;

    v_balance := public._gold_change(v_uid, v_ch.reward_gold, 'challenge_reward', v_ch.id::text);

    INSERT INTO public.player_progress (player_id) VALUES (v_uid) ON CONFLICT (player_id) DO NOTHING;
    UPDATE public.player_progress pp
       SET daily_challenge_claims  = pp.daily_challenge_claims  + CASE WHEN v_ch.reset_period = 'daily'  THEN 1 ELSE 0 END,
           weekly_challenge_claims = pp.weekly_challenge_claims + CASE WHEN v_ch.reset_period = 'weekly' THEN 1 ELSE 0 END,
           total_challenge_claims  = pp.total_challenge_claims + 1,
           updated_at = now()
     WHERE pp.player_id = v_uid;
    v_backs := public._evaluate_card_back_unlocks(v_uid);

    IF v_ch.reset_period IS NULL THEN
        DELETE FROM public.player_challenges WHERE player_id = v_uid AND challenge_id = v_ch.id;
    END IF;

    RETURN jsonb_build_object('challengeId', v_ch.id, 'gold', v_ch.reward_gold,
                              'goldBalance', v_balance, 'unlockedCardBacks', v_backs);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- Decks
-- -----------------------------------------------------------------------------
-- save_deck(p_deck_id | null, p_name, p_cards, p_make_active) -> { deckId, isActive }
--   p_cards = [ { "cardId": 7, "quantity": 2 }, ... ]  (duplicate cardIds are summed;
--   whole numbers only - 2 and 2.0 are accepted, 1.5 or "2" are invalid_cards)
--   A new deck becomes active if p_make_active or if the player has no active deck.
--   An active deck stays active when edited. All or nothing: a refused save
--   changes nothing.
-- Errors: not_signed_in, deck_not_found, deck_name_invalid (1-40 characters),
--   invalid_cards (not an array of {cardId, quantity} whole numbers, max 100
--   entries), unknown_card, too_many_copies, legendary_limit, deck_size (not
--   exactly 30), card_not_owned, deck_limit (20 decks)
CREATE OR REPLACE FUNCTION public.save_deck(p_deck_id uuid, p_name text, p_cards jsonb,
                                            p_make_active boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid     uuid := public._require_uid();
    v_name    text := btrim(COALESCE(p_name, ''));
    v_deck    uuid := p_deck_id;
    v_active  boolean;
    v_problem text;
    v_ids     integer[];
    v_qty     integer[];
BEGIN
    -- invisible / control characters (Unicode Cc, Cf, Zl, Zp: tabs, line breaks, zero-width
    -- and direction marks...), explicit and locale-independent (not [[:cntrl:]]); the 2.0
    -- client refuses a superset. Emoji joined with U+200D and text with U+200C are refused
    -- too (both joiners are Cf). Needs standard_conforming_strings = on (the default).
    IF char_length(v_name) NOT BETWEEN 1 AND 40
       OR v_name ~ '[\u0000-\u001F\u007F-\u009F\u00AD\u0600-\u0605\u061C\u06DD\u070F\u08E2\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]' THEN
        RAISE EXCEPTION 'deck_name_invalid' USING ERRCODE = 'P0001';
    END IF;
    -- Shape check first; each CASE branch only casts what it has checked is a number.
    IF p_cards IS NULL OR jsonb_typeof(p_cards) <> 'array' OR jsonb_array_length(p_cards) > 100
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_cards) e
                  WHERE CASE WHEN jsonb_typeof(e) <> 'object' THEN true
                             WHEN jsonb_typeof(e -> 'cardId') IS DISTINCT FROM 'number'
                               OR jsonb_typeof(e -> 'quantity') IS DISTINCT FROM 'number' THEN true
                             ELSE (e -> 'cardId')::numeric <> trunc((e -> 'cardId')::numeric)
                               OR (e -> 'quantity')::numeric <> trunc((e -> 'quantity')::numeric)
                               OR abs((e -> 'cardId')::numeric) > 2147483647
                               OR abs((e -> 'quantity')::numeric) > 1000
                        END) THEN
        RAISE EXCEPTION 'invalid_cards' USING ERRCODE = 'P0001';
    END IF;

    -- Serialise all deck changes of this player (concurrent saves / deck limit).
    PERFORM 1 FROM public.profiles p WHERE p.id = v_uid FOR NO KEY UPDATE;

    -- (via numeric: a JSON 2.0 is the whole number 2)
    SELECT array_agg(x.card_id ORDER BY x.card_id), array_agg(x.quantity ORDER BY x.card_id)
      INTO v_ids, v_qty
      FROM (SELECT (e -> 'cardId')::numeric::integer AS card_id,
                   sum((e -> 'quantity')::numeric::integer)::integer AS quantity
            FROM jsonb_array_elements(p_cards) e GROUP BY 1) x;

    v_problem := CASE
        WHEN EXISTS (SELECT 1 FROM unnest(v_ids) i(card_id)
                     LEFT JOIN public.cards c ON c.id = i.card_id WHERE c.id IS NULL) THEN 'unknown_card'
        WHEN EXISTS (SELECT 1 FROM unnest(v_qty) q(quantity) WHERE q.quantity < 1 OR q.quantity > 2) THEN 'too_many_copies'
        WHEN EXISTS (SELECT 1 FROM unnest(v_ids, v_qty) i(card_id, quantity) JOIN public.cards c ON c.id = i.card_id
                     WHERE c.rarity = 'legendary' AND i.quantity > 1) THEN 'legendary_limit'
        WHEN (SELECT COALESCE(sum(q.quantity), 0) FROM unnest(v_qty) q(quantity)) <> 30 THEN 'deck_size'
        WHEN EXISTS (SELECT 1 FROM unnest(v_ids, v_qty) i(card_id, quantity)
                     LEFT JOIN public.player_cards pc ON pc.player_id = v_uid AND pc.card_id = i.card_id
                     WHERE i.quantity > COALESCE(pc.quantity, 0)) THEN 'card_not_owned'
    END;
    IF v_problem IS NOT NULL THEN
        RAISE EXCEPTION '%', v_problem USING ERRCODE = 'P0001';
    END IF;

    IF v_deck IS NULL THEN
        IF (SELECT count(*) FROM public.decks d WHERE d.user_id = v_uid) >= 20 THEN
            RAISE EXCEPTION 'deck_limit' USING ERRCODE = 'P0001';
        END IF;
        INSERT INTO public.decks (user_id, name, is_active) VALUES (v_uid, v_name, false) RETURNING id INTO v_deck;
    ELSE
        UPDATE public.decks SET name = v_name, updated_at = now()
         WHERE id = v_deck AND user_id = v_uid;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'deck_not_found' USING ERRCODE = 'P0001';
        END IF;
        DELETE FROM public.deck_cards WHERE deck_id = v_deck;
    END IF;

    INSERT INTO public.deck_cards (deck_id, card_id, quantity)
    SELECT v_deck, i.card_id, i.quantity FROM unnest(v_ids, v_qty) i(card_id, quantity);

    IF p_make_active OR NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.user_id = v_uid AND d.is_active) THEN
        UPDATE public.decks SET is_active = true WHERE id = v_deck;   -- trigger deactivates the others
    END IF;

    SELECT d.is_active INTO v_active FROM public.decks d WHERE d.id = v_deck;
    RETURN jsonb_build_object('deckId', v_deck, 'isActive', v_active);
END;
$fn$;

-- delete_deck(p_deck_id) -> { deletedId, activeDeckId }
-- If the active deck is deleted, the newest playable deck becomes active; with no
-- playable deck left the player gets a fresh Starter Deck, so a player always has
-- an active deck.
-- Errors: not_signed_in, deck_not_found
CREATE OR REPLACE FUNCTION public.delete_deck(p_deck_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid uuid := public._require_uid();
BEGIN
    PERFORM 1 FROM public.profiles p WHERE p.id = v_uid FOR NO KEY UPDATE;
    DELETE FROM public.decks WHERE id = p_deck_id AND user_id = v_uid;   -- deck_cards cascade
    IF NOT FOUND THEN
        RAISE EXCEPTION 'deck_not_found' USING ERRCODE = 'P0001';
    END IF;
    PERFORM public.ensure_active_deck(v_uid);
    RETURN jsonb_build_object('deletedId', p_deck_id,
                              'activeDeckId', (SELECT d.id FROM public.decks d WHERE d.user_id = v_uid AND d.is_active LIMIT 1));
END;
$fn$;

-- set_active_deck(p_deck_id) -> { activeDeckId }
-- Errors: not_signed_in, deck_not_found, and the deck_problem codes
--   (unknown_card, too_many_copies, legendary_limit, deck_size, card_not_owned)
CREATE OR REPLACE FUNCTION public.set_active_deck(p_deck_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid     uuid := public._require_uid();
    v_problem text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.id = p_deck_id AND d.user_id = v_uid) THEN
        RAISE EXCEPTION 'deck_not_found' USING ERRCODE = 'P0001';
    END IF;
    v_problem := public.deck_problem(p_deck_id);
    IF v_problem IS NOT NULL THEN
        RAISE EXCEPTION '%', v_problem USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.decks SET is_active = true WHERE id = p_deck_id;
    RETURN jsonb_build_object('activeDeckId', p_deck_id);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- set_hero(p_hero_id) -> { heroId }      Errors: not_signed_in, unknown_hero
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_hero(p_hero_id integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
    v_uid uuid := public._require_uid();
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.heroes h WHERE h.id = p_hero_id) THEN
        RAISE EXCEPTION 'unknown_hero' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.profiles SET hero_id = p_hero_id WHERE id = v_uid;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'profile_missing' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object('heroId', p_hero_id);
END;
$fn$;

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.buy_pack(integer)                         FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._reset_expired_challenges(uuid)           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_my_challenges()                       FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.accept_challenge(integer)                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_challenge(integer)                  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.save_deck(uuid, text, jsonb, boolean)     FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.delete_deck(uuid)                         FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_active_deck(uuid)                     FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_hero(integer)                         FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_challenges()                   TO authenticated;
GRANT EXECUTE ON FUNCTION public.accept_challenge(integer)             TO authenticated;
GRANT EXECUTE ON FUNCTION public.save_deck(uuid, text, jsonb, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_deck(uuid)                     TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_active_deck(uuid)                 TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_hero(integer)                     TO authenticated;
-- buy_pack / claim_challenge: granted to players by b20 (2.0 release), not here.

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
-- Every row must show ok = true. "open now" = players may call it from now on;
-- "opens at b20" = players may NOT call it yet (b20 grants it at the release).
SELECT f.sig || ' (' || CASE WHEN f.open_now THEN 'open now' ELSE 'opens at b20' END || ')' AS "check",
       has_function_privilege('authenticated', f.sig, 'EXECUTE') = f.open_now
       AND NOT has_function_privilege('anon', f.sig, 'EXECUTE')
       AND (SELECT p.prosecdef AND array_to_string(p.proconfig, ',') LIKE '%search_path=""%'
            FROM pg_proc p WHERE p.oid = f.sig::regprocedure) AS ok,
       'SECURITY DEFINER, empty search_path, never anon' AS detail
FROM (VALUES ('public.get_my_challenges()', true), ('public.accept_challenge(integer)', true),
             ('public.save_deck(uuid,text,jsonb,boolean)', true), ('public.delete_deck(uuid)', true),
             ('public.set_active_deck(uuid)', true), ('public.set_hero(integer)', true),
             ('public.get_my_card_backs()', true), ('public.ensure_my_profile()', true),
             ('public.accept_terms(text,text,boolean)', true), ('public.set_username(text)', true),
             ('public.buy_pack(integer)', false), ('public.claim_challenge(integer)', false),
             ('public.buy_card_back(integer)', false), ('public.equip_card_back(integer)', false)) AS f(sig, open_now)
UNION ALL
SELECT 'card_packs: every pack has card_count, guaranteed_rarity and rarity_distribution checked by the database',
       (SELECT count(*) = 3 FROM pg_constraint
         WHERE conname IN ('card_packs_card_count_range', 'card_packs_guaranteed_rarity_valid',
                           'card_packs_distribution_shape') AND convalidated)
       AND NOT has_function_privilege('authenticated', 'public._pack_cards(integer)', 'EXECUTE')
       AND NOT has_function_privilege('anon', 'public._pack_cards(integer)', 'EXECUTE'),
       (SELECT string_agg(name || ': ' || card_count || ' cards, first ' || COALESCE(guaranteed_rarity, 'not guaranteed'),
                          '; ' ORDER BY id) FROM public.card_packs);


-- =============================================================================
-- ROLLBACK (commented)
-- =============================================================================
-- BEGIN;
-- DROP FUNCTION IF EXISTS public.set_hero(integer);
-- DROP FUNCTION IF EXISTS public.set_active_deck(uuid);
-- DROP FUNCTION IF EXISTS public.delete_deck(uuid);
-- DROP FUNCTION IF EXISTS public.save_deck(uuid, text, jsonb, boolean);
-- DROP FUNCTION IF EXISTS public.claim_challenge(integer);
-- DROP FUNCTION IF EXISTS public.accept_challenge(integer);
-- DROP FUNCTION IF EXISTS public.get_my_challenges();
-- DROP FUNCTION IF EXISTS public._reset_expired_challenges(uuid);
-- DROP FUNCTION IF EXISTS public.buy_pack(integer);
-- DROP FUNCTION IF EXISTS public._pack_cards(integer);
-- ALTER TABLE public.card_packs DROP CONSTRAINT IF EXISTS card_packs_distribution_shape;
-- ALTER TABLE public.card_packs DROP CONSTRAINT IF EXISTS card_packs_guaranteed_rarity_valid;
-- ALTER TABLE public.card_packs DROP CONSTRAINT IF EXISTS card_packs_card_count_range;
-- ALTER TABLE public.card_packs DROP COLUMN IF EXISTS guaranteed_rarity;
-- ALTER TABLE public.card_packs DROP COLUMN IF EXISTS card_count;
-- DROP FUNCTION IF EXISTS public._pack_distribution_ok(jsonb);
-- COMMIT;
