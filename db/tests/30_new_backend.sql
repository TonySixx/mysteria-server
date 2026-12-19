-- =============================================================================
-- Local test only: the 2.0 backend after the "a" migrations (applied twice),
-- BEFORE the release migrations b10/b20.
-- Run as superuser. Client calls run as role authenticated with the player's
-- claims; game-server calls as role service_role.
-- buy_pack, claim_challenge, buy_card_back and equip_card_back are closed for
-- players until b20: this file proves that, and tests their logic as the
-- superuser with the player's login (auth.uid() = the player), which is exactly
-- what they do once b20 opens them (50_after_release.sql calls them as players).
-- =============================================================================
\set ON_ERROR_STOP 1
SET client_min_messages = notice;

-- =============================================================================
-- A. Starter deck backfill (a20 ran twice)
-- =============================================================================
SELECT test.check('backfill: every profile has exactly one active deck and it is playable',
       NOT EXISTS (SELECT 1 FROM public.profiles p
                   WHERE (SELECT count(*) FROM public.decks d WHERE d.user_id = p.id AND d.is_active) <> 1)
       AND NOT EXISTS (SELECT 1 FROM public.decks d WHERE d.is_active AND public.deck_problem(d.id) IS NOT NULL));
SELECT test.check('backfill: zero-deck player (Bob) got the active Starter Deck, 30 cards',
       (SELECT count(*) FROM public.decks WHERE user_id = test.u('Bob')) = 1
       AND (SELECT d.name = 'Starter Deck' AND d.is_active AND public.deck_problem(d.id) IS NULL
            FROM public.decks d WHERE d.user_id = test.u('Bob'))
       AND (SELECT sum(dc.quantity) FROM public.deck_cards dc JOIN public.decks d ON d.id = dc.deck_id
            WHERE d.user_id = test.u('Bob')) = 30);
SELECT test.check('backfill: decks but none active (Carol) -> newest playable deck activated, no Starter Deck',
       (SELECT string_agg(name || '=' || is_active, ',' ORDER BY name) FROM public.decks WHERE user_id = test.u('Carol'))
       = 'Carol new=true,Carol old=false');
SELECT test.check('backfill: only an unplayable deck (Dave) -> Starter Deck active, draft kept',
       (SELECT string_agg(name || '=' || is_active, ',' ORDER BY name) FROM public.decks WHERE user_id = test.u('Dave'))
       = 'Dave draft=false,Starter Deck=true');
SELECT test.check('backfill: account without starter cards (Eve) topped up to the deck (Fireball 1 -> 2)',
       (SELECT quantity FROM public.player_cards WHERE player_id = test.u('Eve') AND card_id = 7) = 2
       AND NOT EXISTS (SELECT 1 FROM public.starter_deck_cards() s
                       LEFT JOIN public.player_cards pc ON pc.player_id = test.u('Eve') AND pc.card_id = s.card_id
                       WHERE COALESCE(pc.quantity, 0) < s.quantity));
SELECT test.check('backfill: player with an active deck (Alice) untouched',
       (SELECT string_agg(name || '=' || is_active, ',') FROM public.decks WHERE user_id = test.u('Alice')) = 'Alice main=true');
SELECT test.check('backfill: idempotent (second run created nothing; no player has two Starter Decks)',
       NOT EXISTS (SELECT user_id FROM public.decks WHERE name = 'Starter Deck' GROUP BY user_id HAVING count(*) > 1)
       AND (SELECT bool_and(public.ensure_active_deck(id) = 'already_active') FROM public.profiles));
SELECT test.check('starter deck = the agreed list (15 cards x2, no Arcane Explosion)',
       (SELECT array_agg(card_id ORDER BY card_id) FROM public.starter_deck_cards())
       = ARRAY[1,2,3,4,5,7,8,9,10,11,15,32,38,39,45]);
SELECT test.check('every Starter Deck the backfill created is listed for the rollback (and only those)',
       (SELECT count(*) FROM public.starter_decks_created) = (SELECT count(*) FROM public.decks WHERE name = 'Starter Deck')
       AND NOT EXISTS (SELECT 1 FROM public.starter_decks_created s JOIN public.decks d ON d.id = s.deck_id
                       WHERE d.name <> 'Starter Deck'));
SELECT test.check('every profile has a wallet (a10)',
       NOT EXISTS (SELECT 1 FROM public.profiles p
                   WHERE NOT EXISTS (SELECT 1 FROM public.player_currency pc WHERE pc.player_id = p.id)));

-- =============================================================================
-- B. Sign-up from the 2.0 client (trigger on auth.users, as the auth service)
-- =============================================================================
SET ROLE supabase_auth_admin;
SELECT test.signup20('Neo');
SELECT test.signup20('Trin');
SELECT test.signup20('Weird', 'Mr <b>');
SELECT test.signup20('NeoCase', 'NEO');
SELECT test.signup20('Minor', 'Minor', false);
SELECT test.new_login('BadMeta', '{"username": "BadMeta", "legal": {"terms_version": "1.0", "privacy_version": "1.0", "age_confirmed": "maybe"}}');
SELECT test.new_login('OldCli', '{"username": "OldCli"}');
RESET ROLE;

SELECT test.check('2.0 sign-up: profile, 500 gold, 16 starter cards x2, active 30-card Starter Deck',
       (SELECT username FROM public.profiles WHERE id = test.u('Neo')) = 'Neo'
       AND test.gold('Neo') = 500
       AND (SELECT count(*) FROM public.player_cards WHERE player_id = test.u('Neo') AND quantity = 2) = 16
       AND (SELECT d.name = 'Starter Deck' AND public.deck_problem(d.id) IS NULL FROM public.decks d
            WHERE d.user_id = test.u('Neo') AND d.is_active));
SELECT test.check('2.0 sign-up: acceptance recorded (registration, server time), card back 1, ledger signup 500',
       (SELECT count(*) FROM public.legal_acceptances WHERE user_id = test.u('Neo') AND source = 'registration'
          AND terms_version = '1.0' AND accepted_at > now() - interval '1 minute') = 1
       AND (SELECT card_back_id FROM public.profiles WHERE id = test.u('Neo')) = 1
       AND (SELECT sum(delta) FROM public.gold_transactions WHERE player_id = test.u('Neo') AND reason = 'signup') = 500);
SELECT test.check('2.0 sign-up: invalid name adjusted ("Mr <b>" -> "Mr_b") and logged',
       (SELECT username FROM public.profiles WHERE id = test.u('Weird')) = 'Mr_b'
       AND EXISTS (SELECT 1 FROM public.username_changes WHERE player_id = test.u('Weird') AND reason = 'signup_adjusted'),
       (SELECT username FROM public.profiles WHERE id = test.u('Weird')));
SELECT test.check('2.0 sign-up: case duplicate "NEO" of "Neo" gets a suffix',
       (SELECT username ~ '^NEO_[0-9]{4}$' FROM public.profiles WHERE id = test.u('NeoCase')),
       (SELECT username FROM public.profiles WHERE id = test.u('NeoCase')));
SELECT test.check('2.0 sign-up: without the age confirmation -> profile but no acceptance',
       EXISTS (SELECT 1 FROM public.profiles WHERE id = test.u('Minor'))
       AND NOT EXISTS (SELECT 1 FROM public.legal_acceptances WHERE user_id = test.u('Minor')));
SELECT test.check('2.0 sign-up: malformed metadata never blocks the sign-up (login + profile exist)',
       EXISTS (SELECT 1 FROM auth.users WHERE id = test.u('BadMeta'))
       AND EXISTS (SELECT 1 FROM public.profiles WHERE id = test.u('BadMeta')));
SELECT test.check('1.x sign-up request (no acceptance) leaves profile creation to create_profile',
       EXISTS (SELECT 1 FROM auth.users WHERE id = test.u('OldCli'))
       AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = test.u('OldCli')));

-- ensure_my_profile: repairs the failed 1.x sign-up (Ghost) and is idempotent
SELECT test.login('Ghost');
SET ROLE authenticated;
SELECT test.put('ghost1', public.ensure_my_profile());
SELECT test.put('ghost2', public.ensure_my_profile());
RESET ROLE;
SELECT test.check('ensure_my_profile: creates the missing profile (username from metadata) with starter deck',
       (test.get('ghost1') ->> 'created')::boolean AND test.get('ghost1') #>> '{profile,username}' = 'Ghost'
       AND (test.get('ghost1') ->> 'gold')::int = 500
       AND EXISTS (SELECT 1 FROM public.decks WHERE user_id = test.u('Ghost') AND is_active),
       test.get('ghost1')::text);
