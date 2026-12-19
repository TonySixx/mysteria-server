# Mysteria game server protocol

This document describes everything a game client exchanges with `mysteria-server`
over Socket.IO: the messages in both directions, the per-player game state, the
ordered **event stream** added for the 2.0 client, identity of cards, reconnecting,
surrendering, and how a renderer should consume all of it.

The 1.x client keeps working unchanged: every field it reads (`animation`,
`secretAnimation`, `combatLogMessages`, `notification`, `winner`, …) is still sent
with the same meaning. New fields are additive.

Source of truth in code:

| Topic | File |
|---|---|
| Socket handlers (lobby, reconnect, AI game) | `server.js` |
| In-game handlers, broadcasting, game end, surrender | `GameManager.js` |
| Per-player state view | `game/playerView.js` |
| Event log, card identity, event helpers | `game/events.js` |
| Rules engine (emits the events) | `game/gameLogic.js`, `game/combatLogic.js` |
| Tests that pin this protocol | `test/events.test.js`, `test/protocol.test.js` |

---

## 1. Conventions

### 1.1 Transport and authentication

Socket.IO 4. The client connects with the Supabase session in the handshake:

```js
io(SERVER_URL, { auth: { token: '<supabase access token>', userId: '<uuid>', username: '<name>' } })
```

The server verifies the JWT and that its subject equals `userId`; otherwise the
connection is refused (`connect_error`). All game messages below require an
authenticated socket.

### 1.2 Viewer-relative sides

Every *new* field (events, `surrenderedBy`, entity refs) names players relative to
the receiving client:

* `"self"` – the player receiving the message,
* `"opponent"` – the other player.

The two players receive the same events with `self`/`opponent` swapped. Older
fields keep their absolute seat numbers (`playerIndex`, `currentPlayer`, `winner`
are seat indices `0`/`1`; `playerIndex` is the receiver's seat). The 2.0 client
should only need `playerIndex` to translate the legacy fields.

The legacy `animation` payload mirrors board indices for seat 1 with
`6 - index` (`invertFieldIndex`). Events never do this; they identify units by
`instanceId` and give board positions as plain indices into that side's board,
left to right as the server stores it.

### 1.3 Plain data only

All strings in events and in the new state fields are plain text (card names,
effect texts, usernames). Render them as text, never as HTML. Only the legacy
`combatLogMessages` contain server-built HTML (with unescaped usernames, see
`PARITY.md` B1); the 2.0 client should not render that field at all and should
build its log from events instead.

### 1.4 Card identity: `instanceId`

Every card object the server creates — deck cards, tokens (The Coin, Fate Token,
Phoenix Hatchling, Duck, Mirror Image, Recruit, Spirit, Ambusher, …), copies
(Mind Copy, Mind Mimic, Echo Warrior) — gets a random, unique, 12-character
`instanceId` (`[A-Za-z0-9_-]{12}`) when it is created. (Only the guesses the AI
makes about your hidden cards while it plans get none; they never leave the
server.)

* It stays the same while the card moves between zones: deck → hand → board →
  death, hand → secret zone, board → other side's board (Mind Control,
  Phantom Mirage), board → hand (Soothing Return), hand → opponent's hand (Mind
  Theft).
* A copy is a new card with a new `instanceId`; a transformed unit (Polymorph
  Wave → Duck) is a new card that replaces the old one.
* Cards that Hand of Fate shuffles back into the deck get a **new** `instanceId`
  (otherwise the opponent could tell which of them was drawn again).
* `instanceId` is random, so it tells nothing about the card. The opponent's hand
  cards carry it too, which lets the client animate a specific face-down card
  (e.g. "the card drawn two turns ago was played").
* The legacy `id` field is the engine's id; it is not guaranteed to be unique per
  instance and must not be used by the 2.0 client.

### 1.5 Entity references

Events point at things on the table with small reference objects:

```jsonc
{ "kind": "hero", "owner": "opponent" }                                // a hero
{ "kind": "unit", "instanceId": "s2C2EudYDwi-", "owner": "self" }      // a unit on a board
{ "kind": "card", "instanceId": "ueeK4zCLDJ2q", "owner": "self" }      // a card that is not on a board (a spell being cast, a secret, a Fate Token)
```

For units, `owner` is the side whose board the unit is on *at that moment* (after
a `controlChanged` it is the new side).

### 1.6 Card views

Events that show a card carry a **card view**:

```jsonc
// full view (units also have the eight fields after "rarity")
{ "instanceId": "s2C2EudYDwi-", "name": "Death Prophet", "type": "unit", "manaCost": 1,
  "effect": "When this minion dies, draw a card", "image": "deathProphet", "rarity": "common",
  "attack": 2, "health": 1, "maxHealth": 1, "hasTaunt": false, "hasDivineShield": false, "frozen": false,
  "isCursed": false, "isBlind": false }

// hidden view: the receiver may not know this card
{ "instanceId": "gZA3P5fr2kGb", "hidden": true }
{ "instanceId": "jOCSia2E8yTo", "hidden": true, "type": "secret" }   // a secret being played face down

// anonymous view: the card is public but goes into a deck, so the opponent
// gets it without instanceId (it must not be traceable when drawn later)
{ "instanceId": null, "name": "Echo Warrior", ... }
```

`type` is `"unit"`, `"spell"` or `"secret"`. `image` is the client asset key
(same as today). Unit stats in a card view are the values at the moment of the
event. `isCursed` (takes double damage, Cursed Warrior) and `isBlind` (misses
50 % of its hits, Blind Assassin) are set by the unit's own on-play setup; in
`unitSummoned` they already have their final value and they never change while
the unit stays on the board.

---

## 2. Client → server messages

