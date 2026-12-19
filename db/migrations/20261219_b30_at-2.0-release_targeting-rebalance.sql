-- =============================================================================
-- Mysteria 2.0 — migration b30 — AT THE 2.0 RELEASE — targeting rebalance
-- =============================================================================
-- WHEN TO APPLY
--   In the 2.0 release window, together with the 2.0 server (whose engine plays
--   these cards with a chosen target) — not before: the 1.x server plays the old
--   rules, and the new texts and numbers would not match what happens in game.
--   Independent of b10/b20; any order among the b-files works.
--   If it stops with "lock timeout", nothing changed: run it again a minute later.
--
-- WHAT THIS FILE DOES (plain language)
--   Applies TARGETING-PROPOSAL.md §7.1 (owner-approved): 17 cards get new texts
--   ("enemy hero" -> "an enemy character", "a random enemy minion" -> "an enemy
--   minion") and four of them new numbers:
--     Fire Elemental health 6 -> 5, Shadow Assassin attack 4 -> 3,
--     Lava Golem health 7 -> 6, Mind Control mana 6 -> 7;
--   and 4 hero powers get new descriptions (Priest, Defender, Warrior, Frost Mage).
--   Holy Strike's damage 2 -> 3 is in the engine; here only its text changes.
--   Death Touch and Mirror Entity already cost 3: unchanged.
--
-- SAFETY
--   * Every card is found by NAME and its id is checked (Hellfire's id differs
--     between databases, so for Hellfire the name must be unique and the row must
--     be the 10-mana epic spell; its id is printed).
--   * Every field must currently hold either the old value or the new value.
--     Anything else (a card edited by hand, a renamed card, a duplicate name)
--     stops the whole file before anything is changed.
--   * One transaction; safe to run twice (the second run changes nothing).
--
-- AFTER APPLYING
--   Regenerate mysteria-server/game/ai/cardSnapshot.json from the database (the
--   AI catalogue compares it with the cards table) — owner of that file: engine.
-- =============================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

LOCK TABLE public.cards, public.heroes IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE _b30_changes (
    tbl         text    NOT NULL,
    name        text    NOT NULL,
    expected_id integer,
    field       text    NOT NULL,
    field_type  text    NOT NULL,
    old_value   text    NOT NULL,
    new_value   text    NOT NULL,
    row_id      integer
) ON COMMIT DROP;

INSERT INTO _b30_changes (tbl, name, expected_id, field, field_type, old_value, new_value) VALUES
    ('cards', 'Fireball', 7, 'effect', 'text',
     'Deal 6 damage to enemy hero',
     'Deal 6 damage to an enemy character'),
    ('cards', 'Lightning Bolt', 8, 'effect', 'text',
     'Deal 3 damage to enemy hero',
     'Deal 3 damage to an enemy character'),
    ('cards', 'Hellfire', NULL, 'effect', 'text',
     'Deal 10 damage to enemy hero',
     'Deal 10 damage to an enemy character'),
    ('cards', 'Unity Strike', 133, 'effect', 'text',
     'Deal damage to enemy hero equal to the number of friendly minions',
     'Deal damage to an enemy character equal to the number of friendly minions'),
    ('cards', 'Frostbolt', 108, 'effect', 'text',
     'Deal 3 damage to a random enemy minion and freeze it',
     'Deal 3 damage to an enemy minion and freeze it'),
    ('cards', 'Holy Strike', 112, 'effect', 'text',
     'Deal 2 damage to a random enemy minion and restore 2 health to your hero',
     'Deal 3 damage to an enemy minion and restore 2 health to your hero'),
    ('cards', 'Death Touch', 129, 'effect', 'text',
     'Destroy a random enemy minion',
     'Destroy an enemy minion'),
    ('cards', 'Soothing Return', 128, 'effect', 'text',
     'Return a random enemy minion to their hand and restore 3 health to your hero',
     'Return an enemy minion to its owner''s hand and restore 3 health to your hero'),
    ('cards', 'Mind Control', 17, 'effect', 'text',
     'Take control of a random enemy minion',
     'Take control of an enemy minion'),
    ('cards', 'Mind Control', 17, 'mana_cost', 'integer',
     '6',
     '7'),
    ('cards', 'Healing Touch', 9, 'effect', 'text',
     'Restore 8 health to your hero',
     'Restore 8 health to a friendly character'),
    ('cards', 'Source Healing', 134, 'effect', 'text',
     'Restore health to your hero equal to the total number of minions on the board',
     'Restore health to a friendly character equal to the number of minions on the board'),
    ('cards', 'Fire Elemental', 1, 'effect', 'text',
     'Deals 2 damage to enemy hero when played',
     'Deal 2 damage to an enemy character when played'),
    ('cards', 'Fire Elemental', 1, 'health', 'integer',
     '6',
     '5'),
    ('cards', 'Shadow Assassin', 14, 'effect', 'text',
     'Deal 2 damage to enemy hero when played',
     'Deal 2 damage to an enemy character when played'),
    ('cards', 'Shadow Assassin', 14, 'attack', 'integer',
     '4',
     '3'),
    ('cards', 'Lava Golem', 48, 'effect', 'text',
     'Deal 3 damage to enemy hero when played',
     'Deal 3 damage to an enemy character when played'),
    ('cards', 'Lava Golem', 48, 'health', 'integer',
     '7',
     '6'),
    ('cards', 'Water Elemental', 3, 'effect', 'text',
     'Freeze ramdom enemy minion when played',
     'Freeze an enemy minion when played'),
    ('cards', 'Frost Warden', 115, 'effect', 'text',
     'Freeze a random enemy minion when played',
     'Freeze an enemy minion when played'),
    ('cards', 'Mirror Entity', 22, 'effect', 'text',
     'Copy a random enemy minion stats when played',
     'Copy an enemy minion''s Attack and Health when played'),
    ('heroes', 'Priest', 2, 'ability_description', 'text',
     'Restore 2 health to your hero',
     'Restore 2 health to a friendly character'),
    ('heroes', 'Defender', 4, 'ability_description', 'text',
     'Give a random friendly minion Taunt',
     'Give a friendly minion Taunt'),
    ('heroes', 'Warrior', 5, 'ability_description', 'text',
     'Give a random friendly minion +1 Attack',
     'Give a friendly minion +1 Attack'),
    ('heroes', 'Frost Mage', 6, 'ability_description', 'text',
     'Freeze a random enemy minion',
     'Freeze an enemy minion');

DO $b30$
DECLARE
    r        record;
    v_ids    integer[];
    v_now    text;
    v_ok     boolean;
    v_count  integer := 0;
    v_rows   integer;
BEGIN
    -- 1. Find every row by name and check its id.
    FOR r IN SELECT DISTINCT tbl, name, expected_id FROM _b30_changes ORDER BY tbl, name LOOP
        EXECUTE format('SELECT array_agg(id ORDER BY id) FROM public.%I WHERE name = $1', r.tbl)
            INTO v_ids USING r.name;
        IF v_ids IS NULL OR cardinality(v_ids) <> 1 THEN
            RAISE EXCEPTION 'b30: expected exactly one row named "%" in %, found % (ids %); nothing changed',
                r.name, r.tbl, COALESCE(cardinality(v_ids), 0), v_ids;
        END IF;
        IF r.expected_id IS NOT NULL AND v_ids[1] <> r.expected_id THEN
            RAISE EXCEPTION 'b30: "%" in % has id %, expected %; nothing changed', r.name, r.tbl, v_ids[1], r.expected_id;
        END IF;
        IF r.expected_id IS NULL THEN
            -- Hellfire: no fixed id; make sure it is the card the proposal means
            SELECT (c.type = 'spell' AND c.mana_cost = 10 AND c.rarity = 'epic') INTO v_ok
            FROM public.cards c WHERE c.id = v_ids[1];
            IF NOT COALESCE(v_ok, false) THEN
                RAISE EXCEPTION 'b30: the card "%" (id %) is not the 10-mana epic spell; nothing changed', r.name, v_ids[1];
            END IF;
            RAISE NOTICE 'b30: "%" has id % in this database', r.name, v_ids[1];
        END IF;
        UPDATE _b30_changes SET row_id = v_ids[1]
        WHERE tbl = r.tbl AND name = r.name AND expected_id IS NOT DISTINCT FROM r.expected_id;
    END LOOP;

    -- 2. Every field must hold the old or the new value.
    FOR r IN SELECT * FROM _b30_changes ORDER BY tbl, name, field LOOP
        EXECUTE format('SELECT %I::text FROM public.%I WHERE id = $1', r.field, r.tbl) INTO v_now USING r.row_id;
        IF v_now IS DISTINCT FROM r.old_value AND v_now IS DISTINCT FROM r.new_value THEN
            RAISE EXCEPTION 'b30: %.% of "%" (id %) is "%", expected "%" (before) or "%" (after); nothing changed',
                r.tbl, r.field, r.name, r.row_id, v_now, r.old_value, r.new_value;
        END IF;
    END LOOP;

    -- 3. Apply.
    FOR r IN SELECT * FROM _b30_changes ORDER BY tbl, name, field LOOP
        EXECUTE format('UPDATE public.%I SET %I = CAST($1 AS %s) WHERE id = $2 AND %I::text IS DISTINCT FROM $1',
                       r.tbl, r.field, r.field_type, r.field)
            USING r.new_value, r.row_id;
        GET DIAGNOSTICS v_rows = ROW_COUNT;   -- (EXECUTE does not set FOUND)
        v_count := v_count + v_rows;
    END LOOP;
    RAISE NOTICE 'b30: % field(s) changed (0 = already applied)', v_count;
END
$b30$;

COMMIT;


-- =============================================================================
-- VERIFICATION (read-only; runs automatically as the last statement)
-- =============================================================================
WITH expected (tbl, name, expected_id, field, new_value) AS (VALUES
    ('cards', 'Fireball', 7, 'effect', 'Deal 6 damage to an enemy character')
  , ('cards', 'Lightning Bolt', 8, 'effect', 'Deal 3 damage to an enemy character')
  , ('cards', 'Hellfire', NULL::integer, 'effect', 'Deal 10 damage to an enemy character')
  , ('cards', 'Unity Strike', 133, 'effect', 'Deal damage to an enemy character equal to the number of friendly minions')
  , ('cards', 'Frostbolt', 108, 'effect', 'Deal 3 damage to an enemy minion and freeze it')
  , ('cards', 'Holy Strike', 112, 'effect', 'Deal 3 damage to an enemy minion and restore 2 health to your hero')
  , ('cards', 'Death Touch', 129, 'effect', 'Destroy an enemy minion')
  , ('cards', 'Soothing Return', 128, 'effect', 'Return an enemy minion to its owner''s hand and restore 3 health to your hero')
  , ('cards', 'Mind Control', 17, 'effect', 'Take control of an enemy minion')
  , ('cards', 'Mind Control', 17, 'mana_cost', '7')
  , ('cards', 'Healing Touch', 9, 'effect', 'Restore 8 health to a friendly character')
  , ('cards', 'Source Healing', 134, 'effect', 'Restore health to a friendly character equal to the number of minions on the board')
  , ('cards', 'Fire Elemental', 1, 'effect', 'Deal 2 damage to an enemy character when played')
  , ('cards', 'Fire Elemental', 1, 'health', '5')
  , ('cards', 'Shadow Assassin', 14, 'effect', 'Deal 2 damage to an enemy character when played')
  , ('cards', 'Shadow Assassin', 14, 'attack', '3')
  , ('cards', 'Lava Golem', 48, 'effect', 'Deal 3 damage to an enemy character when played')
  , ('cards', 'Lava Golem', 48, 'health', '6')
  , ('cards', 'Water Elemental', 3, 'effect', 'Freeze an enemy minion when played')
  , ('cards', 'Frost Warden', 115, 'effect', 'Freeze an enemy minion when played')
  , ('cards', 'Mirror Entity', 22, 'effect', 'Copy an enemy minion''s Attack and Health when played')
  , ('heroes', 'Priest', 2, 'ability_description', 'Restore 2 health to a friendly character')
  , ('heroes', 'Defender', 4, 'ability_description', 'Give a friendly minion Taunt')
  , ('heroes', 'Warrior', 5, 'ability_description', 'Give a friendly minion +1 Attack')
  , ('heroes', 'Frost Mage', 6, 'ability_description', 'Freeze an enemy minion')
), actual AS (
    SELECT e.*,
           CASE e.tbl
               WHEN 'cards' THEN (SELECT CASE e.field WHEN 'effect' THEN c.effect WHEN 'mana_cost' THEN c.mana_cost::text
                                                      WHEN 'attack' THEN c.attack::text WHEN 'health' THEN c.health::text END
                                  FROM public.cards c WHERE c.name = e.name AND (e.expected_id IS NULL OR c.id = e.expected_id))
               WHEN 'heroes' THEN (SELECT h.ability_description FROM public.heroes h
                                   WHERE h.name = e.name AND h.id = e.expected_id)
           END AS now_value
    FROM expected e
)
SELECT 'all 25 targeting changes are in place (21 card fields, 4 hero descriptions)' AS "check",
       bool_and(now_value IS NOT DISTINCT FROM new_value) AS ok,
       string_agg(CASE WHEN now_value IS DISTINCT FROM new_value THEN tbl || ' ' || name || '.' || field END, ', ') AS detail
FROM actual
UNION ALL
SELECT 'each changed card name is unique',
       NOT EXISTS (SELECT c.name FROM public.cards c
                   WHERE c.name IN (SELECT name FROM expected WHERE tbl = 'cards')
                   GROUP BY c.name HAVING count(*) <> 1), NULL
UNION ALL
SELECT 'Death Touch and Mirror Entity still cost 3 (unchanged)',
       (SELECT count(*) FROM public.cards WHERE name IN ('Death Touch', 'Mirror Entity') AND mana_cost = 3) = 2, NULL
UNION ALL
SELECT 'Hellfire id (info)', true, (SELECT string_agg(id::text, ', ') FROM public.cards WHERE name = 'Hellfire')
UNION ALL
SELECT 'no changed card still says "random enemy minion", "enemy hero" or "ramdom"',
       NOT EXISTS (SELECT 1 FROM public.cards c WHERE c.name IN (SELECT name FROM expected WHERE tbl = 'cards')
                   AND (c.effect ILIKE '%random enemy minion%' OR c.effect ILIKE '%enemy hero%' OR c.effect ILIKE '%ramdom%')),
       NULL;


-- =============================================================================
-- ROLLBACK (commented). Restores the pre-2.0 texts and numbers. Run only together
-- with a rollback of the 2.0 server; regenerate cardSnapshot.json afterwards.
-- =============================================================================
-- BEGIN;
-- UPDATE public.cards SET effect = 'Deal 6 damage to enemy hero' WHERE name = 'Fireball' AND id = 7;
-- UPDATE public.cards SET effect = 'Deal 3 damage to enemy hero' WHERE name = 'Lightning Bolt' AND id = 8;
-- UPDATE public.cards SET effect = 'Deal 10 damage to enemy hero' WHERE name = 'Hellfire';
-- UPDATE public.cards SET effect = 'Deal damage to enemy hero equal to the number of friendly minions' WHERE name = 'Unity Strike' AND id = 133;
-- UPDATE public.cards SET effect = 'Deal 3 damage to a random enemy minion and freeze it' WHERE name = 'Frostbolt' AND id = 108;
-- UPDATE public.cards SET effect = 'Deal 2 damage to a random enemy minion and restore 2 health to your hero' WHERE name = 'Holy Strike' AND id = 112;
-- UPDATE public.cards SET effect = 'Destroy a random enemy minion' WHERE name = 'Death Touch' AND id = 129;
-- UPDATE public.cards SET effect = 'Return a random enemy minion to their hand and restore 3 health to your hero' WHERE name = 'Soothing Return' AND id = 128;
-- UPDATE public.cards SET effect = 'Take control of a random enemy minion' WHERE name = 'Mind Control' AND id = 17;
-- UPDATE public.cards SET mana_cost = 6 WHERE name = 'Mind Control' AND id = 17;
-- UPDATE public.cards SET effect = 'Restore 8 health to your hero' WHERE name = 'Healing Touch' AND id = 9;
-- UPDATE public.cards SET effect = 'Restore health to your hero equal to the total number of minions on the board' WHERE name = 'Source Healing' AND id = 134;
-- UPDATE public.cards SET effect = 'Deals 2 damage to enemy hero when played' WHERE name = 'Fire Elemental' AND id = 1;
-- UPDATE public.cards SET health = 6 WHERE name = 'Fire Elemental' AND id = 1;
-- UPDATE public.cards SET effect = 'Deal 2 damage to enemy hero when played' WHERE name = 'Shadow Assassin' AND id = 14;
-- UPDATE public.cards SET attack = 4 WHERE name = 'Shadow Assassin' AND id = 14;
-- UPDATE public.cards SET effect = 'Deal 3 damage to enemy hero when played' WHERE name = 'Lava Golem' AND id = 48;
-- UPDATE public.cards SET health = 7 WHERE name = 'Lava Golem' AND id = 48;
-- UPDATE public.cards SET effect = 'Freeze ramdom enemy minion when played' WHERE name = 'Water Elemental' AND id = 3;
-- UPDATE public.cards SET effect = 'Freeze a random enemy minion when played' WHERE name = 'Frost Warden' AND id = 115;
-- UPDATE public.cards SET effect = 'Copy a random enemy minion stats when played' WHERE name = 'Mirror Entity' AND id = 22;
-- UPDATE public.heroes SET ability_description = 'Restore 2 health to your hero' WHERE name = 'Priest' AND id = 2;
-- UPDATE public.heroes SET ability_description = 'Give a random friendly minion Taunt' WHERE name = 'Defender' AND id = 4;
-- UPDATE public.heroes SET ability_description = 'Give a random friendly minion +1 Attack' WHERE name = 'Warrior' AND id = 5;
-- UPDATE public.heroes SET ability_description = 'Freeze a random enemy minion' WHERE name = 'Frost Mage' AND id = 6;
-- COMMIT;