SELECT test.check('ensure_my_profile: second call changes nothing, needsAcceptance = true (no acceptance yet)',
       NOT (test.get('ghost2') ->> 'created')::boolean
       AND (test.get('ghost2') #>> '{legal,needsAcceptance}')::boolean
       AND (SELECT count(*) FROM public.profiles WHERE id = test.u('Ghost')) = 1);

-- a 2.0 registration on a project without the auth trigger: ensure_my_profile does it,
-- and the acceptance counts as 'registration' because THIS call created the profile
ALTER TABLE auth.users DISABLE TRIGGER on_auth_user_created;
SELECT test.signup20('NoTrig');
ALTER TABLE auth.users ENABLE TRIGGER on_auth_user_created;
SELECT test.login('NoTrig');
SET ROLE authenticated;
SELECT test.put('notrig', public.ensure_my_profile());
RESET ROLE;
SELECT test.check('ensure_my_profile without the auth trigger: profile created, acceptance recorded as registration',
       (test.get('notrig') ->> 'created')::boolean AND (test.get('notrig') #>> '{legal,accepted}')::boolean
       AND (SELECT source FROM public.legal_acceptances WHERE user_id = test.u('NoTrig')) = 'registration');

-- =============================================================================
-- C. Legal acceptance and the match loadout
-- =============================================================================
SET ROLE service_role;
SELECT test.put('lo_alice_before', public.get_match_loadout(test.u('Alice')));
SELECT test.put('lo_neo', public.get_match_loadout(test.u('Neo')));
RESET ROLE;
SELECT test.check('loadout: legacy player without acceptance -> ok=false, legal_acceptance_required',
       NOT (test.get('lo_alice_before') ->> 'ok')::boolean
       AND test.get('lo_alice_before') ->> 'error' = 'legal_acceptance_required');
SELECT test.check('loadout: 2.0 player -> ok, username, hero, card back, active deck of 30',
       (test.get('lo_neo') ->> 'ok')::boolean AND test.get('lo_neo') ->> 'username' = 'Neo'
       AND test.get('lo_neo') #>> '{hero,name}' = 'Fire Mage'
       AND test.get('lo_neo') #>> '{cardBack,slug}' = 'sanctum-seal'
       AND test.get('lo_neo') #>> '{deck,source}' = 'active'
       AND (test.get('lo_neo') #>> '{deck,total}')::int = 30
       AND jsonb_array_length(test.get('lo_neo') #> '{deck,cards}') = 15);

SELECT test.login('Alice');
SET ROLE authenticated;
SELECT test.raises('accept_terms: wrong version -> legal_version_mismatch',
                   $$SELECT public.accept_terms('0.9', '1.0', true)$$, 'legal_version_mismatch');
SELECT test.raises('accept_terms: no age confirmation -> age_not_confirmed',
                   $$SELECT public.accept_terms('1.0', '1.0', false)$$, 'age_not_confirmed');
SELECT test.check('accept_terms: current versions -> accepted',
       (public.accept_terms('1.0', '1.0', true) ->> 'accepted')::boolean);
SELECT test.check('accept_terms: repeated call adds no second row',
       ((public.accept_terms('1.0', '1.0', true) ->> 'accepted')::boolean)
       AND (SELECT count(*) FROM public.legal_acceptances WHERE user_id = test.u('Alice')) = 1);
SELECT test.check('legal_acceptances: player sees only own rows',
       (SELECT count(DISTINCT user_id) FROM public.legal_acceptances) = 1);
RESET ROLE;
SET ROLE service_role;
SELECT test.check('loadout: after acceptance ok=true',
       (public.get_match_loadout(test.u('Alice')) ->> 'ok')::boolean);
RESET ROLE;

-- mirror of the login-prompt metadata (client: auth.updateUser, then ensure_my_profile).
-- The metadata claims "registration"; the database ignores that claim (profile existed).
UPDATE auth.users SET raw_user_meta_data = raw_user_meta_data || jsonb_build_object('legal',
       jsonb_build_object('terms_version', '1.0', 'privacy_version', '1.0', 'age_confirmed', true, 'source', 'registration'))
 WHERE id = test.u('Bob');
SELECT test.login('Bob');
SET ROLE authenticated;
SELECT test.put('bob_ensure', public.ensure_my_profile());
SELECT test.check('ensure_my_profile mirrors an acceptance from user metadata; source decided by the server (login_prompt)',
       (test.get('bob_ensure') #>> '{legal,accepted}')::boolean
       AND (SELECT source FROM public.legal_acceptances WHERE user_id = test.u('Bob')) = 'login_prompt');
RESET ROLE;

-- =============================================================================
-- D. Usernames
-- =============================================================================
SELECT test.logout();
SET ROLE anon;
SELECT test.check('check_username (anon): taken ignoring case, rules, available',
       public.check_username('Neo') ->> 'problem' = 'taken'
       AND public.check_username('nEo') ->> 'problem' = 'taken'
       AND public.check_username('ab') ->> 'problem' = 'too_short'
       AND public.check_username('admin') ->> 'problem' = 'reserved'
       AND public.check_username('Ragna_Ironfist') ->> 'problem' = 'reserved'
       AND public.check_username('x y') ->> 'problem' = 'invalid_characters'
       AND public.check_username('<script>') ->> 'problem' = 'invalid_characters'
       AND public.check_username('abcdefghijklmnopqrstu') ->> 'problem' = 'too_long'
       AND (public.check_username('Fresh_Name-1') ->> 'available')::boolean);
SELECT test.check('reserved words also with digits, "_" or "-" added; ordinary words containing one are fine',
       public.username_problem('Admin1') = 'reserved' AND public.username_problem('Moderator1') = 'reserved'
       AND public.username_problem('Mod_2') = 'reserved' AND public.username_problem('Mysteria1') = 'reserved'
       AND public.username_problem('Nyx-the-Seer') = 'reserved' AND public.username_problem('Sister_Maren') = 'reserved'
       AND public.username_problem('Bot99') = 'reserved' AND public.username_problem('_moderator_') IS NOT NULL
       AND public.username_problem('Badminton') IS NULL AND public.username_problem('Nyxie') IS NULL
       AND public.username_problem('Robot_Wars') IS NULL AND public.username_problem('12345') IS NULL);
SELECT test.check('reserved: whole name, or a staff word as the first part; a short word inside a longer name is fine',
       public.username_problem('A_I') = 'reserved' AND public.username_problem('AI1') = 'reserved'
       AND public.username_problem('Admin_Bob') = 'reserved' AND public.username_problem('Admin1-Bob') = 'reserved'
       AND public.username_problem('Mysteria_Team') = 'reserved' AND public.username_problem('Official-News') = 'reserved'
       AND public.username_problem('administrator_x') = 'reserved'
       AND public.username_problem('Ai-Lin') IS NULL AND public.username_problem('cool-ai') IS NULL
       AND public.username_problem('AI_Player') IS NULL AND public.username_problem('Kaiser') IS NULL
       AND public.username_problem('Bob_Admin') IS NULL AND public.username_problem('Supporter') IS NULL
       AND public.username_problem('Modest') IS NULL AND public.username_problem('Botanist') IS NULL);
RESET ROLE;
SELECT test.check('clean-up keeps Latin letters (Polish, Nordic, German, French, Hungarian, Romanian, Turkish, Spanish)',
       public._sanitize_username('Łukasz') = 'Lukasz' AND public._sanitize_username('Ørjan') = 'Orjan'
       AND public._sanitize_username('Straße') = 'Strasse' AND public._sanitize_username('Æsir') = 'AEsir'
       AND public._sanitize_username('Œuvre') = 'OEuvre' AND public._sanitize_username('Þór') = 'Thor'
       AND public._sanitize_username('Đorđe') = 'Dorde' AND public._sanitize_username('Iğdır') = 'Igdir'
       AND public._sanitize_username('Ștefan Țepeș') = 'Stefan_Tepes' AND public._sanitize_username('Şahin') = 'Sahin'
       AND public._sanitize_username('Erdős Pál') = 'Erdos_Pal' AND public._sanitize_username('Zoë Façade') = 'Zoe_Facade'
       AND public._sanitize_username('João Peña') = 'Joao_Pena' AND public._sanitize_username('Åsa Ågren') = 'Asa_Agren'
       AND public._sanitize_username('Żółć Gęślą') = 'Zolc_Gesla' AND public._sanitize_username('İstanbul') = 'Istanbul'
       AND public._sanitize_username('Tomáš Müller') = 'Tomas_Muller'
       AND public._sanitize_username('  Spaced  Out  ') = 'Spaced_Out' AND public._sanitize_username('-x-') = 'x'
       AND public._sanitize_username('X<b>y</b>') = 'Xbyb' AND public._sanitize_username('Иван') = '',
       public._sanitize_username('Łukasz') || ' ' || public._sanitize_username('  Spaced  Out  ') || ' ' || public._sanitize_username('Ştefan Ţepeş'));
RESET ROLE;
SELECT test.login('Trin');
SET ROLE authenticated;
SELECT test.raises('set_username: taken (case-insensitive)', $$SELECT public.set_username('neo')$$, 'taken');
SELECT test.raises('set_username: rules', $$SELECT public.set_username('bad name')$$, 'invalid_characters');
SELECT test.raises('set_username: reserved with a digit', $$SELECT public.set_username('Admin1')$$, 'reserved');
SELECT test.check('set_username: Trin -> Trinity',
       public.set_username('Trinity') ->> 'username' = 'Trinity');
SELECT test.raises('set_username: second rename within 30 days -> rename_too_soon',
                   $$SELECT public.set_username('Trinity2')$$, 'rename_too_soon');
RESET ROLE;

-- =============================================================================
-- E. Store (buy_pack opens for players only at b20)
-- =============================================================================
SELECT test.login('Neo');
SET ROLE authenticated;
SELECT test.raises('before b20 a player cannot call buy_pack (opens at the release)',      $$SELECT public.buy_pack(1)$$, '42501');
SELECT test.raises('before b20 a player cannot call claim_challenge (opens at the release)', $$SELECT public.claim_challenge(2)$$, '42501');
SELECT test.raises('before b20 a player cannot call buy_card_back (opens at the release)',  $$SELECT public.buy_card_back(2)$$, '42501');
SELECT test.raises('before b20 a player cannot call equip_card_back (opens at the release)', $$SELECT public.equip_card_back(1)$$, '42501');
SELECT test.check('before b20 a player can call get_my_card_backs (read-only)',
       (public.get_my_card_backs() ->> 'equippedId')::int = 1);
RESET ROLE;
SELECT test.login('Neo');          -- superuser with Neo's login = the function as b20 opens it
-- fixed seed: packs can drop a card back by chance; section I expects Neo to own only the default
SELECT setseed(0.2026);
SELECT test.put('pack1', public.buy_pack(1));
SELECT test.check('buy_pack: 3 cards, gold 500 -> 400, card JSON keys as 1.x plus isNew/owned',
       jsonb_array_length(test.get('pack1') -> 'cards') = 3
       AND (test.get('pack1') ->> 'goldBalance')::int = 400
       AND (SELECT bool_and(c ?& ARRAY['id','name','mana_cost','attack','health','effect','image','rarity','type','isNew','owned'])
            FROM jsonb_array_elements(test.get('pack1') -> 'cards') c));
SELECT test.raises('buy_pack: unknown pack', $$SELECT public.buy_pack(99)$$, 'unknown_pack');
SELECT test.check('buy_pack: premium 300 -> gold 100', (public.buy_pack(2) ->> 'goldBalance')::int = 100);
SELECT test.raises('buy_pack: not enough gold', $$SELECT public.buy_pack(2)$$, 'not_enough_gold');
SELECT test.check('buy_pack: failed purchase changed nothing', test.gold('Neo') = 100);
SET ROLE authenticated;
SELECT test.check('ledger: own rows readable and they add up to the balance',
       (SELECT sum(delta) FROM public.gold_transactions) = 100
       AND (SELECT count(DISTINCT player_id) FROM public.gold_transactions) = 1);
SELECT test.raises('client cannot write the ledger', $$INSERT INTO public.gold_transactions (player_id, delta, balance_after, reason) VALUES (auth.uid(), 1000, 1100, 'admin')$$, '42501');
SELECT test.raises('client cannot read match_results', $$SELECT count(*) FROM public.match_results$$, '42501');
SELECT test.raises('client cannot read the Starter Deck list', $$SELECT count(*) FROM public.starter_decks_created$$, '42501');
SELECT test.raises('client cannot write player_card_backs', $$INSERT INTO public.player_card_backs VALUES (auth.uid(), 9, now(), 'grant')$$, '42501');
SELECT test.raises('client cannot write player_progress', $$UPDATE public.player_progress SET hard_ai_wins = 100$$, '42501');
SELECT test.raises('client cannot call _gold_change', $$SELECT public._gold_change(auth.uid(), 1000, 'admin')$$, '42501');
SELECT test.raises('client cannot call record_match_result', $$SELECT public.record_match_result('x', 'ai', auth.uid(), NULL, 'player1', 'heroDefeated', 10, 10, 'hard')$$, '42501');
SELECT test.raises('client cannot call get_match_loadout', $$SELECT public.get_match_loadout(auth.uid())$$, '42501');
RESET ROLE;
SET ROLE anon;
SELECT test.raises('anon cannot buy packs', $$SELECT public.buy_pack(1)$$, '42501');
SELECT test.check('anon reads the catalogues (card backs, rules, legal versions)',
       (SELECT count(*) FROM public.card_backs) = 9 AND (SELECT count(*) FROM public.game_rules) = 3
       AND (SELECT count(*) FROM public.legal_documents) = 2);
RESET ROLE;

-- pack contents are data: card_count, guaranteed_rarity, rarity_distribution
SELECT test.check('card_packs: seeded as the 1.x name rule (Basic Pack -> rare, Premium Pack -> epic), 3 cards',
       (SELECT string_agg(name || ':' || card_count || ':' || guaranteed_rarity, ',' ORDER BY id) FROM public.card_packs)
       = 'Basic Pack:3:rare,Premium Pack:3:epic');
DO $$
DECLARE
    v_old  integer[];
    v_new  integer[];
    v_diff integer := 0;
BEGIN
    FOR s IN 1..250 LOOP
        FOR p IN 1..2 LOOP
            PERFORM setseed(s / 1000.0);
            SELECT array_agg(g.card_id) INTO v_old FROM public.generate_pack_cards(p, test.u('Neo')) g;
            PERFORM setseed(s / 1000.0);
            SELECT array_agg(g.card_id) INTO v_new FROM public._pack_cards(p) g;
            IF v_old IS DISTINCT FROM v_new OR cardinality(v_new) <> 3 THEN v_diff := v_diff + 1; END IF;
        END LOOP;
    END LOOP;
    PERFORM test.check('pack contents: card for card the same as the 1.x generate_pack_cards (500 seeded packs)',
                       v_diff = 0, v_diff || ' packs differ');
END
$$;
CREATE TEMP TABLE pack_sample (pack_id int, n int, ord bigint, rarity text);
DO $$
BEGIN
    PERFORM setseed(0.4242);
    FOR p IN 1..2 LOOP
        FOR n IN 1..2000 LOOP
            INSERT INTO pack_sample
            SELECT p, n, g.ord, c.rarity
            FROM (SELECT x.card_id, row_number() OVER () AS ord FROM public._pack_cards(p) x) g
            JOIN public.cards c ON c.id = g.card_id;
        END LOOP;
    END LOOP;
END
$$;
SELECT test.check('pack contents: every pack has exactly card_count (3) cards and starts with the guaranteed rarity',
       (SELECT count(*) = 4000 AND bool_and(k = 3) FROM (SELECT pack_id, n, count(*) AS k FROM pack_sample GROUP BY 1, 2) x)
       AND NOT EXISTS (SELECT 1 FROM pack_sample s JOIN public.card_packs cp ON cp.id = s.pack_id
                       WHERE s.ord = 1 AND s.rarity <> cp.guaranteed_rarity));
SELECT test.check('pack contents: the other cards follow rarity_distribution (each share within 3 points of weight / sum, 4,000 cards per pack)',
       bool_and(abs(q.share - q.expected) < 0.03),
       string_agg(q.pack_id || ' ' || q.rarity || ' ' || round(q.share, 3) || '/' || round(q.expected, 3), ', ' ORDER BY q.pack_id, q.rarity))
FROM (SELECT cp.id AS pack_id, k.key AS rarity, k.value::numeric / t.total AS expected,
             (SELECT count(*) FROM pack_sample x WHERE x.pack_id = cp.id AND x.ord > 1 AND x.rarity = k.key)::numeric
             / (SELECT count(*) FROM pack_sample x WHERE x.pack_id = cp.id AND x.ord > 1) AS share
      FROM public.card_packs cp
      CROSS JOIN LATERAL jsonb_each_text(cp.rarity_distribution) k
      CROSS JOIN LATERAL (SELECT sum(v.value::numeric) AS total FROM jsonb_each_text(cp.rarity_distribution) v) t) q;
UPDATE public.card_packs SET card_count = 5, guaranteed_rarity = NULL WHERE id = 1;
TRUNCATE pack_sample;
DO $$
BEGIN
    PERFORM setseed(0.77);
    FOR n IN 1..300 LOOP
        INSERT INTO pack_sample SELECT 1, n, row_number() OVER (), c.rarity
        FROM public._pack_cards(1) x JOIN public.cards c ON c.id = x.card_id;
    END LOOP;
END
$$;
SET ROLE supabase_auth_admin;
SELECT test.signup20('PackFan');
RESET ROLE;
SELECT test.login('PackFan');
SELECT test.put('pack5', public.buy_pack(1));
SELECT test.check('pack contents: card_count 5 without a guarantee -> 5 cards from the weights only (300 packs + buy_pack)',
       (SELECT bool_and(k = 5) FROM (SELECT n, count(*) AS k FROM pack_sample GROUP BY 1) x)
       AND (SELECT count(*) FROM pack_sample WHERE rarity = 'common') > 0
       AND jsonb_array_length(test.get('pack5') -> 'cards') = 5);
UPDATE public.card_packs SET card_count = 3, guaranteed_rarity = 'rare' WHERE id = 1;
DROP TABLE pack_sample;
SELECT test.raises('card_packs: card_count 0 is refused', $$UPDATE public.card_packs SET card_count = 0 WHERE id = 1$$, 'card_packs_card_count_range');
SELECT test.raises('card_packs: an unknown guaranteed rarity is refused', $$UPDATE public.card_packs SET guaranteed_rarity = 'mythic' WHERE id = 1$$, 'card_packs_guaranteed_rarity_valid');
SELECT test.raises('card_packs: an unknown rarity in the distribution is refused', $$UPDATE public.card_packs SET rarity_distribution = '{"mythic": 5, "rare": 5}' WHERE id = 1$$, 'card_packs_distribution_shape');
SELECT test.raises('card_packs: a negative or text weight is refused', $$UPDATE public.card_packs SET rarity_distribution = '{"rare": "5", "epic": -1}' WHERE id = 1$$, 'card_packs_distribution_shape');
SELECT test.raises('card_packs: all weights 0 is refused', $$UPDATE public.card_packs SET rarity_distribution = '{"rare": 0}' WHERE id = 1$$, 'card_packs_distribution_shape');
SET ROLE anon;
SELECT test.check('card_packs: anon reads card_count, guaranteed_rarity and rarity_distribution (store odds)',
       (SELECT count(*) FROM public.card_packs WHERE card_count = 3 AND guaranteed_rarity IS NOT NULL
                                                 AND rarity_distribution IS NOT NULL) = 2);
RESET ROLE;

-- gold at the integer limit and a missing wallet (M2): clean error codes, no crash
SELECT test.raises('_gold_change: past 2,147,483,647 -> gold_limit (not "integer out of range")',
       format($$SELECT public._gold_change(%L, 2147483647, 'admin', 'test')$$, test.u('Neo')), 'gold_limit');
SELECT test.raises('_gold_change: unknown player -> unknown_player',
       $$SELECT public._gold_change(gen_random_uuid(), 10, 'admin', 'test')$$, 'unknown_player');
DELETE FROM public.player_currency WHERE player_id = test.u('Minor');
SELECT test.put('minor_gold', to_jsonb(public._gold_change(test.u('Minor'), 25, 'admin', 'test')));
SELECT test.check('_gold_change: a player without a wallet gets one instead of an error',
       (test.get('minor_gold'))::int = 25 AND test.gold('Minor') = 25);

-- card back catalogue rules are checked by the database
SELECT test.raises('card_backs: a malformed unlock rule is refused (count as text)',
       $$UPDATE public.card_backs SET unlock_rule = '{"type": "hard_ai_wins", "count": "100"}' WHERE id = 9$$, 'card_backs_unlock_rule_shape');
SELECT test.raises('card_backs: a drop chance above 1 is refused',
       $$UPDATE public.card_backs SET unlock_rule = '{"type": "pack_drop", "chance_by_pack": {"1": 2}, "pity_gold": 7500}' WHERE id = 7$$, 'card_backs_unlock_rule_shape');
SELECT test.works('card_backs: a well-formed tuning is accepted',
       $$UPDATE public.card_backs SET unlock_rule = '{"type": "pack_drop", "chance_by_pack": {"1": 0.02, "2": 0.06}, "pity_gold": 7500}' WHERE id = 7$$);
SELECT test.raises('game_rules: a malformed number is refused',
       $$UPDATE public.game_rules SET value = value || '{"min_turns": "four"}' WHERE key = 'anti_abuse'$$, 'game_rules_value_shape');

-- =============================================================================
-- F. Decks
-- =============================================================================
SELECT test.put('deck15', (SELECT jsonb_agg(jsonb_build_object('cardId', c, 'quantity', 2))
                           FROM unnest(ARRAY[1,2,3,4,5,7,8,9,10,11,15,18,32,38,39]) c));
SELECT test.put('alice_deck', to_jsonb((SELECT id FROM public.decks WHERE user_id = test.u('Alice') LIMIT 1)));
SELECT test.put('dave_draft', to_jsonb((SELECT id FROM public.decks WHERE name = 'Dave draft')));
SELECT test.login('Neo');
SET ROLE authenticated;
SELECT test.put('save1', public.save_deck(NULL, 'Neo Tempo', test.get('deck15')));
SELECT test.check('save_deck: valid new deck saved, not active (player already has one)',
       NOT (test.get('save1') ->> 'isActive')::boolean
       AND (SELECT sum(quantity) FROM public.deck_cards WHERE deck_id = (test.get('save1') ->> 'deckId')::uuid) = 30);
SELECT test.raises('save_deck: 29 cards -> deck_size',
   format($$SELECT public.save_deck(NULL, 'x', %L::jsonb)$$, (test.get('deck15') - 0) || '[{"cardId": 1, "quantity": 1}]'), 'deck_size');
SELECT test.raises('save_deck: 3 copies -> too_many_copies',
   $$SELECT public.save_deck(NULL, 'x', '[{"cardId": 1, "quantity": 3}]')$$, 'too_many_copies');
SELECT test.raises('save_deck: 2 copies of a legendary -> legendary_limit',
   $$SELECT public.save_deck(NULL, 'x', '[{"cardId": 13, "quantity": 2}]')$$, 'legendary_limit');
SELECT test.raises('save_deck: unknown card',
   $$SELECT public.save_deck(NULL, 'x', '[{"cardId": 99999, "quantity": 1}]')$$, 'unknown_card');
SELECT test.raises('save_deck: card not owned',
   format($$SELECT public.save_deck(NULL, 'x', %L::jsonb)$$,
          (test.get('deck15') - 0) || jsonb_build_array(jsonb_build_object('quantity', 2, 'cardId',
             (SELECT min(c.id) FROM public.cards c WHERE c.rarity <> 'legendary'
                AND NOT EXISTS (SELECT 1 FROM public.player_cards pc WHERE pc.player_id = test.u('Neo') AND pc.card_id = c.id))))),
   'card_not_owned');
SELECT test.raises('save_deck: duplicate entries are summed (1+2 copies -> too_many_copies)',
   $$SELECT public.save_deck(NULL, 'x', '[{"cardId": 1, "quantity": 1}, {"cardId": 1, "quantity": 2}]')$$, 'too_many_copies');
SELECT test.raises('save_deck: bad JSON -> invalid_cards', $$SELECT public.save_deck(NULL, 'x', '{"cardId": 1}')$$, 'invalid_cards');
SELECT test.raises('save_deck: quantity 1.5 -> invalid_cards',
   $$SELECT public.save_deck(NULL, 'x', '[{"cardId": 1, "quantity": 1.5}]')$$, 'invalid_cards');
SELECT test.raises('save_deck: quantity as text -> invalid_cards (not a raw cast error)',
   $$SELECT public.save_deck(NULL, 'x', '[{"cardId": 1, "quantity": "2"}]')$$, 'invalid_cards');
SELECT test.raises('save_deck: cardId missing -> invalid_cards',
   $$SELECT public.save_deck(NULL, 'x', '[{"quantity": 2}]')$$, 'invalid_cards');
SELECT test.raises('save_deck: more than 100 entries -> invalid_cards',
   format($$SELECT public.save_deck(NULL, 'x', %L::jsonb)$$,
          (SELECT jsonb_agg(jsonb_build_object('cardId', 1, 'quantity', 0)) FROM generate_series(1, 101))), 'invalid_cards');
SELECT test.raises('save_deck: empty name', $$SELECT public.save_deck(NULL, '  ', '[]')$$, 'deck_name_invalid');
SELECT test.raises('save_deck: 41-character name', format($$SELECT public.save_deck(NULL, %L, '[]')$$, repeat('n', 41)), 'deck_name_invalid');
SELECT test.check('save_deck: invisible / control characters refused (tab, line break, soft hyphen, zero-width, RTL override, BOM, C1)',
       (SELECT bool_and(test.raises('save_deck: name with U+' || to_hex(cp),
                                    format($$SELECT public.save_deck(NULL, %L, '[]')$$, 'Deck' || chr(cp) || 'x'),
                                    'deck_name_invalid'))
          FROM unnest(ARRAY[9, 10, 13, 127, 133, 173, 1564, 6158, 8203, 8206, 8232, 8238, 8288, 8294, 65279, 65529]) cp));
SELECT test.raises('save_deck: letters with accents, other scripts and emoji pass the name check (stops later at the cards)',
   $$SELECT public.save_deck(NULL, 'Žluťoučký kůň 🐉 Дракон', '"x"')$$, 'invalid_cards');
SELECT test.raises('save_deck: someone else''s deck -> deck_not_found',
   format($$SELECT public.save_deck(%L::uuid, 'mine now', %L::jsonb)$$,
          test.get('alice_deck') #>> '{}', test.get('deck15')), 'deck_not_found');
SELECT test.put('save2', public.save_deck((test.get('save1') ->> 'deckId')::uuid, 'Neo Tempo v2', test.get('deck15'), true));
SELECT test.check('save_deck: update keeps id, make_active switches the active deck',
       (test.get('save2') ->> 'isActive')::boolean AND test.get('save2') ->> 'deckId' = test.get('save1') ->> 'deckId'
       AND (SELECT name FROM public.decks WHERE user_id = test.u('Neo') AND is_active) = 'Neo Tempo v2');
SELECT test.raises('set_active_deck: someone else''s deck -> deck_not_found',
   format($$SELECT public.set_active_deck(%L::uuid)$$, test.get('dave_draft') #>> '{}'), 'deck_not_found');
SELECT test.put('setact', public.set_active_deck((SELECT id FROM public.decks WHERE user_id = test.u('Neo') AND name = 'Starter Deck')));
SELECT test.check('set_active_deck: back to the Starter Deck',
       (SELECT name FROM public.decks WHERE user_id = test.u('Neo') AND is_active) = 'Starter Deck');
SELECT test.check('delete_deck: deleting the active deck activates the newest playable one',
       (public.delete_deck((SELECT id FROM public.decks WHERE user_id = test.u('Neo') AND name = 'Starter Deck'))
        ->> 'activeDeckId')::uuid = (test.get('save1') ->> 'deckId')::uuid);
SELECT test.put('del_last', public.delete_deck((test.get('save1') ->> 'deckId')::uuid));
SELECT test.check('delete_deck: deleting the last deck gives a fresh Starter Deck (always an active deck)',
       (SELECT name FROM public.decks WHERE id = (test.get('del_last') ->> 'activeDeckId')::uuid AND is_active) = 'Starter Deck');
SELECT test.raises('delete_deck: someone else''s deck', format($$SELECT public.delete_deck(%L::uuid)$$,
   test.get('alice_deck') #>> '{}'), 'deck_not_found');
SELECT test.works('save_deck: up to 20 decks',
   $$SELECT public.save_deck(NULL, 'bulk ' || g, (SELECT v FROM test.kv WHERE k = 'deck15')) FROM generate_series(1, 19) g$$);
SELECT test.raises('save_deck: 21st deck -> deck_limit', format($$SELECT public.save_deck(NULL, 'one too many', %L::jsonb)$$, test.get('deck15')), 'deck_limit');
SELECT test.put('hero', public.set_hero(6));
SELECT test.check('set_hero: Frost Mage', test.get('hero') ->> 'heroId' = '6'
       AND (SELECT hero_id FROM public.profiles WHERE id = test.u('Neo')) = 6);
SELECT test.raises('set_hero: unknown hero', $$SELECT public.set_hero(99)$$, 'unknown_hero');
RESET ROLE;
SELECT test.login('Dave');
SET ROLE authenticated;
SELECT test.raises('set_active_deck: own unplayable 20-card draft -> deck_size',
   format($$SELECT public.set_active_deck(%L::uuid)$$, test.get('dave_draft') #>> '{}'), 'deck_size');
RESET ROLE;

-- Trin: whole-number quantities written as 2.0 are fine; edit the Starter Deck; a
-- player-made deck named "Starter Deck" (for the a20 rollback selector below)
SELECT test.put('starter_json', (SELECT jsonb_agg(jsonb_build_object('cardId', s.card_id, 'quantity', s.quantity))
                                 FROM public.starter_deck_cards() s));
SELECT test.login('Trin');
SET ROLE authenticated;
SELECT test.put('trin_decimals', public.save_deck(NULL, 'Trin decimals',
       (SELECT jsonb_agg(jsonb_build_object('cardId', c, 'quantity', 2.0)) FROM unnest(ARRAY[1,2,3,4,5,7,8,9,10,11,15,18,32,38,39]) c)));
SELECT test.check('save_deck: quantity 2.0 is the whole number 2 (accepted)',
       (SELECT sum(quantity) FROM public.deck_cards WHERE deck_id = (test.get('trin_decimals') ->> 'deckId')::uuid) = 30);
SELECT test.works('Trin edits the Starter Deck (one card swapped)',
   $$SELECT public.save_deck((SELECT id FROM public.decks WHERE user_id = auth.uid() AND name = 'Starter Deck'), 'Starter Deck',
            (SELECT jsonb_agg(jsonb_build_object('cardId', c, 'quantity', 2)) FROM unnest(ARRAY[5,2,15,38,8,3,32,39,10,9,11,1,45,7,18]) c))$$);
SELECT test.works('Trin builds an own deck and names it "Starter Deck"',
   $$SELECT public.save_deck(NULL, 'Starter Deck', test.get('starter_json'))$$);
RESET ROLE;
-- The optional DELETE of the a20 ROLLBACK block, as a SELECT (same WHERE clause):
SELECT test.check('a20 rollback selector: only database-created Starter Decks that still hold exactly the Starter cards',
       NOT EXISTS (
           SELECT 1 FROM public.decks d
             JOIN public.starter_decks_created s ON s.deck_id = d.id
            WHERE NOT EXISTS (
                (SELECT dc.card_id, dc.quantity FROM public.deck_cards dc WHERE dc.deck_id = d.id
                 EXCEPT SELECT x.card_id, x.quantity FROM public.starter_deck_cards() x)
                UNION ALL
                (SELECT x.card_id, x.quantity FROM public.starter_deck_cards() x
                 EXCEPT SELECT dc.card_id, dc.quantity FROM public.deck_cards dc WHERE dc.deck_id = d.id))
              AND d.user_id = test.u('Trin'))
       AND (SELECT count(*) FROM public.decks WHERE user_id = test.u('Trin') AND name = 'Starter Deck') = 2
       AND EXISTS (SELECT 1 FROM public.decks d JOIN public.starter_decks_created s ON s.deck_id = d.id
                    WHERE d.user_id = test.u('Bob')),
       'Trin: edited starter + own "Starter Deck" -> neither selected; Bob''s untouched starter -> selected');

-- loadout falls back to the Starter Deck list when the active deck became unplayable
UPDATE public.deck_cards SET quantity = 1
 WHERE deck_id = (SELECT id FROM public.decks WHERE user_id = test.u('Alice') AND is_active) AND card_id = 1;
SET ROLE service_role;
SELECT test.put('lo_alice_bad', public.get_match_loadout(test.u('Alice')));
RESET ROLE;
SELECT test.check('loadout: unplayable active deck -> starter_fallback with the problem code, 30 cards',
       test.get('lo_alice_bad') #>> '{deck,source}' = 'starter_fallback'
       AND test.get('lo_alice_bad') #>> '{deck,problem}' = 'deck_size'
       AND (test.get('lo_alice_bad') #>> '{deck,total}')::int = 30);
UPDATE public.deck_cards SET quantity = 2
 WHERE deck_id = (SELECT id FROM public.decks WHERE user_id = test.u('Alice') AND is_active) AND card_id = 1;
SET ROLE service_role;
SELECT test.check('loadout: unknown user -> profile_missing',
       public.get_match_loadout(gen_random_uuid()) ->> 'error' = 'profile_missing');
RESET ROLE;

-- =============================================================================
-- G. Match results (as the game server)
-- =============================================================================
SELECT test.put('neo_gold0', to_jsonb(test.gold('Neo')));
SET ROLE service_role;
SELECT test.put('m1', test.match('m-win-1', 'pvp', 'Neo', 'Trin', 'player1', 'heroDefeated', 9));
SELECT test.put('m1dup', test.match('m-win-1', 'pvp', 'Neo', 'Trin', 'player1', 'heroDefeated', 9));
RESET ROLE;
SELECT test.check('PvP win: winner +50 gold, +25 rank, wins+1; loser -25 rank, losses+1, 0 gold; both counted',
       (test.get('m1') #>> '{player1,gold}')::int = 50 AND (test.get('m1') #>> '{player1,rankDelta}')::int = 25
       AND (test.get('m1') #>> '{player2,gold}')::int = 0 AND (test.get('m1') #>> '{player2,rankDelta}')::int = -25
       AND test.side(test.get('m1'), 'player1') = '-/true/true/25/50'
       AND test.side(test.get('m1'), 'player2') = '-/true/true/-25/0'
       AND test.gold('Neo') = (test.get('neo_gold0'))::int + 50
       AND (SELECT wins FROM public.profiles WHERE id = test.u('Neo')) = 1
       AND (SELECT losses FROM public.profiles WHERE id = test.u('Trin')) = 1,
       test.get('m1')::text);
SELECT test.check('PvP win: history row with winner, game_id, end_reason, turns, not excluded',
       (SELECT winner_id = test.u('Neo') AND end_reason = 'heroDefeated' AND turns = 9
               AND game_duration = interval '300 seconds' AND excluded_reason IS NULL
        FROM public.game_history WHERE game_id = 'm-win-1'));
SELECT test.check('duplicate result (same game id): stored summary returned, nothing paid or counted twice',
       (test.get('m1dup') ->> 'duplicate')::boolean
       AND test.get('m1dup') #>> '{player1,gold}' = '50'
       AND test.gold('Neo') = (test.get('neo_gold0'))::int + 50
       AND (SELECT total_games FROM public.profiles WHERE id = test.u('Neo')) = 1
       AND (SELECT count(*) FROM public.game_history WHERE game_id = 'm-win-1') = 1);

SET ROLE service_role;
SELECT test.put('m2', test.match('m-draw-1', 'pvp', 'Neo', 'Trin', 'draw', 'heroDefeated', 14));
RESET ROLE;
SELECT test.check('PvP draw: both +20 gold, rank unchanged, draws+1, history winner NULL',
       test.get('m2') #>> '{player1,result}' = 'draw' AND test.get('m2') #>> '{player2,result}' = 'draw'
       AND (test.get('m2') #>> '{player1,gold}')::int = 20 AND (test.get('m2') #>> '{player2,gold}')::int = 20
       AND (test.get('m2') #>> '{player1,rankDelta}')::int = 0 AND (test.get('m2') #>> '{player2,rankDelta}')::int = 0
       AND (SELECT draws FROM public.profiles WHERE id = test.u('Neo')) = 1
       AND (SELECT draws FROM public.profiles WHERE id = test.u('Trin')) = 1
       AND (SELECT winner_id IS NULL FROM public.game_history WHERE game_id = 'm-draw-1'),
       test.get('m2')::text);
SET ROLE service_role;
SELECT test.raises('draw by surrender is rejected', $$SELECT test.match('m-bad', 'pvp', 'Neo', 'Trin', 'draw', 'surrender', 10)$$, 'invalid_argument');
SELECT test.raises('self match is rejected', $$SELECT test.match('m-self', 'pvp', 'Neo', 'Neo', 'player1', 'heroDefeated', 10)$$, 'self_match');
SELECT test.raises('unknown player is rejected', $$SELECT public.record_match_result('m-unk', 'pvp', gen_random_uuid(), (SELECT id FROM test.users WHERE name = 'Neo'), 'player1', 'heroDefeated', 10, 10)$$, 'unknown_player');
SELECT test.put('m3', test.match('m-dc-1', 'pvp', 'Neo', 'Trin', 'player2', 'disconnect', 8));
RESET ROLE;
SELECT test.check('disconnect after the timeout = loss for the leaver, normal win (+50) for the opponent',
       test.get('m3') #>> '{player1,result}' = 'loss' AND test.get('m3') #>> '{player2,result}' = 'win'
       AND (test.get('m3') #>> '{player2,gold}')::int = 50 AND (test.get('m3') #>> '{player2,rankDelta}')::int = 25
       AND (test.get('m3') ->> 'rewardBlockedReason') IS NULL);

-- short games (owner decision): the leaver takes a normal loss, the other player gets nothing
SELECT test.put('rec_before_m4', jsonb_build_object('neo', test.record('Neo'), 'trin', test.record('Trin'),
                                                    'neo_gold', test.gold('Neo'), 'trin_gold', test.gold('Trin')));
SET ROLE service_role;
SELECT test.put('m4', test.match('m-short-1', 'pvp', 'Neo', 'Trin', 'player1', 'surrender', 3));   -- Trin surrenders
RESET ROLE;
SELECT test.check('short game (surrender turn 3): leaver Trin = normal loss (rank -25, losses+1, total+1), no gold',
       test.get('m4') ->> 'rewardBlockedReason' = 'short_game'
       AND test.side(test.get('m4'), 'player2') = 'left_early/true/false/-25/0'
       AND test.record('Trin') = (SELECT concat_ws('/', x[1]::int - 25, x[2]::int + 1, x[3], x[4]::int + 1, x[5])
                                  FROM (SELECT string_to_array(test.get('rec_before_m4') ->> 'trin', '/') AS x) y)
       AND test.gold('Trin') = (test.get('rec_before_m4') ->> 'trin_gold')::int,
       test.get('m4')::text);
SELECT test.check('short game: the player who stayed (Neo) gets NOTHING (no rank, no win, no total, no gold)',
       test.side(test.get('m4'), 'player1') = 'opponent_left_early/false/false/0/0'
       AND test.record('Neo') = test.get('rec_before_m4') ->> 'neo'
       AND test.gold('Neo') = (test.get('rec_before_m4') ->> 'neo_gold')::int);
SELECT test.check('short game: kept in the history, flagged short_game, winner = the player who stayed',
       (SELECT winner_id = test.u('Neo') AND excluded_reason = 'short_game' FROM public.game_history WHERE game_id = 'm-short-1'));
SET ROLE service_role;
SELECT test.put('m5', test.match('m-short-2', 'pvp', 'Neo', 'Trin', 'player2', 'disconnect', 2));  -- Neo disconnects
SELECT test.put('m5b', test.match('m-short-hero', 'pvp', 'Neo', 'Trin', 'player1', 'heroDefeated', 2));
SELECT test.put('m6', test.match('m-t4', 'pvp', 'Neo', 'Trin', 'player1', 'surrender', 4));
RESET ROLE;
SELECT test.check('disconnect before turn 4: the leaver (Neo) loses rank, the winner (Trin) gets nothing',
       test.get('m5') ->> 'rewardBlockedReason' = 'short_game'
       AND test.side(test.get('m5'), 'player1') = 'left_early/true/false/-25/0'
       AND test.side(test.get('m5'), 'player2') = 'opponent_left_early/false/false/0/0');
SELECT test.check('a short game that ends by a hero dying is a normal game (+50, +25)',
       test.side(test.get('m5b'), 'player1') = '-/true/true/25/50');
SELECT test.check('surrender at turn 4 is a normal game', test.side(test.get('m6'), 'player1') = '-/true/true/25/50');

-- same-opponent cap: Neo and Trin now have 5 counted games (m1, m2, m3, m5b, m6) in
-- 24 h; the short games m4/m5 do not count towards it
SELECT test.put('rec_before_m8', jsonb_build_object('neo', test.record('Neo'), 'trin', test.record('Trin'),
                                                    'neo_gold', test.gold('Neo'), 'trin_gold', test.gold('Trin')));
SET ROLE service_role;
SELECT test.put('m8', test.match('m-cap-6', 'pvp', 'Neo', 'Trin', 'player1', 'heroDefeated', 12));
SELECT test.put('m8s', test.match('m-cap-short', 'pvp', 'Neo', 'Trin', 'player2', 'surrender', 1));  -- Neo leaves early
RESET ROLE;
SELECT test.check('6th game within 24 h counts for NOBODY (same_opponent_cap): no rank, no stats, no gold',
       test.get('m8') ->> 'rewardBlockedReason' = 'same_opponent_cap'
       AND test.side(test.get('m8'), 'player1') = 'same_opponent_cap/false/false/0/0'
       AND test.side(test.get('m8'), 'player2') = 'same_opponent_cap/false/false/0/0',
       test.get('m8')::text);
SELECT test.check('capped game: kept in the history flagged same_opponent_cap',
       (SELECT excluded_reason = 'same_opponent_cap' AND winner_id = test.u('Neo') FROM public.game_history WHERE game_id = 'm-cap-6'));
SELECT test.check('leaving early stays a loss even when the pair is capped (short_game wins over the cap)',
       test.get('m8s') ->> 'rewardBlockedReason' = 'short_game'
       AND test.side(test.get('m8s'), 'player1') = 'left_early/true/false/-25/0'
       AND test.side(test.get('m8s'), 'player2') = 'opponent_left_early/false/false/0/0'
       AND split_part(test.record('Neo'), '/', 1)::int = split_part(test.get('rec_before_m8') ->> 'neo', '/', 1)::int - 25
       AND test.record('Trin') = test.get('rec_before_m8') ->> 'trin',
       test.get('m8s')::text || ' ' || test.record('Neo') || ' <- ' || (test.get('rec_before_m8') ->> 'neo'));
SET ROLE service_role;
SELECT test.put('m9', test.match('m-other', 'pvp', 'Neo', 'Alice', 'player1', 'heroDefeated', 12));
RESET ROLE;
SELECT test.check('a different opponent is not capped', (test.get('m9') #>> '{player1,gold}')::int = 50);
SELECT test.check('match_results: counted / rewarded flags per player',
       (SELECT string_agg(game_id || ':' || player1_counted || player1_rewarded || player2_counted || player2_rewarded
                          || ':' || COALESCE(reward_block_reason, '-'), ' ' ORDER BY game_id)
          FROM public.match_results WHERE game_id IN ('m-win-1', 'm-short-1', 'm-cap-6'))
       = 'm-cap-6:falsefalsefalsefalse:same_opponent_cap m-short-1:falsefalsetruefalse:short_game m-win-1:truetruetruetrue:-');
UPDATE public.match_results SET created_at = now() - interval '25 hours'
 WHERE game_id IN ('m-win-1', 'm-draw-1', 'm-dc-1', 'm-short-hero', 'm-t4');
SET ROLE service_role;
SELECT test.check('the cap is a rolling 24 h window', (test.match('m-cap-later', 'pvp', 'Neo', 'Trin', 'player1') #>> '{player1,gold}')::int = 50);
RESET ROLE;

-- a player without a wallet and a winner at the integer limit never lose the match (M2)
DELETE FROM public.player_currency WHERE player_id = test.u('BadMeta');
UPDATE public.player_currency SET gold_amount = 2147483640 WHERE player_id = test.u('Weird');
SET ROLE service_role;
SELECT test.put('m_nowallet', test.match('m-nowallet', 'pvp', 'BadMeta', 'Weird', 'player1', 'heroDefeated', 10));
SELECT test.put('m_huge', test.match('m-huge', 'pvp', 'BadMeta', 'Weird', 'player2', 'heroDefeated', 10));
RESET ROLE;
SELECT test.check('match of a player without a wallet: recorded for both, wallet created and paid',
       (SELECT count(*) FROM public.match_results WHERE game_id = 'm-nowallet') = 1
       AND (test.get('m_nowallet') #>> '{player1,gold}')::int = 50 AND test.gold('BadMeta') = 50
       AND (SELECT wins FROM public.profiles WHERE id = test.u('BadMeta')) = 1,
       test.get('m_nowallet')::text);
SELECT test.check('winner at 2,147,483,640 gold: reward capped to 7, match recorded for both',
       (test.get('m_huge') #>> '{player2,gold}')::int = 7 AND test.gold('Weird') = 2147483647
       AND (test.get('m_huge') #>> '{player1,rankDelta}')::int = -25,
       test.get('m_huge')::text);
UPDATE public.profiles SET rank = 2147483640, wins = 2147483647 WHERE id = test.u('BadMeta');
SET ROLE service_role;
SELECT test.put('m_maxrank', test.match('m-maxrank', 'pvp', 'BadMeta', 'Weird', 'player1', 'heroDefeated', 10));
RESET ROLE;
SELECT test.check('rank and wins at the integer limit are capped, not an error',
       (SELECT rank = 2147483647 AND wins = 2147483647 FROM public.profiles WHERE id = test.u('BadMeta')));
UPDATE public.profiles SET rank = 1000, wins = 2 WHERE id = test.u('BadMeta');
UPDATE public.player_currency SET gold_amount = 500 WHERE player_id = test.u('Weird');

-- AI games
SELECT test.put('neo_ai0', jsonb_build_object('total', (SELECT total_games FROM public.profiles WHERE id = test.u('Neo')),
                                              'rank', (SELECT rank FROM public.profiles WHERE id = test.u('Neo')),
                                              'hist', (SELECT count(*) FROM public.game_history)));
SET ROLE service_role;
SELECT test.put('a1', test.match('ai-hard-win', 'ai', 'Neo', NULL, 'player1', 'heroDefeated', 11, 'hard'));
SELECT test.put('a2', test.match('ai-med-draw', 'ai', 'Neo', NULL, 'draw', 'heroDefeated', 11, 'medium'));
SELECT test.put('a3', test.match('ai-easy-loss', 'ai', 'Neo', NULL, 'player2', 'heroDefeated', 11, 'easy'));
SELECT test.put('a4', test.match('ai-short', 'ai', 'Neo', NULL, 'player2', 'surrender', 2, 'easy'));
SELECT test.raises('AI game needs a difficulty', $$SELECT test.match('ai-bad', 'ai', 'Neo', NULL, 'player1')$$, 'invalid_argument');
RESET ROLE;
SELECT test.check('AI: hard win 40, medium draw 10, easy loss 0, short surrender: left_early, nothing',
       (test.get('a1') #>> '{player1,gold}')::int = 40 AND (test.get('a2') #>> '{player1,gold}')::int = 10
       AND (test.get('a3') #>> '{player1,gold}')::int = 0 AND test.get('a4') ->> 'rewardBlockedReason' = 'short_game'
       AND test.side(test.get('a4'), 'player1') = 'left_early/false/false/0/0'
       AND test.side(test.get('a1'), 'player1') = '-/false/true/0/40'
       AND test.get('a1') -> 'player2' = 'null'::jsonb);
SELECT test.check('AI: no rank, no stats, no visible history (privacy policy §9)',
       (SELECT total_games FROM public.profiles WHERE id = test.u('Neo')) = (test.get('neo_ai0') ->> 'total')::int
       AND (SELECT rank FROM public.profiles WHERE id = test.u('Neo')) = (test.get('neo_ai0') ->> 'rank')::int
       AND (SELECT count(*) FROM public.game_history) = (test.get('neo_ai0') ->> 'hist')::int);

-- AI farming cap: 20 rewarded AI wins per rolling 24 h, then no gold / progress
SET ROLE supabase_auth_admin;
SELECT test.signup20('Farmer');
RESET ROLE;
SELECT test.login('Farmer');
SELECT public.accept_challenge(4);            -- Weekly Player: play 20 games
SET ROLE service_role;
SELECT test.match('farm-short', 'ai', 'Farmer', NULL, 'player2', 'surrender', 1, 'easy');   -- does not count towards the cap
SELECT test.match('farm-' || g, 'ai', 'Farmer', NULL, 'player1', 'heroDefeated', 10, 'easy') FROM generate_series(1, 20) g;
SELECT test.put('farm21', test.match('farm-21', 'ai', 'Farmer', NULL, 'player1', 'heroDefeated', 10, 'hard'));
SELECT test.put('farm22', test.match('farm-22', 'ai', 'Farmer', NULL, 'player2', 'heroDefeated', 10, 'hard'));
RESET ROLE;
SELECT test.check('AI cap: 20 rewarded wins paid (20 x 15 gold), the 21st win pays nothing (ai_daily_cap)',
       test.gold('Farmer') = 500 + 20 * 15
       AND test.get('farm21') ->> 'rewardBlockedReason' = 'ai_daily_cap'
       AND test.side(test.get('farm21'), 'player1') = 'ai_daily_cap/false/false/0/0'
       AND (SELECT hard_ai_wins FROM public.player_progress WHERE player_id = test.u('Farmer')) = 0,
       test.get('farm21')::text);
SELECT test.check('AI cap: once reached, any AI game gives no challenge progress either',
       test.side(test.get('farm22'), 'player1') = 'ai_daily_cap/false/false/0/0'
       AND (SELECT progress FROM public.player_challenges WHERE player_id = test.u('Farmer') AND challenge_id = 4) = 20
       AND (SELECT completed FROM public.player_challenges WHERE player_id = test.u('Farmer') AND challenge_id = 4));
SELECT test.age_matches('Farmer');
SET ROLE service_role;
SELECT test.check('AI cap: a rolling 24 h window (a day later the next win pays again)',
       test.side(test.match('farm-next-day', 'ai', 'Farmer', NULL, 'player1', 'heroDefeated', 10, 'hard'), 'player1') = '-/false/true/0/40');
RESET ROLE;

SELECT test.check('ledger adds up to the balance after all of the above (every player created here)',
       NOT EXISTS (SELECT 1 FROM public.player_currency pc JOIN public.profiles p ON p.id = pc.player_id
                   WHERE p.created_at > now() - interval '1 hour' AND p.username NOT IN ('Old_after_a', 'Minor', 'BadMeta', 'Mr_b')   -- wallets edited by hand above
                     AND pc.gold_amount <> (SELECT COALESCE(sum(delta), 0) FROM public.gold_transactions g WHERE g.player_id = pc.player_id)),
       (SELECT string_agg(p.username, ', ') FROM public.player_currency pc JOIN public.profiles p ON p.id = pc.player_id
         WHERE p.created_at > now() - interval '1 hour'
           AND pc.gold_amount <> (SELECT COALESCE(sum(delta), 0) FROM public.gold_transactions g WHERE g.player_id = pc.player_id)));

-- an AI result without a deck for the AI side (the engine sends player2Deck = null)
SET ROLE service_role;
SELECT test.check('record_match_result accepts NULL decks (AI game, player2 deck null)',
       (public.record_match_result('ai-null-deck', 'ai', test.u('Trin'), NULL, 'player1', 'heroDefeated', 9, 120,
                                   'easy', NULL, NULL) ->> 'gameId') = 'ai-null-deck');
RESET ROLE;

-- ---- the player's own match history (2.0 profile screen) ----
SELECT test.login('Neo');
SET ROLE authenticated;
SELECT test.put('hist1', public.get_my_match_history(1, 5));
SELECT test.put('hist2', public.get_my_match_history(2, 5));
SELECT test.put('hist_all', public.get_my_match_history(1, 1000));
RESET ROLE;
SELECT test.check('match history: total = all of Neo''s recorded games; pages of 5, newest first, no overlap; size capped at 50',
       (test.get('hist1') ->> 'total')::int = (SELECT count(*) FROM public.match_results WHERE test.u('Neo') IN (player1_id, player2_id))
       AND jsonb_array_length(test.get('hist1') -> 'games') = 5 AND jsonb_array_length(test.get('hist2') -> 'games') = 5
       AND (test.get('hist1') #>> '{games,4,playedAt}')::timestamptz >= (test.get('hist2') #>> '{games,0,playedAt}')::timestamptz
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(test.get('hist1') -> 'games') a
                        JOIN jsonb_array_elements(test.get('hist2') -> 'games') b ON a ->> 'gameId' = b ->> 'gameId')
       AND (test.get('hist_all') ->> 'size')::int = 50,
       (test.get('hist1') ->> 'total'));
SELECT test.check('match history: only Neo''s own games (none of another pair, e.g. BadMeta vs Weird)',
       NOT EXISTS (SELECT 1 FROM jsonb_array_elements(test.get('hist_all') -> 'games') g
                   WHERE NOT EXISTS (SELECT 1 FROM public.match_results m
                                      WHERE m.game_id = g ->> 'gameId' AND test.u('Neo') IN (m.player1_id, m.player2_id)))
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(test.get('hist_all') -> 'games') g WHERE g ->> 'gameId' = 'm-huge'));
SELECT test.check('match history: a short game Neo''s opponent left -> win that did not count (opponent_left_early), opponent name + hero',
       (SELECT g ->> 'result' = 'win' AND g ->> 'rewardBlockedReason' = 'opponent_left_early'
               AND g ->> 'excludedReason' = 'short_game' AND NOT (g ->> 'countsForRewards')::boolean
               AND NOT (g ->> 'countsForStats')::boolean AND (g ->> 'rankDelta')::int = 0 AND (g ->> 'gold')::int = 0
               AND g ->> 'opponentUsername' = 'Trinity' AND g ->> 'endReason' = 'surrender' AND (g ->> 'turns')::int = 3
               AND (g ->> 'heroId')::int = 6
               AND (g ->> 'opponentHeroId')::int = (SELECT hero_id FROM public.profiles WHERE id = test.u('Trin'))
          FROM jsonb_array_elements(test.get('hist_all') -> 'games') g WHERE g ->> 'gameId' = 'm-short-1'),
       (SELECT g::text FROM jsonb_array_elements(test.get('hist_all') -> 'games') g WHERE g ->> 'gameId' = 'm-short-1'));
SELECT test.check('match history: a normal PvP win and an AI game (no opponent, difficulty, gold)',
       (SELECT g ->> 'result' = 'win' AND (g ->> 'rankDelta')::int = 25 AND (g ->> 'gold')::int = 50
               AND (g ->> 'countsForRewards')::boolean AND g -> 'rewardBlockedReason' = 'null'::jsonb
          FROM jsonb_array_elements(test.get('hist_all') -> 'games') g WHERE g ->> 'gameId' = 'm-win-1')
       AND (SELECT g ->> 'mode' = 'ai' AND g ->> 'aiDifficulty' = 'hard' AND g -> 'opponentUsername' = 'null'::jsonb
               AND g -> 'opponentId' = 'null'::jsonb AND (g ->> 'gold')::int = 40 AND g ->> 'result' = 'win'
          FROM jsonb_array_elements(test.get('hist_all') -> 'games') g WHERE g ->> 'gameId' = 'ai-hard-win')
       AND (SELECT g ->> 'result' = 'draw' FROM jsonb_array_elements(test.get('hist_all') -> 'games') g
             WHERE g ->> 'gameId' = 'm-draw-1'));
SELECT test.login('Trin');
SET ROLE authenticated;
SELECT test.check('match history: the opponent sees the same game from their side (loss, left_early)',
       (public.get_my_match_history(1, 50) -> 'games')
       @> '[{"gameId": "m-short-1", "result": "loss", "rewardBlockedReason": "left_early", "countsForStats": true}]');
RESET ROLE;
SELECT test.login('Neo');
SET ROLE authenticated;
SELECT test.check('match history: a player''s private data of the opponent is not in it (no gold/rank of the other side)',
       NOT EXISTS (SELECT 1 FROM jsonb_array_elements(public.get_my_match_history(1, 50) -> 'games') g
                   WHERE g ?| ARRAY['opponentGold', 'opponentRank', 'summary', 'player1', 'player2']));
RESET ROLE;
SELECT test.logout();
SET ROLE authenticated;
SELECT test.raises('match history: not signed in -> not_signed_in', $$SELECT public.get_my_match_history()$$, 'not_signed_in');
RESET ROLE;
SET ROLE anon;
SELECT test.raises('match history: anon cannot call it', $$SELECT public.get_my_match_history()$$, '42501');
RESET ROLE;
SET ROLE supabase_auth_admin;
SELECT test.signup20('NoGames');
RESET ROLE;
SELECT test.login('NoGames');
SET ROLE authenticated;
SELECT test.check('match history: a player without games gets total 0 and an empty list',
       public.get_my_match_history() = '{"page": 1, "size": 20, "total": 0, "games": []}'::jsonb);
RESET ROLE;

-- =============================================================================
-- H. Challenges
-- =============================================================================
SET ROLE supabase_auth_admin;
SELECT test.signup20('Chal');
SELECT test.signup20('Chal2');
RESET ROLE;
SELECT test.login('Chal');
SET ROLE authenticated;
SELECT test.check('accept_challenge: Daily Player', public.accept_challenge(2) ->> 'challengeId' = '2');
SELECT test.raises('accept_challenge: twice -> already_accepted', $$SELECT public.accept_challenge(2)$$, 'already_accepted');
SELECT test.raises('accept_challenge: unknown', $$SELECT public.accept_challenge(999)$$, 'unknown_challenge');
SELECT test.check('accept_challenge: Win Streak', public.accept_challenge(1) ->> 'challengeId' = '1');
SELECT test.check('get_my_challenges: both rows, daily has resets_at',
       (SELECT count(*) FROM public.get_my_challenges()) = 2
       AND (SELECT resets_at IS NOT NULL FROM public.get_my_challenges() WHERE challenge_id = 2));
RESET ROLE;
SELECT test.login('Chal');
SELECT test.raises('claim before completion -> not_claimable', $$SELECT public.claim_challenge(2)$$, 'not_claimable');
SET ROLE service_role;
SELECT test.match('ch-ai-' || g, 'ai', 'Chal', NULL, 'player1', 'heroDefeated', 10, 'easy') FROM generate_series(1, 4) g;
SELECT test.put('ch5', test.match('ch-ai-5', 'ai', 'Chal', NULL, 'player1', 'heroDefeated', 10, 'easy'));
RESET ROLE;
SELECT test.check('games_played completes after 5 games; AI wins do not move win_streak',
       test.get('ch5') #> '{player1,completedChallenges}' @> '[{"challengeId": 2, "reward": 100}]'
       AND (SELECT progress FROM public.player_challenges WHERE player_id = test.u('Chal') AND challenge_id = 1) = 0,
       test.get('ch5')::text);
SELECT test.login('Chal');
SELECT test.put('claim1', public.claim_challenge(2));
SELECT test.check('claim_challenge: +100 gold once; daily row stays claimed until reset',
       (test.get('claim1') ->> 'gold')::int = 100
       AND (SELECT reward_claimed FROM public.player_challenges WHERE player_id = test.u('Chal') AND challenge_id = 2)
       AND (SELECT count(*) FROM public.gold_transactions WHERE player_id = test.u('Chal') AND reason = 'challenge_reward') = 1);
SELECT test.raises('claim twice -> not_claimable', $$SELECT public.claim_challenge(2)$$, 'not_claimable');
SET ROLE service_role;
SELECT test.match('ch-pvp-' || g, 'pvp', 'Chal', 'Chal2', 'player1', 'heroDefeated', 10) FROM generate_series(1, 2) g;
SELECT test.match('ch-pvp-draw', 'pvp', 'Chal', 'Chal2', 'draw', 'heroDefeated', 10);
SELECT test.check('a draw resets the win streak', (SELECT progress FROM public.player_challenges
       WHERE player_id = test.u('Chal') AND challenge_id = 1) = 0);
SELECT test.put('ch-streak', test.match('ch-pvp-3', 'pvp', 'Chal', 'Chal2', 'player1', 'heroDefeated', 10));
SELECT test.match('ch-pvp-4', 'pvp', 'Chal', 'Chal2', 'player1', 'heroDefeated', 10);
RESET ROLE;
SELECT test.age_matches('Chal');
SET ROLE service_role;
SELECT test.put('ch-streak3', test.match('ch-pvp-5', 'pvp', 'Chal', 'Chal2', 'player1', 'heroDefeated', 10));
RESET ROLE;
SELECT test.check('PvP win streak of 3 completes Win Streak',
       test.get('ch-streak3') #> '{player1,completedChallenges}' @> '[{"challengeId": 1}]', test.get('ch-streak3')::text);
SELECT test.login('Chal');
SELECT test.put('claim_streak', public.claim_challenge(1));
SELECT test.check('claim one-off challenge: +300 and the row is removed',
       (test.get('claim_streak') ->> 'gold')::int = 300
       AND NOT EXISTS (SELECT 1 FROM public.player_challenges WHERE player_id = test.u('Chal') AND challenge_id = 1));
SET ROLE authenticated;
SELECT test.check('a one-off challenge can be accepted again after the claim',
       public.accept_challenge(1) ->> 'challengeId' = '1');
RESET ROLE;
-- short games and the win streak: leaving early breaks it, the opponent leaving does not touch it
SET ROLE service_role;
SELECT test.match('ch-pvp-6', 'pvp', 'Chal', 'Chal2', 'player1', 'heroDefeated', 10);
SELECT test.match('ch-opp-left', 'pvp', 'Chal', 'Chal2', 'player1', 'surrender', 2);     -- Chal2 leaves early
RESET ROLE;
SELECT test.check('the opponent leaving early neither adds to nor breaks the win streak',
       (SELECT progress FROM public.player_challenges WHERE player_id = test.u('Chal') AND challenge_id = 1) = 1);
SET ROLE service_role;
SELECT test.match('ch-left', 'pvp', 'Chal', 'Chal2', 'player2', 'disconnect', 1);        -- Chal leaves early
RESET ROLE;
SELECT test.check('leaving early breaks the leaver''s win streak (a normal loss)',
       (SELECT progress FROM public.player_challenges WHERE player_id = test.u('Chal') AND challenge_id = 1) = 0);
UPDATE public.player_challenges SET last_reset = now() - interval '2 days' WHERE player_id = test.u('Chal') AND challenge_id = 2;
SELECT test.login('Chal');
SET ROLE authenticated;
SELECT test.check('daily reset after a day: progress 0, claimable again later',
       (SELECT progress = 0 AND NOT completed AND NOT reward_claimed FROM public.get_my_challenges() WHERE challenge_id = 2));
RESET ROLE;

-- =============================================================================
-- I. Card backs
-- =============================================================================
SELECT test.login('Neo');
SET ROLE authenticated;
SELECT test.put('cb0', public.get_my_card_backs());
SELECT test.check('get_my_card_backs: 9 backs, only the default owned and equipped',
       jsonb_array_length(test.get('cb0') -> 'backs') = 9 AND (test.get('cb0') ->> 'equippedId')::int = 1
       AND (SELECT count(*) FROM jsonb_array_elements(test.get('cb0') -> 'backs') b WHERE (b ->> 'owned')::boolean) = 1);
RESET ROLE;
SELECT test.login('Neo');
SELECT test.raises('equip a back you do not own -> not_owned', $$SELECT public.equip_card_back(2)$$, 'not_owned');
SELECT test.raises('legendary back cannot be bought', $$SELECT public.buy_card_back(9)$$, 'not_purchasable');
SELECT test.raises('challenge back cannot be bought', $$SELECT public.buy_card_back(5)$$, 'not_purchasable');
SELECT test.raises('buy back without enough gold -> not_enough_gold', format($$SELECT public.buy_card_back(4)%s$$,
       CASE WHEN test.gold('Neo') >= 800 THEN ', public._gold_change(auth.uid(), -(SELECT gold_amount FROM public.player_currency WHERE player_id = auth.uid()) , ''admin'', ''x'')' ELSE '' END), 'not_enough_gold');
SELECT test.check('failed purchase left no ownership',
       NOT EXISTS (SELECT 1 FROM public.player_card_backs WHERE player_id = test.u('Neo') AND card_back_id = 4));
SELECT public.admin_adjust_gold(test.u('Neo'), 1000, 'test top-up');
SELECT test.login('Neo');
SELECT test.put('gold_before_back', to_jsonb(test.gold('Neo')));
SELECT test.check('buy_card_back: 400 gold, owned', (public.buy_card_back(2) ->> 'goldBalance')::int = (test.get('gold_before_back'))::int - 400);
SELECT test.raises('buy the same back again -> already_owned', $$SELECT public.buy_card_back(2)$$, 'already_owned');
SELECT test.check('equip_card_back: equipped', (public.equip_card_back(2) ->> 'equippedId')::int = 2);
SELECT test.check('equip the default back always works', (public.equip_card_back(1) ->> 'equippedId')::int = 1
       AND (public.equip_card_back(2) ->> 'equippedId')::int = 2);
SET ROLE service_role;
SELECT test.check('loadout shows the equipped back to the opponent', public.get_match_loadout(test.u('Neo')) #>> '{cardBack,slug}' = 'moonstone-ward');
RESET ROLE;

-- rare: 7 daily-challenge claims (played honestly: accept, 5 games, claim, next day)
SET ROLE supabase_auth_admin;
SELECT test.signup20('Daily');
RESET ROLE;
DO $$
DECLARE
    r jsonb;
BEGIN
    PERFORM test.login('Daily');
    PERFORM public.accept_challenge(2);
    FOR d IN 1..7 LOOP
        IF d > 1 THEN   -- the next day
            UPDATE public.player_challenges SET last_reset = now() - interval '2 days'
             WHERE player_id = test.u('Daily') AND challenge_id = 2;
            PERFORM test.age_matches('Daily');
        END IF;
        FOR g IN 1..5 LOOP
            PERFORM test.match(format('daily-%s-%s', d, g), 'ai', 'Daily', NULL, 'player1', 'heroDefeated', 10, 'easy');
        END LOOP;
        PERFORM test.login('Daily');
        r := public.claim_challenge(2);
        PERFORM test.put('daily-claim-' || d, r);
    END LOOP;
END
$$;
SELECT test.check('rare Ley-Line Conduit: not after 6 daily claims, unlocked by the 7th',
       test.get('daily-claim-6') -> 'unlockedCardBacks' = '[]'::jsonb
       AND test.get('daily-claim-7') -> 'unlockedCardBacks' @> '[{"id": 5, "slug": "ley-line-conduit"}]',
       test.get('daily-claim-7')::text);

-- rare: 4 weekly-challenge claims (Weekly Champion: 10 wins)
SET ROLE supabase_auth_admin;
SELECT test.signup20('Weekly');
RESET ROLE;
DO $$
BEGIN
    PERFORM test.login('Weekly');
    PERFORM public.accept_challenge(3);
    FOR w IN 1..4 LOOP
        IF w > 1 THEN   -- the next week
            UPDATE public.player_challenges SET last_reset = now() - interval '8 days'
             WHERE player_id = test.u('Weekly') AND challenge_id = 3;
            PERFORM test.age_matches('Weekly');
        END IF;
        FOR g IN 1..10 LOOP
            PERFORM test.match(format('weekly-%s-%s', w, g), 'ai', 'Weekly', NULL, 'player1', 'heroDefeated', 10, 'medium');
        END LOOP;
        PERFORM test.login('Weekly');
        PERFORM test.put('weekly-claim-' || w, public.claim_challenge(3));
    END LOOP;
END
$$;
SELECT test.check('rare Astral Astrolabe: unlocked by the 4th weekly claim, not before',
       test.get('weekly-claim-3') -> 'unlockedCardBacks' = '[]'::jsonb
       AND test.get('weekly-claim-4') -> 'unlockedCardBacks' @> '[{"id": 6}]');

-- epic: pack drops with the 7,500-gold guarantee
SET ROLE supabase_auth_admin;
SELECT test.signup20('Packer');
RESET ROLE;
SELECT public.admin_adjust_gold(test.u('Packer'), 30000, 'test: pack drop');
DO $$
DECLARE
    r jsonb;
    v_first int;
    v_second int;
BEGIN
    PERFORM test.login('Packer');
    FOR i IN 1..60 LOOP
        r := public.buy_pack(2);
        IF r -> 'cardBack' <> 'null'::jsonb THEN
            IF v_first IS NULL THEN v_first := i; ELSIF v_second IS NULL THEN v_second := i; END IF;
            IF (SELECT pack_gold_since_back_drop FROM public.player_progress WHERE player_id = test.u('Packer')) <> 0 THEN
                RAISE EXCEPTION 'pity counter not reset after a drop';
            END IF;
        END IF;
    END LOOP;
    PERFORM test.put('packer', jsonb_build_object('first', v_first, 'second', v_second,
        'owned', (SELECT array_agg(card_back_id ORDER BY card_back_id) FROM public.player_card_backs WHERE player_id = test.u('Packer')),
        'counter', (SELECT pack_gold_since_back_drop FROM public.player_progress WHERE player_id = test.u('Packer'))));
END
$$;
SELECT test.check('epic pack drops: both epics within 2 x 25 premium packs (pity 7,500 gold), then no more drops',
       (test.get('packer') ->> 'first')::int <= 25
       AND (test.get('packer') ->> 'second')::int - (test.get('packer') ->> 'first')::int <= 25
       AND test.get('packer') -> 'owned' = '[7, 8]'::jsonb
       AND (SELECT count(*) FROM public.gold_transactions WHERE player_id = test.u('Packer') AND reason = 'pack_purchase') = 60,
       test.get('packer')::text);

-- legendary: 100 wins against Hard AI (with the AI cap of 20 rewarded wins a day
-- that takes at least 5 days; the test moves the clock a day after every 20 wins)
SET ROLE supabase_auth_admin;
SELECT test.signup20('Grinder');
RESET ROLE;
SET ROLE service_role;
SELECT test.match('grind-easy-' || g, 'ai', 'Grinder', NULL, 'player1', 'heroDefeated', 10, 'easy') FROM generate_series(1, 20) g;
SELECT test.match('grind-capped-hard', 'ai', 'Grinder', NULL, 'player1', 'heroDefeated', 10, 'hard');
RESET ROLE;
SELECT test.age_matches('Grinder');
SET ROLE service_role;
SELECT test.match('grind-loss-' || g, 'ai', 'Grinder', NULL, 'player2', 'heroDefeated', 10, 'hard') FROM generate_series(1, 3) g;
RESET ROLE;
DO $$
BEGIN
    FOR g IN 1..99 LOOP
        IF g % 20 = 1 AND g > 1 THEN PERFORM test.age_matches('Grinder'); END IF;
        PERFORM test.match('grind-hard-' || g, 'ai', 'Grinder', NULL, 'player1', 'heroDefeated', 10, 'hard');
    END LOOP;
END
$$;
SELECT test.check('legendary: easy wins, Hard-AI losses and capped Hard-AI wins do not count; 99 Hard-AI wins -> not yet',
       (SELECT hard_ai_wins FROM public.player_progress WHERE player_id = test.u('Grinder')) = 99
       AND NOT EXISTS (SELECT 1 FROM public.player_card_backs WHERE player_id = test.u('Grinder') AND card_back_id = 9),
       (SELECT hard_ai_wins::text FROM public.player_progress WHERE player_id = test.u('Grinder')));
SELECT test.age_matches('Grinder');
SET ROLE service_role;
SELECT test.put('grind100', test.match('grind-hard-100', 'ai', 'Grinder', NULL, 'player1', 'heroDefeated', 10, 'hard'));
RESET ROLE;
SELECT test.check('legendary Crown of the Sanctum: unlocked by the 100th Hard-AI win',
       EXISTS (SELECT 1 FROM public.player_card_backs WHERE player_id = test.u('Grinder') AND card_back_id = 9));

-- =============================================================================
-- J. Account deletion still removes everything (phase-0 function, run by the owner)
-- =============================================================================
SET ROLE supabase_auth_admin;
SELECT test.signup20('Leaver');
RESET ROLE;
SELECT public.admin_adjust_gold(test.u('Leaver'), 400, 'test');
SELECT test.login('Leaver');
SELECT public.buy_card_back(2), public.set_username('Leaver_2'), public.accept_challenge(2);
SET ROLE service_role;
SELECT test.match('leaver-1', 'pvp', 'Leaver', 'Neo', 'player2', 'heroDefeated', 10);
SELECT test.match('leaver-ai', 'ai', 'Leaver', NULL, 'player1', 'heroDefeated', 10, 'hard');
RESET ROLE;
SELECT test.login('Leaver');
SELECT public.delete_player_account(test.u('Leaver'));     -- as the owner would (claims = the player)
DO $$
DECLARE
    c record;
    n bigint;
    v_left text := '';
BEGIN
    FOR c IN SELECT table_name, column_name FROM information_schema.columns
             WHERE table_schema = 'public' AND data_type = 'uuid'
               AND table_name IN (SELECT relname FROM pg_class WHERE relkind = 'r') ORDER BY 1, 2 LOOP
        EXECUTE format('SELECT count(*) FROM public.%I WHERE %I = $1', c.table_name, c.column_name)
           INTO n USING test.u('Leaver');
        IF n > 0 THEN v_left := v_left || c.table_name || '.' || c.column_name || '=' || n || ' '; END IF;
    END LOOP;
    PERFORM test.check('deletion: no row in any public table or auth.users references the player',
                       v_left = '' AND NOT EXISTS (SELECT 1 FROM auth.users WHERE id = test.u('Leaver')),
                       NULLIF(v_left, ''));
END
$$;
SELECT test.logout();