| Event | Payload | When | Server reaction |
|---|---|---|---|
| `joinGame` | `{ userId, username }` (`userId` must equal the authenticated user) | Start PvP matchmaking | Queues the player; when two are queued: `gameStarted`, `gameState`, `joinGameResponse` to both. Errors: `error` (string). |
| `cancelSearch` | – | Leave the queue | `searchCancelled` |
| `startAIGame` | `{ difficulty?: 'easy' \| 'medium' \| 'hard' }` (unknown/missing = `medium`) | Start a game against the AI | `gameState` (first state), then `joinGameResponse { status: 'joined', gameId, isAIGame: true }`. Error: `error { message, details }`. |
| `attemptReconnect` | `{ lastEventSeq?: integer }` | After a reconnect of the socket | `reconnectedToGame` or `reconnectFailed` (section 6) |
| `gameStarted` | `gameId` | Client acknowledged the start | Marks both players `in_game` in the online list |
| `gameEnded` | `gameId` | Client left the result screen | Marks both players `online` |
| `request_online_players` | – | Lobby | `online_players_update` broadcast |
| `playCard` | `{ cardIndex, destinationIndex?, target? }` | Your turn | Plays `player.hand[cardIndex]`; units are inserted at board index `destinationIndex` (default: right end). `target` is reserved (section 9) and currently ignored. |
| `attack` | `{ attackerIndex, targetIndex, isHeroTarget }` | Your turn | Unit `player.field[attackerIndex]` attacks `opponent.field[targetIndex]`, or the enemy hero when `isHeroTarget` is true. |
| `useHeroAbility` | `{ target? }` or nothing | Your turn | Uses the hero power. `target` is reserved (section 9) and currently ignored. Not your turn, ability already used and not enough mana are answered with `error` strings (legacy). |
| `endTurn` | – | Your turn | Ends the turn |
| `surrender` | – | Any time during an active game (also in the opponent's turn) | Ends the game, opponent wins (section 7) |
| `resync` | `{ lastEventSeq?: integer }` | Client detected a gap or wants the current state | `gameState` with the events after `lastEventSeq` (section 6) |
| `chatMessage` | `{ message: string }` (trimmed, max length enforced, empty ignored) | During a game | `chatMessage` to both players; sender is set by the server |

Indices in `playCard` / `attack` refer to the arrays in the receiver's last
`gameState` (`player.hand`, `player.field`, `opponent.field`) – not mirrored.

### 2.1 Request validation

Every field a client sends is checked before the request reaches the rules
engine (`game/requests.js`). A request with any invalid field is rejected as a
whole:

| Field | Valid values |
|---|---|
| payload of `playCard` / `attack` | a JSON object |
| `cardIndex` | integer, `0 <= cardIndex < player.hand.length` |
| `destinationIndex` | missing / `null` (right end), or integer `0 <= destinationIndex <= player.field.length` |
| `attackerIndex` | integer, `0 <= attackerIndex < player.field.length` |
| `isHeroTarget` | `true` / `false` (missing or `null` means `false`) |
| `targetIndex` | when `isHeroTarget` is false: integer, `0 <= targetIndex < opponent.field.length`; when true: missing / `null` or an integer `0..6` (ignored) |
| `target` | missing / `null`, `{ kind: 'hero', owner }` or `{ kind: 'unit', owner, instanceId }` with exactly these keys, `owner` `'self'` / `'opponent'`, `instanceId` a non-empty string of at most 64 characters |
| payload of `useHeroAbility` | nothing / `null`, or an object with a valid optional `target` |
| `lastEventSeq` (`resync`, `attemptReconnect`) | integer; anything else counts as "no sequence" (snapshot only, section 6) |

Strings such as `'__proto__'`, `'length'` or `'0'`, fractions, negative or huge
numbers, objects and arrays are never valid indices.

### 2.2 Rejected requests

A rejected request – an invalid field, not your turn, a card or unit that is no
longer there, or a move the rules refuse (not enough mana, full board, frozen
attacker, Taunt in the way, unit already attacked, …) – changes nothing, records
**no events**, and is answered **only to the sender**: a `gameState` whose
`events` are empty (or only events this player had not received yet) and whose
`notification` carries the reason when there is one. The opponent receives
nothing, and no legacy `animation` is produced. Exceptions kept from 1.x: `attack`
and `useHeroAbility` outside your turn, and `useHeroAbility` with the ability
already used or without mana, are answered with an `error` string instead;
`endTurn` outside your turn and game actions after the end of the game are
ignored without an answer.

Answers to rejected requests are rate-limited per player like `resync`: at most
one every 250 ms, further rejections within that window are merged into one
answer at its end (with the latest reason). The client therefore always gets an
answer, at most four per second.

One engine rule makes a refused play visible (existing order, unchanged): while
your `maxMana` is 1 (your first turn), a `playCard` that you can pay for but that
is then refused for another reason (full board, a duplicate secret, a spell that
cannot be cast) still turns your Hand of Fate into a Fate Token. That is a real
change of the game, so it is recorded as `cardTransformed` and both players
receive it like any action; the sender's `notification` carries the refusal.

---

## 3. Server → client messages

| Event | Payload | Notes |
|---|---|---|
| `gameState` | game state view (section 4) | After every action (to both players), at game start and end, as the answer to `resync`, and – only to the sender – as the answer to a rejected request (2.2). Carries the new events. |
| `joinGameResponse` | PvP: `{ status: 'joined', gameId }` · AI: `{ status: 'joined', gameId, isAIGame: true }` | For AI games it arrives **after** the first `gameState`; buffer it. PvP `gameId` is currently broken (serialises as `{}`, `PARITY.md` B2); use `gameState.gameId`. |
| `gameStarted` | `gameId` | PvP only |
| `searchCancelled` | – | |
| `reconnectedToGame` | `{ gameId, gameState }` | `gameState` is a full view with `events` (section 6) |
| `reconnectFailed` | – | No game to return to |
| `opponentDisconnected` | `{ message, remainingTime }` (seconds, currently 30) | |
| `opponentReconnected` | – | |
| `gameOver` | `{ winner: 0 \| 1, reason: 'opponent_disconnected' }` | Legacy, sent only when the opponent did not come back in time. The 2.0 client should use the `gameOver` event and `gameState.gameOverReason` instead. |
| `rewardEarned` | `{ gold, message, completedChallenges: [{ challengeName, reward }], challengeProgress: [{ challengeName, currentProgress, targetProgress }] }` | After the game end, at most once per player per game, only if something was earned or progressed |
| `chatMessage` | `{ sender, message, timestamp }` | Also used by the AI character |
| `online_players_update` | `[{ id, username, rank, status: 'online' \| 'searching' \| 'in_game' }]` | Broadcast |
| `error` | string, or `{ message, details }` | Legacy error channel (wrong turn, ability already used, not enough mana, failed AI game start) |

---

## 4. Game state view (`gameState`)

Every `gameState` is the complete state as the receiver may see it. Fields marked
*new* were added for 2.0.

```jsonc
{
  "gameId": "mbq3x1-k2j9fa",
  "playerIndex": 0,                 // receiver's seat
  "currentPlayer": 1,               // seat whose turn it is
  "turn": 1,                        // legacy, never changes
  "turnNumber": 7,                  // new: 1 for the first turn, +1 on every turn start
  "gameOver": false,
  "winner": null,                   // seat index once the game is over
  "gameOverReason": null,           // new: 'heroDefeated' | 'surrender' | 'disconnect' once over
  "surrenderedBy": null,            // new: 'self' | 'opponent' when reason is 'surrender'
  "eventSeq": 152,                  // new: this state includes all events with seq <= eventSeq
  "events": [ /* new: events with seq > previous delivery, in order (section 5) */ ],
  "player": {
    "hero": { "name": "alice", "health": 24, "maxHealth": 30, "hasUsedAbility": false,
              "id": 1, "abilityName": "Fireblast", "abilityDescription": "Deal 2 damage to enemy hero",
              "abilityCost": 2, "image": "mage" },
    "hand":  [ /* full card objects, each with instanceId */ ],
    "field": [ /* full unit objects, each with instanceId */ ],
    "deck": 21,                     // number of cards
    "mana": 3, "maxMana": 7,
    "overloadedMana": 0,            // new: mana that will be locked at your next turn start
    "nextTurnExtraMana": 0,         // new: bonus mana at your next turn start
    "username": "alice",
    "secrets": [ /* your own secrets, full card objects */ ]
  },
  "opponent": {
    "hero": { /* same shape as player.hero */ },
    "hand": [ { "id": "<random per message>", "instanceId": "Q1x…", "type": "unknown",
                "isHidden": true, "name": "Hidden Card", "manaCost": 0 } ],
    "field": [ /* full unit objects */ ],
    "deckSize": 19,
    "mana": 0, "maxMana": 6,
    "overloadedMana": 0, "nextTurnExtraMana": 1,
    "username": "bob",
    "secrets": [ { "id": "<instanceId while hidden>", "instanceId": "jOCSia2E8yTo", "type": "secret",
                   "isSecret": true, "isRevealed": false, "triggerType": null,
                   "name": "Secret", "image": "secretCard" } ]
  },
  "notification": null,             // legacy: string for this receiver (e.g. "Not enough mana!")
  "combatLogMessages": [],          // legacy: HTML strings, do not render in 2.0
  "animation": null,                // legacy: single animation of the last action (never for a rejected one)
  "secretAnimation": undefined      // legacy: present only when a secret fired
}
```

Unit objects on boards have (at least) `instanceId, id, name, type: 'unit',
manaCost, attack, health, maxHealth, effect, image, rarity, hasTaunt,
hasDivineShield, frozen, canAttack, hasAttacked`; some units carry extra engine
flags (`attacksThisTurn`, `frozenLastTurn`, `baseAttack`, `isCursed`, …) which a
client may ignore. Hand cards are the same objects (`type` `unit`, `spell` or
`secret`). `manaCost` of a hand card is the current price (Ancient Colossus gets
cheaper; that change has no event).

The opponent's hidden secrets no longer expose the engine `id` (it used to
identify the card); `id` now equals `instanceId` until the secret is revealed.

