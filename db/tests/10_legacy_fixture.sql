-- =============================================================================
-- Local test only: players as they exist in production before 2.0
-- (run as superuser after the dump, 20250429_add_new_cards.sql and phase 0).
-- =============================================================================
\set ON_ERROR_STOP 1
SET client_min_messages = warning;

-- A 1.x account: login + profile (the profile triggers give 16 starter cards x2 and 500 gold).
CREATE FUNCTION test.legacy_player(p_name text, p_username text, p_age interval) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
    v_id uuid := test.new_login(p_name, jsonb_build_object('username', p_username), now() - p_age);
BEGIN
    INSERT INTO public.profiles (id, username, created_at, updated_at)
    VALUES (v_id, p_username, now() - p_age, now() - p_age);
    RETURN v_id;
END
$$;

-- A deck saved by the 1.x client (direct table writes).
CREATE FUNCTION test.legacy_deck(p_owner text, p_name text, p_active boolean, p_ids int[], p_qty int,
                                 p_age interval DEFAULT '10 days') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
    v_deck uuid;
BEGIN
    INSERT INTO public.decks (user_id, name, is_active, created_at, updated_at)
    VALUES (test.u(p_owner), p_name, false, now() - p_age, now() - p_age) RETURNING id INTO v_deck;
    INSERT INTO public.deck_cards (deck_id, card_id, quantity) SELECT v_deck, c, p_qty FROM unnest(p_ids) c;
    IF p_active THEN
        UPDATE public.decks SET is_active = true, updated_at = now() - p_age WHERE id = v_deck;
    END IF;
    RETURN v_deck;
END
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA test TO PUBLIC;

-- 15 of the 16 sign-up cards x2 = a legal 30-card 1.x deck (contains Arcane Explosion 18)
INSERT INTO test.kv VALUES ('deck15', to_jsonb(ARRAY[1,2,3,4,5,7,8,9,10,11,15,18,32,38,39]));

SELECT test.legacy_player('Alice', 'Alice', '400 days');          -- active legal deck
SELECT test.legacy_deck('Alice', 'Alice main', true,
                        ARRAY(SELECT jsonb_array_elements_text(v)::int FROM test.kv WHERE k = 'deck15'), 2);
SELECT test.legacy_player('Bob', 'Bob', '300 days');              -- no deck at all
SELECT test.legacy_player('Carol', 'Carol', '200 days');          -- legal decks, none active
SELECT test.legacy_deck('Carol', 'Carol old', false,
                        ARRAY(SELECT jsonb_array_elements_text(v)::int FROM test.kv WHERE k = 'deck15'), 2, '50 days');
SELECT test.legacy_deck('Carol', 'Carol new', false,
                        ARRAY(SELECT jsonb_array_elements_text(v)::int FROM test.kv WHERE k = 'deck15'), 2, '5 days');
SELECT test.legacy_player('Dave', 'Dave', '150 days');            -- only an unfinished 20-card deck
SELECT test.legacy_deck('Dave', 'Dave draft', false, ARRAY[1,2,3,4,5,7,8,9,10,11], 2);
SELECT test.legacy_player('Eve', 'Eve', '1000 days');             -- account older than the starter-card trigger
DELETE FROM public.player_cards WHERE player_id = test.u('Eve');
INSERT INTO public.player_cards (player_id, card_id, quantity) VALUES (test.u('Eve'), 7, 1);  -- 1 Fireball

-- usernames the 1.x client allowed
SELECT test.legacy_player('U_space',    'John Doe',  '90 days');
SELECT test.legacy_player('U_accent',   'Tomáš',     '89 days');
SELECT test.legacy_player('U_short',    'ab',        '88 days');
SELECT test.legacy_player('U_admin',    'admin',     '87 days');
SELECT test.legacy_player('U_html',     'X<b>y</b>', '86 days');
SELECT test.legacy_player('U_merlin_old', 'merlin',  '85 days');
SELECT test.legacy_player('U_merlin_new', 'Merlin',  '84 days');
SELECT test.legacy_player('U_ai',       'Ignis',     '83 days');
SELECT test.legacy_player('U_long',     'a_very_long_username_beyond_limit', '82 days');
SELECT test.legacy_player('U_admin1',   'Admin1',    '81 days');   -- reserved word + digit
SELECT test.legacy_player('U_badminton', 'Badminton', '80 days');  -- contains "admin", allowed

-- an economy outlier and a failed 1.x sign-up (login without profile)
SELECT test.legacy_player('Rich', 'Rich', '500 days');
UPDATE public.player_currency SET gold_amount = 498300 WHERE player_id = test.u('Rich');
SELECT test.new_login('Ghost', '{"username": "Ghost"}', now() - interval '60 days');

-- a 1.x PvP history row
INSERT INTO public.game_history (player_id, opponent_id, winner_id, game_duration, player_deck, opponent_deck)
VALUES (test.u('Alice'), test.u('Bob'), test.u('Alice'), '312 seconds', '[]', '[]');

SELECT test.check('fixture: players without any deck = Bob, Eve and the 11 username players + Rich',
                  (SELECT count(*) FROM public.profiles p WHERE NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.user_id = p.id)) = 14);
SELECT test.check('fixture: players with decks but none active = Carol, Dave',
                  (SELECT count(*) FROM public.profiles p WHERE EXISTS (SELECT 1 FROM public.decks d WHERE d.user_id = p.id)
                     AND NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.user_id = p.id AND d.is_active)) = 2);
SELECT test.check('fixture: one login without profile', (SELECT count(*) FROM auth.users u
                  WHERE NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = u.id)) = 1);
