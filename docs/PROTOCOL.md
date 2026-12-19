# Mysteria game server protocol

This document describes everything a game client exchanges with `mysteria-server`
over Socket.IO: the messages in both directions, the per-player game state, the
ordered **event stream** added for the 2.0 client, identity of cards, reconnecting,
surrendering, and how a renderer should consume all of it.

The 1.x client keeps working unchanged: every field it reads (`animation`,
`secretAnimation`, `combatLogMessages`, `notification`, `winner`, …) is still sent
with the same meaning. New fields are additive. Where the two clients need
different messages, the server decides by the protocol version of the socket
(section 1.1): **legacy** means a 1.x client, **v2** the 2.0 client.

Source of truth in code:

| Topic | File |
|---|---|
| Handshake, per-event rate limits, socket wiring | `meta/socketAuth.js`, `meta/guards.js`, `meta/app.js` |
| Queue, AI games, in-game handlers, replies, game end, presence | `GameManager.js` |
| Request validation, rejection codes, emotes | `game/requests.js` |
| Per-player state view and hints | `game/playerView.js` |
| Combat log sanitising | `game/logHtml.js` |
| Event log, card identity, event helpers | `game/events.js` |
| Rules engine (emits the events) | `game/gameLogic.js`, `game/combatLogic.js` |
| Tests that pin this protocol | `test/events.test.js`, `test/protocol.test.js`, `test/protocol2.test.js`, `test/hints.test.js` |

---

## 1. Conventions

### 1.1 Transport, authentication and protocol version

Socket.IO 4. The client connects with its Supabase session in the handshake:

```js
io(SERVER_URL, { auth: { token: '<supabase access token>', clientVersion: '2.0.0', protocolVersion: 2 } })
```

The server verifies the token and takes the user id from it; `userId` and
`username` in the handshake are ignored. A refused handshake is a
`connect_error` with `err.data = { code, message }` (codes in the server
README); `RATE_LIMITED` and `SERVER_BUSY` mean "try again later" — while the
server is flooded (`SERVER_BUSY`) only a player returning to a running game is
let in. Token refresh, session takeover (`session:replaced`) and the
per-event rate limits are part of the meta layer (`meta/socketAuth.js`,
`meta/guards.js`, `docs/BACKEND-DESIGN.md`). Display names in game messages
(`username`, chat `sender`, hero names) are the usernames stored in the
database (AI opponents: persona names); they are plain text.

`protocolVersion` chooses the dialect of the socket:

| `protocolVersion` | Client | Differences |
|---|---|---|
| missing or `1` | 1.x (**legacy**) | The 1.x message set: `notification` is a string, refusals of `joinGame` / `startAIGame` arrive on `error`, no `requestId` replies, `rewardEarned` only when something was earned, the 1.x AI pauses. The messages are not byte-identical to 1.x: they carry the additive fields of section 4, the combat log is escaped (seat 1 sees the name classes swapped to its own view), a draw has `winner: null`, refusals that 1.x sent on `error` arrive as a `gameState` notification (2.2), targets are chosen by the server (section 9) and Fireball and similar spells (Lightning Bolt, Hellfire, Unity Strike) still hit the enemy hero. |
| `2` | 2.0 (**v2**) | `notification` is an object with a code, every intent can carry a `requestId` and is answered (2.3), `joinGameResponse` has the statuses `waiting` and `error`, `rewardEarned` after every game, faster AI pacing (10.10). |