The legacy `animation` describes the last action and is sent only with the
`gameState` that reports it (`null` afterwards). It exists only for an action that
happened: a refused play, attack or hero power has none (it used to name the card
the player was not allowed to play). For a played secret its `card` is
`{ id: 'secret-<time>', name: 'Secret', type: 'secret', manaCost, image: 'secretCard' }`
without `instanceId`.

---

## 5. Event stream

### 5.1 Envelope

Each event is a JSON object:

```jsonc
{ "seq": 45, "type": "damage", ...fields }
```

* `seq` – per-game, starts at 1, increases by exactly 1 for every event, the
  same number for both players (events are recorded once and projected for each
  viewer).
* `type` – one of the types in section 8.
* `source` (most effect events) – entity reference of what caused the event, or
  `null` for game rules (turn-start draw, fatigue, mana refresh).

### 5.2 Delivery

* `gameState.events` holds every event the receiver has not been sent yet, in
  order. It can be empty (e.g. the answer to a rejected request, which only the
  sender receives, section 2.2).
* `gameState.eventSeq` is the `seq` of the last event already reflected in this
  snapshot. With a contiguous stream it equals the `seq` of the last event in
  `events`.
* The server keeps a cursor per seat; a message never repeats events that were
  already sent in an earlier message on the same game, except when the client
  asks for them (`resync`, `attemptReconnect`).
* The first `gameState` of a game contains `gameStarted` and `turnStarted`
  (`seq` 1 and 2). If the AI starts, later messages follow immediately.

### 5.3 Ordering

Events are in true engine resolution order:

* A player action starts with its root event: `cardPlayed`, `attackDeclared`,
  `heroAbilityUsed`, or `turnEnded` + `turnStarted`.
* Secrets react before the action resolves: `secretTriggered` and its effects come
  right after `cardPlayed` / `attackDeclared`. A countered spell gets
  `spellCountered` and no `spellCast`. An attack stopped by a secret (attacker
  killed or frozen) ends with `attackCancelled`.
* A unit ability announces itself with `triggered` (`source` = the unit,
  `trigger` = when) immediately before its effects; the effects carry the same
  unit as `source`. Several units reacting to the same thing trigger one after
  another, each followed by its own effects (two Spirit Healers: `triggered`,
  `heal`, `triggered`, `heal`). A unit that reacts to another unit's death
  (`onUnitDeath`, Blood Cultist / Soul Harvester) is itself the `source` of its
  buff, not the unit that died.
* In combat both hits are reported first, deaths after: `divineShieldBroken` /
  `damage` for the attacker's hit, then the counter-hit with
  `counterAttack: true`, then `unitDied` for the defender, then for the attacker,
  then on-hit / on-kill / on-death triggers. The extra hit a cursed unit takes
  (Cursed Warrior's double damage) is its own cause: `triggered` with
  `trigger: 'curse'` and `source` = the cursed unit, then a `damage` with
  `cursed: true` whose `source` is the cursed unit too. It is never counted
  towards another trigger's `targets` (e.g. Frost Giant's freeze).
* Area spells and other effects that hit several units resolve **unit by unit**,
  not all hits first: for each unit in turn its hit (`divineShieldBroken` or
  `damage`), then – if the hit killed it – its `unitDied`, its on-death
  `triggered` and that ability's effects, plus reactions of other units to the
  death; only then the next unit's hit. Example, Arcane Explosion on
  [Divine Squire, Death Prophet, Arcane Wisp, Stone Guardian]: `spellCast`,
  `divineShieldBroken` (Squire), `damage` → `unitDied` → `triggered` → `cardDrawn`
  (Prophet), `damage` → `unitDied` → `triggered` → `cardAddedToHand` (Wisp),
  `damage` (Guardian). This is the engine's order, unchanged from 1.x.
* `unitDied` comes when the engine applies the death; that unit's on-death
  ability (`triggered` with `trigger: 'onDeath'`) and its effects follow it. After
  `unitDied` the unit is gone; no later event references it as being on the board.
* Cards played from hand leave the hand at `cardPlayed`, even though a spell is
  only resolved afterwards.

### 5.4 Resulting values and positions

Events carry results, not only deltas: `damage.health` is the target's health
after the hit, `statsChanged` has the new `attack`/`health`/`maxHealth`,
`manaChanged` the new `mana`/`maxMana`, `cardDrawn.deckSize` the new deck size.
Damage can take health below zero (`lethal: true`); the snapshot shows the same
number until the unit is removed.

Positions are indices into the receiver's model **after applying all earlier
events**:

* `unitSummoned.position`, `controlChanged.position`, `unitTransformed.position`
  – index on that side's board, where units already reported dead are not counted.
* `cardDrawn.handIndex`, `cardAddedToHand.handIndex`, `cardPlayed.handIndex`, … –
  index in that side's hand, where a played card already left the hand.

### 5.5 Replay guarantee

Starting from the previous snapshot, applying the events in order gives exactly
the new snapshot for:

* both heroes: `health`, `hasUsedAbility` (set by `heroAbilityUsed`, cleared for
  **both** players by `turnStarted`);
* `mana`/`maxMana`; `overloadedMana` (the `overloaded` field of `manaChanged`, the
  `total` of `overloadScheduled`) and `nextTurnExtraMana` (the `total` of
  `bonusManaScheduled`); `turnStarted` consumes both for the player whose turn
  starts (the following `manaChanged` events show the result);
* `currentPlayer` (`turnStarted.player`) and `gameOver` (the `gameOver` event);
* both hands: order and `instanceId`s; for your own hand also `name`, `type` and
  `manaCost` of every card (every card that enters your hand arrives with its
  data);
* deck sizes;
* each board: order, `instanceId`, `attack`, `health`, `maxHealth`, taunt,
  divine shield, frozen, `isCursed`, `isBlind`;
* the `instanceId`s of both secret zones.

`test/events.test.js` checks this after every action of 120 games with random
decks and random (also invalid) moves, plus 6 full AI-vs-AI games; it also
replays `unitRemoved` and both Spirit Healer heals.

**Snapshot only** (no events; read them from the snapshot, the test asserts the
snapshot always carries them): `canAttack`, `hasAttacked` and `attacksThisTurn`
of units, and the current `manaCost` of Ancient Colossus (it gets cheaper as
units die, in your hand and deck).

**The snapshot is authoritative.** If a client's own model ever disagrees with
a snapshot, it must take the snapshot.

### 5.6 Hidden information

The stream never reveals more than the snapshot rules allow:

* Cards drawn, burned, discarded from deck, or added to the opponent's hand from
  a hidden source arrive as hidden views. Cards drawn by the opponent are always
  hidden, including draws caused by your own effects (Bee Guardian).
* A secret is played face down (`cardPlayed` and `secretSet` with
  `{ instanceId, hidden: true, type: 'secret' }`) and is revealed only by
  `secretTriggered`.
* Cards shuffled into a deck are anonymous for the opponent (no `instanceId`).
* Hand of Fate: returned and newly drawn cards are hidden for the opponent, the
  returned cards get new ids.
* The identity of public things is public: played units and spells, cards that
  leave the board (Soothing Return, Eternal Wanderer), discards caused by Chaos
  Lord / Chaos Imp, The Coin from Arcane Wisp, stolen cards (both players knew
  them), copies made from the opponent's hand are hidden for the opponent.
* AI planning never writes to the real game's event log.
* The answer to a rejected request goes only to its sender (section 2.2), and the
  legacy `animation` of a played secret carries no identity (section 4).

### 5.7 Targets of spells and abilities

Events that *cause* effects carry `targets`: `spellCast`, `heroAbilityUsed`,
`secretTriggered` and `triggered`. It lists, in order of first impact and without
duplicates, every hero and unit that a later effect of that cause hit
(`damage`, `heal`, `statsChanged`, `keywordGained`, `keywordLost`,
`divineShieldBroken`, `controlChanged`, `unitTransformed`, `unitReturnedToHand`,
`spellCountered`, `heroHealthSwapped`). Random targets are listed exactly like
chosen ones would be, so a renderer can aim projectiles at the real targets now
and nothing changes when players start choosing targets.

Because effects come after their cause, `targets` is complete in the message that
delivers the cause event (all effects of one action are delivered together).
A cause with no visible effect has `targets: []`.

---

## 6. Reconnect and resync

### 6.1 Reconnecting a dropped socket

1. The socket drops. The server keeps the game for 30 s, sends
   `opponentDisconnected { message, remainingTime: 30 }` to the opponent and
   keeps advancing the game (the opponent can still end their turn).
2. The client reconnects (new socket, same auth) and sends
   `attemptReconnect { lastEventSeq }` with the last `seq` it applied.
3. The server answers `reconnectedToGame { gameId, gameState }`:
   * if `lastEventSeq` is an integer between 0 and the current last `seq`,
     `gameState.events` holds every event after it;
   * otherwise (missing, not an integer, out of range) `events` is `[]` and the
     client must simply adopt the snapshot.
   The opponent gets `opponentReconnected`. Without a game to return to the server
   answers `reconnectFailed`.
4. From then on the new socket receives normal `gameState` messages that continue
   the sequence.
5. If nobody reconnects within 30 s the game ends with `reason: 'disconnect'`
   (the connected player wins; the event `gameOver` and a final `gameState` are
   sent, plus the legacy `gameOver` message). In PvP a disconnect end records
   no statistics or rewards (existing rule).

### 6.2 `resync`

At any time a client may send `resync { lastEventSeq }`. The server answers with a
`gameState` (full snapshot) whose `events` follow the same rule as above. Use it
when a message arrives whose first event is not `lastSeq + 1`. Socket.IO keeps
order on one connection, so this only happens after reconnects or client bugs.

After `attemptReconnect` or `resync` the server's cursor for that seat is at the
newest event; later messages continue from there.

`resync` is rate-limited per socket: the first request is answered at once, at
most one answer follows per 250 ms, and requests that arrive within that window
are merged into one answer at its end (using the latest `lastEventSeq`). The
client therefore always gets an up-to-date answer, but never more than four per
second.

### 6.3 One game per socket

A socket controls exactly one game at a time: the game it was last bound to
(start of a PvP or AI game, or a successful `attemptReconnect`). Binding it to a
new game first drops its listeners for the previous one, and when a game is
removed (5 s after its end) the server stops listening to its sockets for it.
After a reconnect the old socket is unbound, so a stale connection can no longer
play, attack, surrender or chat in that game.

---

## 7. Surrender and the end of the game

* `surrender` (no payload) is accepted from either player while the game is
  running, also during the opponent's turn and while the AI is thinking (the AI
  stops). It is ignored when the game is already over or does not exist; sending
  it twice, or both players at once, has no further effect.
* The game ends through the same pipeline as a defeated hero: the result is
  recorded once (PvP: game history, wins/losses/rank for both players, gold for the
  winner, challenge progress for both; AI game: gold for a human win, challenge
  progress), then `rewardEarned` (if anything was earned) and one final
  `gameState`.
* The final `gameState` has `gameOver: true`, `winner` (seat),
  `gameOverReason`, and for a surrender `surrenderedBy` (`'self'` /
  `'opponent'`). Its last event is `gameOver`.
* There is exactly one final `gameState` per player (the old double message with a
  stale board is gone). After the game end the server ignores game actions; the
  game is removed 5 s later.

`gameOverReason` / `gameOver.reason`:

| Reason | Meaning |
|---|---|
| `heroDefeated` | A hero reached 0 health (also fatigue). If both did, the event has `draw: true` and seat 0 is recorded as the winner (existing rule, `PARITY.md` B20). |
| `surrender` | `surrenderedBy` gave up. |
| `disconnect` | The other player did not return within 30 s. |

---

## 8. Event reference

All examples are real output of the server (seen by one player). `Side` means
`"self"`/`"opponent"`, `Ref` an entity reference (1.5), `CardView` a card view (1.6).

### Game flow