Everything else (events, the new state fields) is sent to both. `GameManager`
reads the version from `socket.protocolVersion` (set by the handshake) through the
injected `protocolVersionOf(socket)`; tests can set it with
`GameManager.setProtocolVersion(socket, 2)`.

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
`combatLogMessages` contain server-built HTML, reduced to `<span class="…">` markup
with everything else escaped (`game/logHtml.js`, fixes `PARITY.md` B1); the 2.0
client should not render that field at all and should build its log from events
instead.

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
| `joinGame` | `{}` (old fields are ignored) | Start PvP matchmaking | Loads the player's loadout (deck, hero, card back; refused e.g. without accepted terms) and queues the **account**. v2: `joinGameResponse { status: 'waiting' }`. When an opponent is found: `joinGameResponse { status: 'joined', gameId }` (legacy also `gameStarted`), then the first `gameState`. Refusal: v2 `joinGameResponse { status: 'error', code, message }`, legacy `error` (string). Codes in 3.1. |
| `cancelSearch` | – | Leave the queue | Leaves the queue, also while the loadout is still loading; `searchCancelled` |
| `startAIGame` | `{ difficulty?: 'easy' \| 'medium' \| 'hard' }` (unknown/missing = `medium`) | Start a game against the AI | Refused with `already_searching` while the account searches (`cancelSearch` first) and with `already_in_game` while it has a game (3.1). Loads the loadout, then `joinGameResponse { status: 'joined', gameId, isAIGame: true }` **before** the first `gameState`. Refusal: v2 `joinGameResponse { status: 'error', code, message, isAIGame: true }`, legacy `error { message: 'Failed to start AI game', details }`. |
| `attemptReconnect` | `{ lastEventSeq?: integer }` | After a reconnect of the socket | `reconnectedToGame` or `reconnectFailed` (section 6) |
| `request_online_players` | – | Lobby | `online_players_update` **to the requester only** |
| `playCard` | `{ cardIndex, destinationIndex?, target?, requestId? }` | Your turn | Plays `player.hand[cardIndex]`; a unit is inserted at board index `destinationIndex` (missing, or larger than the board: right end). For spells and secrets `destinationIndex` is ignored. `target`: section 9. |
| `attack` | `{ attackerIndex, targetIndex, isHeroTarget, requestId? }` | Your turn | Unit `player.field[attackerIndex]` attacks `opponent.field[targetIndex]`, or the enemy hero when `isHeroTarget` is true. |
| `useHeroAbility` | `{ target?, requestId? }` or nothing | Your turn | Uses the hero power. `target`: section 9. |
| `endTurn` | `{ requestId? }` or nothing | Your turn | Ends the turn |
| `surrender` | `{ requestId? }` or nothing | Any time during an active game (also in the opponent's turn) | Ends the game, opponent wins (section 7) |
| `resync` | `{ lastEventSeq?: integer }` | Client detected a gap or wants the current state | `gameState` with the events after `lastEventSeq` (section 6) |
| `chatMessage` | `{ message: string }` (text only, at most 1000 characters, at most 5 per 10 s – `meta/guards.js`) | During a game | Trimmed and cut to 200 characters; `chatMessage` to both players (sender set by the server, empty messages ignored) |
| `emote` | `{ emote, requestId? }`, `emote` one of `greetings`, `well_played`, `thanks`, `wow`, `oops`, `threaten` | During a game, also in the opponent's turn | `emote { player, emote }` to both players (2.4) |

The 1.x client's `gameStarted` / `gameEnded` messages are no longer handled:
the server sets the online status itself (3.2).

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
| `destinationIndex` | unit cards: missing / `null` (right end), or an integer `0..7`; values above `player.field.length` mean the right end. Spells and secrets: ignored, any value |
| `requestId` | missing, or an integer `0 <= requestId <= Number.MAX_SAFE_INTEGER`; anything else rejects the request (`INVALID_REQUEST`, reply with `requestId: null`) |
| `emote` | one of the six names in the table above (`EMOTE_UNKNOWN` otherwise) |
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
**no events**, and is answered **only to the sender** with a `gameState` whose
`events` are empty (or hold only events this player had not received yet), whose
`animation` is `null` and whose `combatLogMessages` are empty. The opponent
receives nothing.

* **v2:** the answer carries `notification { id, code, text }` and the reply
  `{ requestId, ok: false, code, text }` (2.3).
* **legacy:** the answer carries the 1.x `notification` string where 1.x showed
  one. The texts are now the English texts of the codes below (1.x showed some in
  Czech, e.g. "Nejste na tahu!" is now "Not your turn!"). Requests that 1.x answered on
  the `error` channel (attack or hero power outside your turn, hero power already
  used or without mana) are answered the same way now: a `gameState` with the
  text as `notification`. `endTurn` outside your turn, any game action after the
  end of the game, and invalid emotes get no answer, as before.

The rules are checked **before** the engine runs (the same checks as the
`playable` / `abilityUsable` hints, 4.1), so a refused play has no side effect.
(In 1.x a refused play in your first turn still turned Hand of Fate into a Fate
Token; that no longer happens.)

All answers to rejected requests are rate-limited per player, in both dialects:
the first is sent at once, then at most one per 250 ms; rejections within that
window are merged into one answer at its end, which carries **every** reply (none
is dropped) and the first pending notification. The client therefore always gets
an answer, at most four messages per second. A pending answer is not sent again
when a normal `gameState` (for example the end of the game) has already delivered
its replies.

The number of requests is bounded before they reach the game, by the meta layer
(`meta/guards.js`, per socket): game actions (`playCard`, `attack`,
`useHeroAbility`, `endTurn`, `surrender`, `resync`) 40 at once, then 20 per
second — more than the largest legal turn (about 28 actions), so even a client
that sends a whole queued turn in one instant stays under it (pinned by
`test/meta-server.test.js`). A request over that limit never reaches the game and gets no reply of its
own; the sender gets at most one `error { code: 'RATE_LIMITED', message }` per
second for them, and a socket that keeps flooding is disconnected. A client that
waits for each reply before sending the next request never reaches the limit.

| `code` | Meaning |
|---|---|
| `INVALID_REQUEST` | A field is invalid (2.1), the card or unit is no longer there, the hero has no ability |
| `NOT_YOUR_TURN` | |
| `GAME_OVER` | The game has ended (v2 only) |
| `NOT_ENOUGH_MANA` | Also when an enemy Spell Breaker makes a spell too expensive (the text says so) |
| `BOARD_FULL` | Seven units on your board, or a spell that needs a free space (e.g. Mind Control) |
| `SECRET_ALREADY_ACTIVE` | You already have this secret |
| `NO_VALID_TARGET` | The spell (or, with targeting, the hero power) has nothing it may target or affect now |
| `TARGET_REQUIRED` | Targeting (section 9): a target must be chosen |
| `INVALID_TARGET` | Targeting (section 9): the target is not one of `validTargets` |
| `UNIT_FROZEN` | The attacker is frozen |
| `UNIT_CANNOT_ATTACK` | The unit has attacked this turn, cannot attack yet, or never attacks (its text says "Cannot attack", e.g. Ancient Guardian) |
| `TAUNT_BLOCKS` | An enemy unit with Taunt must be attacked first |
| `ABILITY_ALREADY_USED` | The hero power was used this turn |
| `EMOTE_UNKNOWN` | Not one of the six emotes |
| `RATE_LIMITED` | Too many emotes (2.4) |

A client must accept codes it does not know and then show `text` (English).

### 2.3 Request ids and replies (v2)

Every intent – `playCard`, `attack`, `useHeroAbility`, `endTurn`, `surrender`,
`emote` – may carry `requestId`, an integer the client chooses (a counter). The
server answers every intent of a v2 client exactly once (within the request limit of 2.2):

* **Accepted:** the sender's next `gameState` – the one that carries the action's
  events – contains `replies: [{ requestId, ok: true }]`. Without a `requestId`
  an accepted request gets no reply entry.
* **Rejected:** the answer of 2.2 contains `replies: [{ requestId, ok: false, code,
  text }]` (`requestId: null` when it was missing or invalid).
* `replyTo` is the `requestId` of the last entry in `replies` that has one, so a
  client that sends one request at a time can just compare it.
* Several replies can arrive in one message (merged rejections, an AI turn in
  between); they are in the order of the requests. Every request that reaches the
  game (2.2: within the meta layer's limit) gets exactly one reply; none is
  dropped or merged away.
* Replies go only to the sender; the opponent gets the same events without them.
* `emote`: accepted emotes are answered by the sender's copy of `emote`, which
  carries `replyTo`; rejected emotes like any other request (2.2).
* `surrender`: the reply is in the final `gameState`.

**`notification` (v2)** is `{ id, code?, text }` or `null`. A notification is
sent at most once: it appears in exactly one `gameState` of its receiver. When
several arise before that `gameState` (merged rejections), the **first** one is
sent and the later ones are not (their `code` and `text` are still in
`replies`). `id` grows with every notification on the server. Most notifications answer a request
(`code` as in 2.2); the engine also sends some for information ("Your spell
was countered!", "All enemy units were frozen!"), without `code`. Legacy clients get the 1.x
string instead.

### 2.4 Emotes

`emote { emote, requestId? }` sends one of six fixed emotes. Both players get
`emote { player: Side, emote }` (`player` is relative to the receiver; the
sender's copy also has `replyTo`, v2 only). An AI opponent does not receive
emotes. Each player may send 3 emotes at once, then one more every 2 s
(`RATE_LIMITED`); the meta layer additionally drops floods (`meta/guards.js`).
After the end of the game emotes are not relayed (v2: `GAME_OVER`, legacy: no
answer).

---

## 3. Server → client messages

| Event | Payload | Notes |
|---|---|---|
| `gameState` | game state view (section 4) | After every action (to both players), at game start and end, as the answer to `resync`, and – only to the sender – as the answer to a rejected request (2.2). Carries the new events. |
| `joinGameResponse` | `{ status: 'joined', gameId }` · AI: `{ status: 'joined', gameId, isAIGame: true }` · v2 only: `{ status: 'waiting' }`, `{ status: 'error', code, message, isAIGame? }` | `joined` arrives **before** the first `gameState` of the game; `gameId` is a string. Legacy clients only ever get `joined` (1.x treats every `joinGameResponse` as "match found"). |
| `gameStarted` | `gameId` | Legacy PvP only, right after `joinGameResponse` |
| `searchCancelled` | – | After `cancelSearch`; also to an older socket of the same account whose place in the queue was taken by a newer one |
| `reconnectedToGame` | `{ gameId, gameState }` | `gameState` is a full view with `events` (section 6) |
| `reconnectFailed` | – | No game to return to |
| `opponentDisconnected` | `{ message, remainingTime }` (seconds, currently 30) | |
| `opponentReconnected` | – | |
| `gameOver` | `{ winner: 0 \| 1, reason: 'opponent_disconnected' }` | Legacy only, to the remaining player when the opponent did not come back in time. v2 uses the `gameOver` event and `gameState.gameOverReason`. |
| `rewardEarned` | see 3.3 | After the game end, once per human player per game |
| `chatMessage` | `{ sender, message, timestamp, senderSide: 'self' \| 'opponent' }` | `senderSide` is relative to the receiver; also used by the AI character (`senderSide: 'opponent'`) |
| `emote` | `{ player: Side, emote, replyTo? }` | 2.4 |
| `online_players_update` | `[{ id, username, rank, status: 'online' \| 'searching' \| 'in_game' }]` | The full list: answer to `request_online_players`; legacy clients also get it as the broadcast (3.2) |
| `online_players_delta` | `{ changed: [{ id, username, rank, status }], removed: [id] }` | v2 only: what changed since the last broadcast (3.2) |
| `error` | string, or `{ message, details }` | Legacy only: refused `joinGame` / `startAIGame` |

### 3.1 `joinGameResponse` errors

The `message` is a fixed English sentence per code; it never contains the text
of a server error (a client may show it as is). The legacy `error` payload
carries the same sentence (`details` for `startAIGame`).

| `code` | `message` | Meaning |
|---|---|---|
| `not_authenticated` | Not authenticated. | The socket has no user |
| `already_in_game` | You are already in a game. | The account has a game: running, being started, or waiting for it in the 30 s reconnect window (6.1). Finish it or `attemptReconnect`. Applies to `joinGame` and `startAIGame`. |
| `already_searching` | You are already searching for a game. | `joinGame`: this socket is already in the queue. `startAIGame`: the account is searching (on any socket, also while its loadout loads); send `cancelSearch` first. |
| `legal_acceptance_required`, `profile_missing`, … | You cannot play right now. | The account cannot play yet; the code comes from the loadout (`docs/BACKEND-DESIGN.md` §9.2, §10) |
| `server_error` | The game could not be started. Please try again. | The loadout could not be loaded or the game could not be created; the details are only in the server log |

The queue holds accounts, not sockets: an account is queued at most once (a newer
socket takes the place of the older one, which gets `searchCancelled`), it is
never matched with itself or with an account that has a game, and it can be in one
game at a time (PvP or AI). The account is free for a new game as soon as its game
ends. A socket that disconnects while its AI game is being started gets no game
(the account is free at once); a socket that disconnects while its PvP game is
being created starts in the 30 s reconnect window (6.1). When a matched pair cannot
start because of one player's data, that player gets the refusal and the other
stays in the queue (v2: `joinGameResponse { status: 'waiting' }` again). A legacy
client never gets `{ status: 'waiting' }`.

### 3.2 Online players

The online list is kept by the server from the game lifecycle: `searching` while
queued (also while the loadout is loading), `in_game` from the start of a game
to its end, `online` otherwise. A player stays in the list while any of their
sockets is connected (a session takeover does not remove them for a moment).

* `request_online_players` is answered with the full `online_players_update` to
  the requester only (rate-limited by the meta layer). A v2 client asks once after
  connecting.
* Changes are broadcast only when something visible changed (a player appeared or
  left, a `username`, `rank` or `status` changed), merged and at most once per
  500 ms: v2 sockets get `online_players_delta { changed, removed }` (apply
  `changed` as upserts by `id`, then delete `removed`), legacy sockets get the
  full `online_players_update`. A status that changes and changes back within the
  interval is not broadcast. No client message triggers a broadcast directly.

### 3.3 `rewardEarned`

Sent once to each human player after the game result has been recorded:

```jsonc
{ "result": "win" | "loss" | "draw", "gold": 50, "goldBalance": 1234, "message": "You earned 50 gold!",
  "countsForStats": true, "countsForRewards": true, "rewardBlockedReason": null,   // codes below
  "rankBefore": 1000, "rankAfter": 1025, "rankDelta": 25,       // PvP only
  "completedChallenges": [ { "challengeId": 2, "challengeName": "Daily Player", "reward": 100 } ],
  "challengeProgress":   [ { "challengeId": 3, "challengeName": "Weekly Champion", "currentProgress": 4, "targetProgress": 10 } ],
  "unlockedCardBacks":   [ { "id": 9, "slug": "crown-of-the-sanctum", "name": "Crown of the Sanctum", "rarity": "legendary" } ],
  "recorded": true,
  "gameId": "mxubn3ta-2drsp0" }
```

The player's part of the database summary is passed on unchanged
(`docs/BACKEND-DESIGN.md` §9.3); the server only adds `message` when the
database has none, `recorded` and `gameId` (every `rewardEarned` carries the
`gameId` of its game, in both dialects).

`rewardBlockedReason` (this player; `null` = the game counted normally):

| Code | Meaning for this player | `countsForStats` | `countsForRewards` |
|---|---|---|---|
| `left_early` | Left a short game (surrender or disconnect before the minimum turn): a normal **loss** — rank, losses and total games change — but no gold and no challenge/unlock progress. In an AI game nothing changes (AI games never change rank or the win/loss record). | true (PvP only) | false |
| `opponent_left_early` | The opponent left a short game: **nothing** — no win, no rank, no total games, no gold, no progress. | false | false |
| `same_opponent_cap` | The pair already had the maximum number of counted games against each other in the window: nothing counts for either player (the game is only kept in the history). | false | false |
| `ai_daily_cap` | The player already had the maximum number of rewarded AI wins in the window: no gold, no progress. | false (AI) | false |

The numbers (minimum turns, games per pair, AI wins, window) are in `game_rules`
(`docs/BACKEND-DESIGN.md` §9.4). A short game that ends by a hero's death is a
normal game. The client should show "did not count" from these codes; `message`
is only a fallback text. The database summary also names the game's reason at its
top level (`short_game`, `same_opponent_cap`, `ai_daily_cap`); `rewardEarned`
carries only the player's own code, which is the one that applies to them.

* **v2** gets it after every game, also when nothing was earned (the client can
  show why: `countsForRewards`, `rewardBlockedReason`). When the result could
  not be recorded yet, it gets `{ result, recorded: false, gold: 0, message,
  completedChallenges: [], challengeProgress: [], unlockedCardBacks: [] }`; the
  result is retried, and when it is recorded later a player who is still online
  gets `rewardEarned` again with `delayed: true` and the `gameId` (at most once
  per game per server process; a client should also ignore a repeat for a game id
  it has already shown).
* **legacy** gets it only when gold was earned or a challenge progressed (as 1.x).

It arrives after the final `gameState` of the game. A reconnect into the finished
game (6.1) sends the latest reward state the server knows for that game (the
recorded one once a delayed result has arrived, never the older `recorded: false`
after it), at most once per connection.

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
  "winner": null,                   // seat index once the game is over; null while running and for a draw
  "isDraw": false,                  // new: both heroes fell together (winner is null)
  "gameOverReason": null,           // new: 'heroDefeated' | 'surrender' | 'disconnect' | 'draw' once over
  "surrenderedBy": null,            // new: 'self' | 'opponent' when reason is 'surrender'
  "isAIGame": false,                // new
  "aiDifficulty": null,             // new: 'easy' | 'medium' | 'hard' in AI games
  "eventSeq": 152,                  // new: this state includes all events with seq <= eventSeq
  "events": [ /* new: events with seq > previous delivery, in order (section 5) */ ],
  "player": {
    "hero": { "name": "alice", "health": 24, "maxHealth": 30, "hasUsedAbility": false,
              "id": 1, "abilityName": "Fireblast", "abilityDescription": "Deal 2 damage to enemy hero",
              "abilityCost": 2, "image": "mage",
              "abilityUsable": true,        // new, own hero only (4.1)
              "abilityTargeting": { "mode": "none", "required": false, "targetClass": null, "validTargets": [] } },  // new, own hero only (9)
    "hand":  [ /* full card objects, each with instanceId, "playable" (4.1) and "targeting" (9) */ ],
    "field": [ /* full unit objects, each with instanceId, cannotAttack, sleeping, attackReady (4.1) */ ],
    "deck": 21,                     // number of cards
    "mana": 3, "maxMana": 7,
    "overloadedMana": 0,            // new: mana that will be locked at your next turn start
    "nextTurnExtraMana": 0,         // new: bonus mana at your next turn start
    "fatigueDamage": 0,             // new: damage of your last fatigue draw (the next one deals 1 more)
    "cardBack": "sanctum-seal",     // new: slug of the equipped card back (fixed for the game)
    "username": "alice",
    "secrets": [ /* your own secrets, full card objects */ ]
  },
  "opponent": {
    "hero": { /* like player.hero, without abilityUsable and abilityTargeting */ },
    "hand": [ { "id": "<random per message>", "instanceId": "Q1x…", "type": "unknown",
                "isHidden": true, "name": "Hidden Card", "manaCost": 0 } ],
    "field": [ /* full unit objects */ ],
    "deckSize": 19,
    "mana": 0, "maxMana": 6,
    "overloadedMana": 0, "nextTurnExtraMana": 1,
    "fatigueDamage": 0, "cardBack": "moonstone-ward",
    "username": "bob",
    "secrets": [ { "id": "<instanceId while hidden>", "instanceId": "jOCSia2E8yTo", "type": "secret",
                   "isSecret": true, "isRevealed": false, "triggerType": null,
                   "name": "Secret", "image": "secretCard" } ]
  },
  "notification": null,             // v2: { id, code?, text } (2.3); legacy: string (e.g. "Not enough mana!")
  "replies": [ { "requestId": 7, "ok": true } ],   // new, v2 sender only, only when there are replies (2.3)
  "replyTo": 7,                     // new, v2 sender only (2.3)
  "combatLogMessages": [],          // v2: [{ message (plain text), segments, timestamp }]; legacy: escaped HTML (4.2)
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

`cardBack` is the slug of the card back each player had equipped when the game
started (AI opponents and players without one: `sanctum-seal`); it does not
change during the game.

### 4.1 Hints for the receiver's own side

The server computes what the receiver can do now, with the same checks it uses to
accept a request, so a client never has to re-implement the rules:

| Field | Where | Meaning |
|---|---|---|
| `playable` | each card in `player.hand` | `playCard` with this card would be accepted now (your turn, mana including an enemy Spell Breaker's tax, board space, no duplicate secret, and for a spell with a chosen target at least one valid target, section 9: e.g. Frostbolt with no enemy minion is not playable, `NO_VALID_TARGET`). Spells without a chosen target are playable even when they would affect nothing (an area spell on an empty board), except where the engine refuses them (Mind Control and Mirror Image need room or a target). `false` outside your turn. Hand of Fate is always playable in your turn. |
| `abilityUsable` | `player.hero` | `useHeroAbility` would be accepted now |
| `cannotAttack` | every unit (both boards) | The unit never attacks: its card text says "Cannot attack" (Ancient Guardian). The engine refuses its attacks (`UNIT_CANNOT_ATTACK`), also after it returns from Phantom Mirage. |
| `attackReady` | every unit (both boards) | It is the owner's turn and the engine would accept an attack of this unit now (not frozen, has not attacked, not `cannotAttack`); computed by the same function the engine uses. Its attack may be 0, and Taunt still limits its targets. |
| `sleeping` | every unit (both boards) | It is the owner's turn and the unit cannot attack this turn although it has not attacked (it came into play unable to attack: Sleeping Giant, Rookie Guard, a unit taken by Mind Control, …). Units can otherwise attack in the turn they are played. |

`playable`, `abilityUsable`, `targeting` and `abilityTargeting` are never sent for
the opponent's cards or hero. Units also carry the engine flag `attackedOnTurn`
(the `turnNumber` of their last attack); clients may ignore it.
`test/hints.test.js` checks over random games that `playable`, `abilityUsable`,
every `validTargets` entry (and every other possible target) and `attackReady`
(against every possible attack target) are exactly what the engine accepts.

The legacy `animation` describes the last action and is sent only with the
`gameState` that reports it (`null` afterwards). It exists only for an action that
happened: a refused play, attack or hero power has none (it used to name the card
the player was not allowed to play). For a played secret its `card` is
`{ id: 'secret-<time>', name: 'Secret', type: 'secret', manaCost, image: 'secretCard' }`
without `instanceId`.

### 4.2 Combat log

The server never sends HTML to a v2 client. Each entry of `combatLogMessages` is
`{ message, segments, timestamp }`: `message` is plain text and `segments` is the
same text cut into `{ text, style }` pieces (`message` equals the concatenated
`text`s). Render `text` as text, never as markup; names of players and cards are
in it exactly as stored. `style` is `null` or one of this **closed list**:

| `style` | Used for |
|---|---|
| `self-name` | The receiver's own name |
| `opponent-name` | The opponent's name |
| `spell-name` | A card or unit name |
| `damage` | Damage amounts and damage phrases |
| `heal` | Healing |
| `buff` | Stat or keyword gains |
| `draw` | Card draw |
| `mana` | Mana |
| `freeze` | Freezing |
| `attack` | Attack values |
| `health` | Health values |

A new style would be a protocol change; until then a client should treat an
unknown `style` like `null`. The 2.0 client can also build its log from events
(section 5) and ignore this field.

Legacy clients get `message` as HTML (1.x inserts it with `innerHTML`): the only
markup is the `<span class="…">` of the server's templates; every interpolated
value (player names, card names, numbers) is HTML-escaped, so a name can neither
add markup nor close or open a `<span>`. Each player sees their own name with the
class `player-name` and the opponent's with `enemy-name`.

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
* Order of a dying unit's own on-death ability and the reactions of other units
  to the death (`onUnitDeath`: Blood Cultist, Soul Harvester) – existing engine
  order, which differs by cause and card:
  * **In combat:** the on-death abilities of the dying units first (Ice
    Revenant's freeze before all others, then the attacker's, then the
    defender's), then the reactions to the defender's death, then those to the
    attacker's death.
  * **Killed by a spell or another effect:** Death Prophet and Ice Revenant run
    their own ability **before** the reactions; Phoenix, Frost Spirit and Arcane
    Summoner run it **after** them.
  * Arcane Storm hits both heroes before any unit.

  A renderer should simply play the events in order; the reactions only change
  the reacting unit's attack, so the order does not change the result.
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
* The hints `playable`, `abilityUsable` and `targeting` (4.1, 9), `replies`,
  `replyTo` and `notification` exist only in the receiver's own view; the
  opponent's hand cards carry none of them. `test/protocol2.test.js` checks this.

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
   The opponent gets `opponentReconnected`. If the game has already ended but is
   still held by the server (5 s after the end), the answer is the same
   `reconnectedToGame` with the final state (`gameOver: true`), followed by the
   player's latest `rewardEarned` (3.3) unless this connection already has it
   (otherwise it follows when the result is recorded); the account is not reserved
   again. If the account has several finished games in memory, the answer is for
   the one that ended last. Without a game to return to the server answers
   `reconnectFailed`.
4. From then on the new socket receives normal `gameState` messages that continue
   the sequence.
5. If the player does not return within 30 s, they **lose**: the game ends with
   `reason: 'disconnect'` and the other player wins (the event `gameOver`, a
   final `gameState`, and for a legacy client also the legacy `gameOver`
   message). The result is recorded like any other game (7.1): the player who
   left takes the loss; if they left before the minimum turn (a short game),
   the loss pays them no rewards and the other player gets nothing at all
   (`left_early` / `opponent_left_early`, 3.3). If both players are
   gone, the one whose 30 s run out first loses; disconnecting therefore never
   avoids a loss. Repeated disconnect notices for the same player are ignored
   (one timer, one `opponentDisconnected`).

A reconnect also works without a disconnect: a new socket of the same account
(e.g. a second tab after `session:replaced`) can `attemptReconnect` to take
over the running game; the old socket is unbound. A socket that is bound to
another running game cannot reconnect (`reconnectFailed`).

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

### 6.3 One game per socket and per account

A socket controls exactly one game at a time: the game it was last bound to
(start of a PvP or AI game, or a successful `attemptReconnect`). Binding it to a
new game first drops its listeners for the previous one, and when a game is
removed (5 s after its end) the server stops listening to its sockets for it.
After a reconnect the old socket is unbound, so a stale connection can no longer
play, attack, surrender or chat in that game. An account can be in only one game
at a time (3.1), counting a game being started and a game waiting in the 30 s
reconnect window; it is released as soon as the game ends, so the next game can
start at once (it no longer waits for the 5 s removal). The emote limit (2.4)
belongs to the seat, so a reconnect does not reset it.

---

## 7. Surrender and the end of the game

* `surrender` (`{ requestId? }` or nothing) is accepted from either player while
  the game is running, also during the opponent's turn and while the AI is
  thinking (the AI stops). After the end of the game it is ignored (v2: rejected
  with `GAME_OVER`); sending it twice, or both players at once, has no further
  effect.
* Every end – a defeated hero, a draw, a surrender, a disconnect – goes through
  one pipeline, in this order: the `gameOver` event; both accounts are released
  (they can start the next game at once) and shown `online`; **one** final
  `gameState` to each player; then the result is recorded once and each player
  gets `rewardEarned` (3.3). The game is removed 5 s later; until then
  `resync` still returns the final state, and game actions are refused.
* The final `gameState` has `gameOver: true`, `winner` (seat, `null` for a
  draw), `isDraw`, `gameOverReason`, and for a surrender `surrenderedBy`
  (`'self'` / `'opponent'`). Its last event is `gameOver`.

`gameOverReason` / `gameOver.reason`:

| Reason | Meaning |
|---|---|
| `heroDefeated` | A hero reached 0 health (also through fatigue). |
| `draw` | Both heroes reached 0 health in the same action: `winner: null`, `isDraw: true` in the state and in the event. Recorded as a draw for both (`endReason: 'heroDefeated'` in the database). |
| `surrender` | `surrenderedBy` gave up. |
| `disconnect` | The other player did not return within 30 s (6.1). |

### 7.1 Recording the result

The server records every game exactly once (also a repeated end, a double
disconnect or a retry are one record), through the injected `matchRecorder`
(section 12): mode, both accounts, outcome `player1` / `player2` / `draw`,
`endReason`, `turns` (= `turnNumber`), duration, AI difficulty and both decks.
What it pays is decided by the database (`docs/BACKEND-DESIGN.md` §9.3–9.4; the
numbers below are the `game_rules` defaults):

* a game ended by `surrender` or `disconnect` before turn 4 (short game): the
  player who left takes a normal loss (rank, losses, total games) without gold or
  progress (`left_early`); the other player gets **nothing** — no win, no rank,
  no gold (`opponent_left_early`). A short game that ends by a hero's death is a
  normal game;
* a pair of players counts for at most 5 games against each other per 24 h;
  after that nothing counts for either side, the game is only kept in the history
  (`same_opponent_cap`);
* at most 20 rewarded AI wins per player per rolling 24 h (`ai_daily_cap`);
* AI games never change rank.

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

**`gameOver`** `{ winner: Side | null, isDraw, reason, surrenderedBy: Side | null }` –
`reason` as in section 7; for a draw `winner: null`, `isDraw: true`, `reason: 'draw'`.

```json
{ "seq": 311, "type": "gameOver", "winner": "opponent", "isDraw": false, "reason": "surrender", "surrenderedBy": "self" }
{ "seq": 187, "type": "gameOver", "winner": null, "isDraw": true, "reason": "draw", "surrenderedBy": null }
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

## 9. Targeting

Spells, hero powers and six battlecries hit the target the player chooses
(`remake-design/TARGETING-PROPOSAL.md`, approved, with the b30 card values;
rules in `game/targeting.js`). Implemented since delivery 2 of WP-SRV-GAME.

**Hint in the receiver's own view** (never for the opponent's cards):

```jsonc
// player.hand[i].targeting and player.hero.abilityTargeting (always present)
{ "mode": "chosen",                  // 'none' | 'random' | 'chosen'
  "required": true,                  // a playCard / useHeroAbility without target is rejected (TARGET_REQUIRED)
  "targetClass": "ENEMY_CHARACTER",  // ENEMY_MINION | ENEMY_CHARACTER | FRIENDLY_MINION | FRIENDLY_CHARACTER (null unless chosen)
  "validTargets": [ { "kind": "hero", "owner": "opponent" },
                    { "kind": "unit", "owner": "opponent", "instanceId": "s2C2EudYDwi-" } ] }
```

* `mode: 'none'` – no target or a fixed one (Fireblast always hits the enemy
  hero, area spells, units without a targeted battlecry): `{ mode: 'none',
  required: false, targetClass: null, validTargets: [] }`. `'random'` – the
  server picks (same shape as `'none'`). `'chosen'` – the player picks one of
  `validTargets`.
* `validTargets` is complete and exact: the server accepts these and only these.
  A target the effect would not affect is not offered (Protect on a unit with
  Taunt, a freeze on a frozen unit, a heal on a character at full health).
* Spells and hero powers with `mode: 'chosen'` always need a target. Without a
  valid one they are not `playable` / `abilityUsable` (`NO_VALID_TARGET`;
  `required` stays `true` and `validTargets` is `[]`), and nothing is paid.
* A unit with a targeted battlecry is always playable (if there is room).
  `required` is `true` when it has valid targets (then the player must choose)
  and `false` when it has none: the unit is played, the battlecry is skipped and a
  sent `target` is ignored.

| Card / power | `targetClass` | Effect on the target |
|---|---|---|
| Fireball, Lightning Bolt, Hellfire | ENEMY_CHARACTER | 6 / 3 / 10 damage |
| Unity Strike | ENEMY_CHARACTER | Damage equal to your minions (needs at least one) |
| Frostbolt | ENEMY_MINION | 3 damage and Freeze |
| Holy Strike | ENEMY_MINION | 3 damage; your hero is healed by 2 in any case |
| Death Touch | ENEMY_MINION | Destroy (ignores Divine Shield) |
| Soothing Return | ENEMY_MINION | Returns it to its **owner's** hand (the original owner of a minion stolen by Phantom Mirage) as a fresh card with the same `instanceId`; into a full hand (10) it is destroyed. Your hero is healed by 3 in any case. |
| Mind Control | ENEMY_MINION | You take control permanently (also of a minion the opponent only borrowed) |
| Healing Touch | FRIENDLY_CHARACTER (damaged) | Restore 8 |
| Source Healing | FRIENDLY_CHARACTER (damaged) | Restore one per minion on the board (needs at least one) |
| Fire Elemental, Shadow Assassin, Lava Golem (battlecry) | ENEMY_CHARACTER | 2 / 2 / 3 damage |
| Water Elemental, Frost Warden (battlecry) | ENEMY_MINION (not frozen) | Freeze |
| Mirror Entity (battlecry) | ENEMY_MINION (with other Attack or Health than the Mirror Entity) | Copy its Attack and Health |
| Priest: Lesser Heal | FRIENDLY_CHARACTER (damaged) | Restore 2 |
| Defender: Protect | FRIENDLY_MINION (without Taunt) | Taunt |
| Warrior: Battle Command | FRIENDLY_MINION | +1 Attack |
| Frost Mage: Frost Nova | ENEMY_MINION (not frozen) | Freeze |

Random targets (`mode: 'random'`): Magic Arrows, Mind Copy, Mind Theft and the
battlecries of Chaos Imp, Chaos Lord, Mind Mimic, Spell Seeker and Arcane Scholar.

**Request.** `playCard` and `useHeroAbility` carry `target`, a viewer-relative
entity reference:

```jsonc
{ "kind": "hero", "owner": "self" | "opponent" }
{ "kind": "unit", "owner": "self" | "opponent", "instanceId": "…" }
```

The server validates it against its own `validTargets` before anything is paid:
missing when required → `TARGET_REQUIRED`; not in the set → `INVALID_TARGET`; a
target for a card that takes none is ignored. **Legacy clients** cannot choose: for
them the server picks a valid target itself, as 1.x did (enemy-character effects
hit the enemy hero; heals the own hero when it is damaged, otherwise a damaged
friendly minion; minion effects a random valid minion). Those events say
`targetMode: 'chosen'` like a player's choice.

**Resolution.** If a counter-secret ends the game before the spell resolves (Spell
Reflector killing the caster), the action ends there. If the chosen target is no
longer valid when the effect resolves, the targeted part does nothing; fixed parts
(the heal of Holy Strike and Soothing Return) still happen.

**Result.** `cardPlayed`, `spellCast`, `heroAbilityUsed` and the battlecry's
`triggered` carry `target: Ref` (the chosen target) and `targetMode:
'chosen' | 'random'`; the effects follow as today and `targets` (5.7) still
lists everything hit. The opponent sees the confirmed target with the played card;
there is no live aiming.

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
   only updates the snapshot, `notification` and `replies`.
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
   in the 2.0 client. `notification` is `{ id, code?, text }` meant for this
   player (show `text` as plain text; it arrives once). Match your requests by
   `replies` / `replyTo` (2.3). Build the combat log from events.
9. **End of game:** play the events up to `gameOver`, then show the result from
   `winner` / `isDraw` / `gameOverReason` / `surrenderedBy`. `rewardEarned`
   arrives after the final `gameState`, once the result is recorded.
10. **AI games:** the AI acts with pauses; each action arrives as its own
    `gameState` with its own events, exactly like a human opponent. For v2 the
    first action of an AI turn comes 0.7–1.0 s after the turn starts and every
    further one 0.6–0.9 s after the previous (the AI's first turn of the game
    starts 1.5 s after the game). Legacy clients keep the 1.x pauses (about 2 s).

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
* "+X Health" buffs (Taunt Collector, Zoxus, …) raise `health` but not
  `maxHealth`, so such a unit can have `health > maxHealth`. Healing never lowers
  it (before delivery 2 a heal silently cut it back to `maxHealth`).

---

## 12. Server integration

`meta/app.js` builds the server and calls these `GameManager` hooks (names are
fixed; the meta layer detects them):

| Hook | Called on |
|---|---|
| `joinQueue(socket, data)` | `joinGame` |
| `startAIGame(socket, data)` | `startAIGame` (sends `joinGameResponse` itself) |
| `cancelSearch(socket)` | `cancelSearch` (the caller sends `searchCancelled`) |
| `handleReconnect(socket, userId, lastEventSeq)` | `attemptReconnect`; `false` → `reconnectFailed` |
| `handlePlayerConnect(socket, userId)` | every new connection (registers `request_online_players`, presence) |
| `handleSocketDisconnect(socket)` | the socket's `disconnect` (queue, running game, presence; safe to call twice) |

Everything the game needs from the database comes through objects passed to
`new GameManager(io, options)`; without them it uses the 1.x tables
(`game/backend/legacy.js`, marked LEGACY):

| Option | Interface |
|---|---|
| `loadoutProvider` | `get(userId) → { ok, error?, userId, username, hero, deck: { cards: [{ id, quantity, … }] }, cardBack: { slug, … } }` (`get_match_loadout`) |
| `matchRecorder` | `record(result) → summary | null`, called once per game (7.1) |
| `profileProvider` | `get(userId) → { userId, username, rank } | null` (online list) |
| `catalogProvider` | `getCards() → cards rows` (AI card knowledge) |
| `protocolVersionOf` | `socket → 1 | 2` (1.1) |