**`gameStarted`** `{ firstPlayer: Side }` – the game begins. The initial hands
are already in the first snapshot (no draw events for them).

```json
{ "seq": 1, "type": "gameStarted", "firstPlayer": "self" }
```

**`turnEnded`** `{ player: Side }` – the player's turn is over. End-of-turn
abilities follow after `turnStarted` (the engine resolves them while starting
the next turn).

**`turnStarted`** `{ player: Side, turnNumber }` – followed by `manaChanged`
(`reason: 'turnStart'`), resets, unfreezes, the draw (or `fatigue`), bonus mana /
overload, start- and end-of-turn abilities, and Fate Token resolution.

```json
{ "seq": 2, "type": "turnStarted", "player": "opponent", "turnNumber": 2 }
```

**`gameOver`** `{ winner: Side, reason, surrenderedBy: Side | null, draw?: true }`

```json
{ "seq": 311, "type": "gameOver", "winner": "opponent", "reason": "surrender", "surrenderedBy": "self" }
```

### Mana

**`manaChanged`** `{ player, mana, maxMana, delta, overloaded, reason, source }` –
`reason`: `turnStart` (always sent at a turn start, `delta` may be 0),
`cardPlayed`, `heroAbility`, `effect` (The Coin, Mana Surge, Mana Fusion, Mana
Collector, Mana Siphon, Mana Vampire, Mana Leech, Mana Crystal), `bonusMana`,
`overload`. `overloaded` is the overload still pending.

```json
{ "seq": 10, "type": "manaChanged", "player": "opponent", "mana": 2, "maxMana": 1, "delta": 1, "overloaded": 0, "reason": "effect", "source": { "kind": "card", "instanceId": "Eu_ORgtuRPBC", "owner": "opponent" } }
```

**`overloadScheduled`** `{ player, amount, total, source }` – `total` mana will be
locked at the player's next turn start.

```json
{ "seq": 180, "type": "overloadScheduled", "player": "opponent", "amount": 2, "total": 2, "source": { "kind": "unit", "instanceId": "lEIcEyAnSYoV", "owner": "opponent" } }
```

**`bonusManaScheduled`** `{ player, amount, total, source }` – Mana Benefactor.

```json
{ "seq": 63, "type": "bonusManaScheduled", "player": "self", "amount": 1, "total": 1, "source": { "kind": "unit", "instanceId": "_8BNT5vH6luR", "owner": "opponent" } }
```

### Cards in hand and deck

**`cardDrawn`** `{ player, card: CardView (hidden for the opponent), handIndex, deckSize, source }`

```json
{ "seq": 19, "type": "cardDrawn", "player": "self", "card": { "instanceId": "Z1WGno-6M5nT", "name": "Mystic Reversal", "type": "spell", "manaCost": 3, "effect": "Swap the attack and health of all friendly minions", "image": "mysticReversal", "rarity": "uncommon" }, "handIndex": 4, "deckSize": 25, "source": { "kind": "card", "instanceId": "9LPSDBc9R8do", "owner": "self" } }
{ "seq": 12, "type": "cardDrawn", "player": "opponent", "card": { "instanceId": "gZA3P5fr2kGb", "hidden": true }, "handIndex": 4, "deckSize": 25, "source": { "kind": "hero", "owner": "opponent" } }
```

**`cardBurned`** `{ player, card: CardView (hidden for the opponent), deckSize, source }` –
drawn with a full hand (10) and destroyed.

```json
{ "seq": 61, "type": "cardBurned", "player": "opponent", "card": { "instanceId": "qztnnE4Z34TB", "hidden": true }, "deckSize": 18, "source": { "kind": "card", "instanceId": "GAEyRO39QsTd", "owner": "opponent" } }
```

**`fatigue`** `{ player, amount }` – the deck was empty; the next event is the
`damage` to that hero with `cause: 'fatigue'`.

```json
{ "seq": 290, "type": "fatigue", "player": "self", "amount": 2 }
```

**`cardAddedToHand`** `{ player, card: CardView, handIndex, reason, source }` – a card
that does not come from the deck. `reason`: `generated` (The Coin from Arcane
Wisp, Eternal Wanderer returning) or `copied` (Mind Copy, Mind Mimic – hidden for
the opponent).

```json
{ "seq": 74, "type": "cardAddedToHand", "player": "self", "card": { "instanceId": "wylIMeEnCgFb", "name": "Mind Control", "type": "spell", "manaCost": 6, "effect": "Take control of a random enemy minion", "image": "mindControl", "rarity": "epic" }, "handIndex": 6, "reason": "copied", "source": { "kind": "unit", "instanceId": "8zZxJkOYk8j8", "owner": "self" } }
```

**`cardDiscarded`** `{ player, card: CardView, source }` – Chaos Lord / Chaos Imp.

```json
{ "seq": 72, "type": "cardDiscarded", "player": "self", "card": { "instanceId": "gmsWPajEk0bO", "name": "Earth Golem", "type": "unit", "manaCost": 5, "effect": "Taunt", "image": "earthGolem", "rarity": "uncommon", "attack": 4, "health": 8, "maxHealth": 8, "hasTaunt": true, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }, "source": { "kind": "unit", "instanceId": "iXk9KOcLjnqj", "owner": "self" } }
```

**`cardRemovedFromHand`** `{ player, card: CardView, reason: 'expired' }` – the Fate
Token is used up at the turn start (a `cardDrawn` with the token as `source`
follows).

```json
{ "seq": 18, "type": "cardRemovedFromHand", "player": "self", "card": { "instanceId": "9LPSDBc9R8do", "name": "Fate Token", "type": "spell", "manaCost": 99, "effect": "Unplayable. At the start of your next turn, draw a random card from your deck.", "image": "fateToken", "rarity": "legendary" }, "reason": "expired" }
```

**`cardTransformed`** `{ player, from: CardView, to: CardView, handIndex }` – a card
changed in hand (Hand of Fate becomes a Fate Token when another card is played on
turn 1). Public.

```json
{ "seq": 5, "type": "cardTransformed", "player": "self", "from": { "instanceId": "cQ7cnJHQHR55", "name": "Hand of Fate", "type": "spell", "manaCost": 0, "effect": "Redraw hand when played, otherwise becomes Fate Token.", "image": "handOfFate", "rarity": "legendary" }, "to": { "instanceId": "9LPSDBc9R8do", "name": "Fate Token", "type": "spell", "manaCost": 99, "effect": "Unplayable. At the start of your next turn, draw a random card from your deck.", "image": "fateToken", "rarity": "legendary" }, "handIndex": 3 }
```

**`cardStolen`** `{ from: Side, to: Side, card: CardView, handIndex, burned, source }` –
Mind Theft. With `burned: true` the thief's hand was full: the card is gone,
`handIndex` is `null`, and the thief sees it hidden.

```json
{ "seq": 203, "type": "cardStolen", "from": "opponent", "to": "self", "card": { "instanceId": "mFuhrH9zmYiw", "name": "Vigilant Guard", "type": "unit", "manaCost": 3, "effect": "Taunt. Draw a card when played", "image": "vigilantGuard", "rarity": "uncommon", "attack": 2, "health": 4, "maxHealth": 4, "hasTaunt": true, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }, "handIndex": 3, "burned": false, "source": { "kind": "card", "instanceId": "ppIs5zyp8tfa", "owner": "self" } }
```

**`cardsShuffledIntoDeck`** `{ player, cards: CardView[] (anonymous for the opponent), deckSize, source }` –
Echo Warrior, Fire Dragon, Arcane Summoner.

```json
{ "seq": 129, "type": "cardsShuffledIntoDeck", "player": "self", "cards": [{ "instanceId": "A6htdDnBFULp", "name": "Echo Warrior", "type": "unit", "manaCost": 5, "effect": "When played, shuffle a copy of this card into your deck", "image": "echoWarrior", "rarity": "epic", "attack": 4, "health": 4, "maxHealth": 4, "hasTaunt": false, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }], "deckSize": 22, "source": { "kind": "unit", "instanceId": "5MCcKq7MjeZ6", "owner": "self" } }
```

**`handRedrawn`** `{ player, returned: CardView[], kept: instanceId[], drawn: CardView[], deckSize }` –
Hand of Fate. `returned` (old ids) leave the hand, `kept` (The Coin) stays,
`drawn` are appended in order. Hidden for the opponent.

```json
{ "seq": 7, "type": "handRedrawn", "player": "opponent", "returned": [{ "instanceId": "Jy-9SdEMtvW0", "hidden": true }, { "instanceId": "Dn85j2VgH4x0", "hidden": true }], "kept": ["Eu_ORgtuRPBC"], "drawn": [{ "instanceId": "Y8lYKSgdZS4F", "hidden": true }, { "instanceId": "uKrmZnwY3Mrl", "hidden": true }], "deckSize": 26 }
```

### Playing cards

**`cardPlayed`** `{ player, card: CardView, handIndex, cost, extraCost? }` – the card
leaves the hand. `cost` is the mana paid; `extraCost` is the Spell Breaker tax
included in it. Secrets are hidden for the opponent (`type: 'secret'` only).
Hand of Fate is played for 0.

```json
{ "seq": 31, "type": "cardPlayed", "player": "self", "card": { "instanceId": "GYKvney3Thto", "name": "Arcane Explosion", "type": "spell", "manaCost": 2, "effect": "Deal 1 damage to all enemy minions", "image": "arcaneExplosion", "rarity": "common" }, "handIndex": 5, "cost": 2 }
{ "seq": 206, "type": "cardPlayed", "player": "opponent", "card": { "instanceId": "jOCSia2E8yTo", "hidden": true, "type": "secret" }, "handIndex": 2, "cost": 2 }
```

**`unitSummoned`** `{ player, unit: CardView, position, reason, source }` – a unit
appears on `player`'s board at `position`. `reason`: `played` (from hand; `source`
is `null`) or `summoned` (by an effect: Phoenix Hatchling, Mirror Image, Recruits,
Spirit, Ambusher). Stats and keywords are the values right after the unit's own
on-play setup.

```json
{ "seq": 43, "type": "unitSummoned", "player": "opponent", "unit": { "instanceId": "s2C2EudYDwi-", "name": "Death Prophet", "type": "unit", "manaCost": 1, "effect": "When this minion dies, draw a card", "image": "deathProphet", "rarity": "common", "attack": 2, "health": 1, "maxHealth": 1, "hasTaunt": false, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }, "position": 0, "reason": "played", "source": null }
{ "seq": 120, "type": "unitSummoned", "player": "self", "unit": { "instanceId": "P09ofre-xhnr", "name": "Mirror Image", "type": "unit", "manaCost": 0, "effect": "Taunt", "image": "mirrorImage", "rarity": "common", "attack": 0, "health": 2, "maxHealth": 2, "hasTaunt": true, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }, "position": 1, "reason": "summoned", "source": { "kind": "card", "instanceId": "2SASgB23OtSH", "owner": "self" } }
```

**`spellCast`** `{ player, card: CardView, targets: Ref[] }` – the spell resolves now;
its effects follow with `source` = this card.

```json
{ "seq": 130, "type": "spellCast", "player": "opponent", "card": { "instanceId": "ueeK4zCLDJ2q", "name": "Fireball", "type": "spell", "manaCost": 4, "effect": "Deal 6 damage to enemy hero", "image": "fireball", "rarity": "uncommon" }, "targets": [{ "kind": "hero", "owner": "self" }] }
```

**`spellCountered`** `{ player, card: Ref, source }` – Counterspell cancelled the
played spell (no `spellCast` follows).

```json
{ "seq": 215, "type": "spellCountered", "player": "opponent", "card": { "kind": "card", "instanceId": "UybMlDGOWFW_", "owner": "opponent" }, "source": { "kind": "card", "instanceId": "nvrOY9-yO8I_", "owner": "self" } }
```

**`secretSet`** `{ player, secret: CardView (hidden for the opponent) }`

```json
{ "seq": 208, "type": "secretSet", "player": "opponent", "secret": { "instanceId": "jOCSia2E8yTo", "hidden": true, "type": "secret" } }
```

**`secretTriggered`** `{ player: Side (owner), secret: CardView (public), trigger, triggeredBy, targets }` –
the secret is revealed and leaves the secret zone; its effects follow with
`source` = the secret. `trigger`: `spellPlayed`, `unitPlayed`, `heroAttacked`.
`triggeredBy`: the played card / the attacking unit.

```json
{ "seq": 68, "type": "secretTriggered", "player": "self", "secret": { "instanceId": "PTCLD6Nwl0uJ", "name": "Explosive Trap", "type": "secret", "manaCost": 2, "effect": "Secret: When an enemy minion attacks your hero, deal 2 damage to all enemy characters.", "image": "explosiveTrap", "rarity": "rare" }, "trigger": "heroAttacked", "triggeredBy": { "kind": "unit", "instanceId": "spobTF4b0cve", "owner": "opponent" }, "targets": [{ "kind": "hero", "owner": "opponent" }, { "kind": "unit", "instanceId": "_yEtSB6sLmjh", "owner": "opponent" }, { "kind": "unit", "instanceId": "spobTF4b0cve", "owner": "opponent" }] }
```

**`heroAbilityUsed`** `{ player, heroId, abilityName, cost, targets }` – followed by
the effect and `manaChanged` (`reason: 'heroAbility'`). Abilities whose random
target does not exist (Protect, Battle Command, Frost Nova with no unit) still
cost mana and have `targets: []`.

```json
{ "seq": 86, "type": "heroAbilityUsed", "player": "self", "heroId": 2, "abilityName": "Lesser Heal", "cost": 2, "targets": [{ "kind": "hero", "owner": "self" }] }
```

**`triggered`** `{ source: Ref (unit), name, trigger, targets }` – a unit ability
fires; its effects follow. `trigger`: `onPlay`, `onSpellCast`, `onAttack`,
`onCombat` (Frost Giant / Frost Knight hit), `onKill`, `onDamageTaken`,
`onDeath`, `onUnitDeath` (another unit died), `onDivineShieldLost`, `startOfTurn`,
`endOfTurn`, `curse` (a cursed unit takes its extra hit; `source` and the only
target are the cursed unit). `onPlay` is only sent when the on-play ability has a
visible effect.
`triggered` is also sent for a unit that is already dead (its on-death ability).

```json
{ "seq": 147, "type": "triggered", "source": { "kind": "unit", "instanceId": "zxFWADdOFZ6C", "owner": "self" }, "name": "Healing Sentinel", "trigger": "onPlay", "targets": [{ "kind": "hero", "owner": "self" }] }
```

### Combat

**`attackDeclared`** `{ attacker: Ref, target: Ref }` – a valid attack starts
(rejected attacks produce no events, section 2.2).

```json
{ "seq": 44, "type": "attackDeclared", "attacker": { "kind": "unit", "instanceId": "s2C2EudYDwi-", "owner": "opponent" }, "target": { "kind": "hero", "owner": "self" } }
```

**`attackMissed`** `{ attacker: Ref, target: Ref, counterAttack, reason: 'blind' }` –
Blind Assassin's 50 % miss (as attacker, or with `counterAttack: true` when it
misses its counter-hit).

```json
{ "seq": 118, "type": "attackMissed", "attacker": { "kind": "unit", "instanceId": "ztup0mVhKbWg", "owner": "opponent" }, "target": { "kind": "unit", "instanceId": "9sDPIztblmdD", "owner": "self" }, "counterAttack": true, "reason": "blind" }
```

**`attackCancelled`** `{ attacker: Ref, reason }` – the attack did not happen after
`attackDeclared`. `reason`: `secret` (stopped by a secret), `attackerDied`,
`frozen`, `gameOver`, `noTarget`.

```json
{ "seq": 193, "type": "attackCancelled", "attacker": { "kind": "unit", "instanceId": "3dvwvt4H0vB7", "owner": "self" }, "reason": "attackerDied" }
```

### Damage, healing, stats

**`damage`** `{ target: Ref, amount, health, lethal, source, ...flags }` – `health` is
the value after the hit (may be negative), `lethal` means it will die (a
`unitDied` follows for units; for heroes the game ends). Flags:
`counterAttack: true` (the defender's hit back), `cursed: true` (the extra hit a
cursed unit takes, Cursed Warrior; `source` is the cursed unit itself and a
`triggered` with `trigger: 'curse'` comes right before it), `ignoresDivineShield: true` (Death Touch), `bonus: 2 | -2` (Assassin
Scout / Sneaky Infiltrator against heroes), `cause: 'fatigue'`. For heroes
`amount` is the nominal damage even if it exceeds the remaining health.

```json
{ "seq": 45, "type": "damage", "target": { "kind": "hero", "owner": "self" }, "amount": 2, "health": 28, "lethal": false, "source": { "kind": "unit", "instanceId": "s2C2EudYDwi-", "owner": "opponent" } }
```

**`heal`** `{ target: Ref, amount, health, source }` – only sent when health
actually rose; `amount` is the real increase.

```json
{ "seq": 87, "type": "heal", "target": { "kind": "hero", "owner": "self" }, "amount": 2, "health": 28, "source": { "kind": "hero", "owner": "self" } }
```

**`heroHealthSwapped`** `{ heroes: [{ hero: Ref, health, previousHealth }, …], source }` – Soul Exchange.

```json
{ "seq": 84, "type": "heroHealthSwapped", "heroes": [{ "hero": { "kind": "hero", "owner": "self" }, "health": 25, "previousHealth": 27 }, { "hero": { "kind": "hero", "owner": "opponent" }, "health": 27, "previousHealth": 25 }], "source": { "kind": "card", "instanceId": "TdP93iJO_UJa", "owner": "self" } }
```

**`statsChanged`** `{ unit: Ref, attack, health, maxHealth, attackDelta, healthDelta, reason, source }` –
`reason`: `buff`, `debuff`, `reset` (Battle Mage back to base attack), `swap`
(Mystic Reversal).

```json
{ "seq": 177, "type": "statsChanged", "unit": { "kind": "unit", "instanceId": "hs5wOAr4LfhB", "owner": "opponent" }, "attack": 5, "health": 5, "maxHealth": 5, "attackDelta": 1, "healthDelta": 0, "reason": "buff", "source": { "kind": "unit", "instanceId": "hs5wOAr4LfhB", "owner": "opponent" } }
```

**`keywordGained`** / **`keywordLost`** `{ unit: Ref, keyword, refreshed?, source }` –
`keyword`: `taunt`, `divineShield`, `frozen`. A freeze on an already frozen unit
is `keywordGained` with `refreshed: true` (the freeze lasts longer). Unfreezing at
a turn start is `keywordLost` with `source: null`.

```json
{ "seq": 218, "type": "keywordGained", "unit": { "kind": "unit", "instanceId": "i0pVQVR2g7Wt", "owner": "opponent" }, "keyword": "taunt", "source": { "kind": "hero", "owner": "opponent" } }
```

**`divineShieldBroken`** `{ unit: Ref, source }` – the shield absorbed a hit (no
`damage` event for that hit).

```json
{ "seq": 75, "type": "divineShieldBroken", "unit": { "kind": "unit", "instanceId": "iXk9KOcLjnqj", "owner": "self" }, "source": { "kind": "unit", "instanceId": "s2C2EudYDwi-", "owner": "opponent" } }
```

### Units leaving or changing

**`unitDied`** `{ unit: Ref, card: CardView, cause }` – remove the unit. `cause`:
`damage`, or `destroyed` (health dropped to 0 without a `damage` event, e.g.
Mystic Reversal swapping a 0-attack unit to 0 health).

```json
{ "seq": 76, "type": "unitDied", "unit": { "kind": "unit", "instanceId": "s2C2EudYDwi-", "owner": "opponent" }, "card": { "instanceId": "s2C2EudYDwi-", "name": "Death Prophet", "type": "unit", "manaCost": 1, "effect": "When this minion dies, draw a card", "image": "deathProphet", "rarity": "common", "attack": 2, "health": -1, "maxHealth": 1, "hasTaunt": false, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }, "cause": "damage" }
```

**`unitRemoved`** `{ unit: Ref, card: CardView, reason: 'noSpaceToReturn' }` – a
unit taken by Phantom Mirage could not return because its owner's board was full;
it is removed without dying.

**`controlChanged`** `{ unit: Ref (new owner), from, to, position, temporary, reason, source }` –
the unit moves to `to`'s board at `position`. `reason`: `mindControl`,
`phantomMirage` (`temporary: true`), `mirageExpired` (the unit returns).

```json
{ "seq": 102, "type": "controlChanged", "unit": { "kind": "unit", "instanceId": "zib849TEPxVZ", "owner": "opponent" }, "from": "self", "to": "opponent", "position": 0, "temporary": true, "reason": "phantomMirage", "source": { "kind": "card", "instanceId": "VD6ydp9Kmh1j", "owner": "opponent" } }
```

**`unitTransformed`** `{ unit: Ref (old), into: CardView (new card, new instanceId), position, source }` –
Polymorph Wave.

```json
{ "seq": 235, "type": "unitTransformed", "unit": { "kind": "unit", "instanceId": "OeOdIMmpJ9bL", "owner": "self" }, "into": { "instanceId": "EupddnjhWs4b", "name": "Duck", "type": "unit", "manaCost": 1, "effect": "Quack! I used to be something more majestic...", "image": "duck", "rarity": "common", "attack": 1, "health": 1, "maxHealth": 1, "hasTaunt": false, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }, "position": 0, "source": { "kind": "card", "instanceId": "gsOmA0jfhBTF", "owner": "self" } }
```

**`unitReturnedToHand`** `{ unit: Ref, player, card: CardView, handIndex, source }` –
Soothing Return. The card keeps its `instanceId` (and, as today, its damage).

```json
{ "seq": 125, "type": "unitReturnedToHand", "unit": { "kind": "unit", "instanceId": "EjpJmiV_AYGZ", "owner": "opponent" }, "player": "opponent", "card": { "instanceId": "EjpJmiV_AYGZ", "name": "Spirit Healer", "type": "unit", "manaCost": 5, "effect": "When you cast a spell, restore 2 health to your hero", "image": "spiritHealer", "rarity": "rare", "attack": 4, "health": 1, "maxHealth": 4, "hasTaunt": false, "hasDivineShield": false, "frozen": false, "isCursed": false, "isBlind": false }, "handIndex": 5, "source": { "kind": "card", "instanceId": "m5-FIRUl0R2b", "owner": "self" } }
```

---

## 9. Targeting (forward compatibility)

Today every spell, hero power and unit ability either has a fixed target or picks
one at random on the server (see `remake-design/PARITY.md` §3.6). The protocol is
ready for player-chosen targets without breaking changes:

* **Request.** `playCard` and `useHeroAbility` accept an optional
  `target`, a viewer-relative entity reference:

  ```jsonc
  { "kind": "hero", "owner": "self" | "opponent" }
  { "kind": "unit", "owner": "self" | "opponent", "instanceId": "…" }
  ```

  (`owner` is the same field name events use; it is what `PARITY.md` calls
  `side`.) The server accepts and **ignores** it today; clients may already send
  it. When targeting is implemented, a missing or invalid `target` on a card that
  requires one will be rejected like any invalid play (notification, no events).
* **Result.** The actual targets are always reported (`targets` on `spellCast`,
  `heroAbilityUsed`, `secretTriggered`, `triggered`, plus the individual effect
  events), whether chosen or random.
* **Valid targets (reserved, not sent yet).** The plan is a per-card hint in the
  receiver's own view, so the client does not have to re-implement rules such as
  "Taunt does not block spells" or "Protect skips units that already have Taunt":

  ```jsonc
  // player.hand[i].targeting and player.hero.abilityTargeting (reserved names)
  { "mode": "none" | "random" | "chosen", "required": true, "validTargets": [ /* entity refs */ ] }
  ```

  Until the server sends it, the client must treat every card and the hero power
  as `mode: 'none' | 'random'` (no target selection; just play it) and may
  not derive targeting rules on its own. A client that finds `targeting` absent
  must behave exactly like today.

---

## 10. How a renderer should consume this

1. **Keep two things per game:** the last applied snapshot and `lastSeq`.
2. **First message** (or any `gameState` when you have no snapshot, e.g. after a
   reload): adopt the snapshot as is and set `lastSeq = eventSeq`. Do not apply
   its events on top of it; you may use them for an intro (deal, coin toss).
3. **Every later `gameState`:**
   * drop events with `seq <= lastSeq` (duplicates after a resync);
   * if the first remaining event is not `lastSeq + 1`, send
     `resync { lastEventSeq: lastSeq }` and adopt the snapshot you receive;
   * otherwise queue the events for animation in order and, when they are done
     (or immediately when skipping animations), commit the snapshot and set
     `lastSeq = eventSeq`.
   A message without events (the answer to a rejected request, sent only to you)
   only updates the snapshot and `notification`.
4. **Animate from events, settle from the snapshot.** Every event already has
   the resulting numbers, so the board can be updated step by step while the
   animation plays; after the queue the client should show exactly the snapshot.
   Things without events (attack readiness, hand costs, ability used) come from
   the snapshot.
5. **Group by cause.** An action is the root event plus everything up to the next
   root. A `spellCast` / `heroAbilityUsed` / `secretTriggered` / `triggered`
   event is followed by its effects (`source` points back at it) and already lists
   all their `targets`, so one projectile/beam per target can be launched before
   the impacts are shown. Hits that happen "at the same time" (both combat hits,
   an area spell) are consecutive events; play them together, then the deaths.
6. **Track cards by `instanceId`**, never by index or name: `cardDrawn` creates a
   card in hand, `cardPlayed` lifts it, `unitSummoned` with the same `instanceId`
   puts it on the board, `unitDied` removes it, `controlChanged` moves it.
   Hidden cards have an `instanceId` too, so the opponent's face-down card can be
   animated from its hand slot.
7. **Hidden information** is already filtered by the server. A hidden card view
   means "you may not know this"; never ask for or infer more.
8. **Ignore legacy fields** (`animation`, `secretAnimation`, `combatLogMessages`)
   in the 2.0 client. `notification` is a plain string meant for this player
   (show it as text). Build the combat log from events.
9. **End of game:** play the events up to `gameOver`, then show the result from
   `winner` / `gameOverReason` / `surrenderedBy`. `rewardEarned` may arrive just
   before the final `gameState` (the result is recorded before it is sent).
10. **AI games:** the AI acts with small pauses; each action arrives as its own
    `gameState` with its own events, exactly like a human opponent.

---

## 11. Known engine quirks visible in the stream

These are existing rules or bugs; the event stream reports them faithfully and the
replay guarantee still holds.

* A dead unit can still be the source of effects after `unitDied` (its on-death
  ability), and its `card.health` in `unitDied` can be negative.
* Cursed Warrior's double damage is a second `damage` event with `cursed: true`
  (after `triggered` with `trigger: 'curse'`) that comes after the other combat
  deaths and after the attacker's on-hit abilities (Frost Giant, Shadow Priest,
  Mana Vampire); Shadow Priest and Mana Vampire do not count it.
* Flame Warrior dying from its own attack recoil does not run on-death abilities.
* Mana Crystal's on-death mana only happens when it dies while attacking; Soul
  Collector only draws when it kills while attacking.
* A Phantom Mirage-taken unit still runs its on-play ability for the player who
  played it.
* Soothing Return keeps damage, buffs and frozen on the returned card.
* A draw is recorded as a win for seat 0 (`gameOver.draw: true`).
