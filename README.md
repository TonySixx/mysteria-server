# Mysteria Server

Backend implementace pro online karetní hru Mysteria.

## Technologie

- Node.js
- Express
- Socket.IO
- Supabase

## Instalace

## Konfigurace

Proměnné prostředí (vzor bez hodnot je v `env_example.txt`; skutečné hodnoty nikdy necommitujte):

| Proměnná | Povinná | K čemu |
|---|---|---|
| `SUPABASE_URL` | ano | adresa projektu Supabase (https) |
| `SUPABASE_SERVICE_KEY` | ano | klíč service_role, jen pro server |
| `SUPABASE_JWT_SECRET` | jedna z dvojice | JWT secret projektu (min. 32 znaků) — ověření tokenů hráčů (HS256) |
| `SUPABASE_JWKS_URL` | jedna z dvojice | `https://<projekt>.supabase.co/auth/v1/.well-known/jwks.json` — ověření tokenů podepsaných klíči projektu (ES256/RS256); lze nastavit obojí |
| `SUPABASE_JWT_ISSUER` | ne | očekávaný vydavatel tokenu, výchozí `<SUPABASE_URL>/auth/v1` |
| `CORS_ORIGIN` | ne | povolené originy klienta, oddělené čárkou, přesně (`https://mysteria.vercel.app`) |
| `MIN_CLIENT_VERSION` | ne | nejnižší verze klienta (např. `2.0.0`); prázdné = připojí se i klient 1.x |
| `LEGAL_TERMS_VERSION` | ne | verze podmínek, kterou musí hráč přijmout; výchozí `1.0` = `TERMS_VERSION` klienta |
| `TRUST_PROXY` | ne | počet proxy před serverem (Render: `1`) pro limit připojení z jedné adresy |
| `MATCH_QUEUE_DIR` | ne | složka pro výsledky čekající na zápis (výchozí `./.data`) |
| `PORT`, `NODE_ENV` | ne | port (Render ho nastaví sám), `production` zapne HSTS |

Bez ověřovacího klíče, s krátkým tajemstvím nebo s neplatnou hodnotou server nenastartuje a vypíše,
která proměnná je špatně (nikdy ne její hodnotu). Záložní tajemství neexistuje.

## Připojení klienta (Socket.IO)

- Handshake `auth`: `{ token, clientVersion, protocolVersion }`. `token` je access token ze Supabase
  (ověří se podpis, platnost, vydavatel, `aud`/`role` = `authenticated`; anonymní účet nestačí).
  Identita hráče je jen `sub` z tokenu; `userId` a `username` od klienta se ignorují, jméno se bere z databáze.
- Odmítnutí přijde jako `connect_error` s `err.data = { code, message }`: `AUTH_TOKEN_MISSING`,
  `AUTH_TOKEN_INVALID`, `AUTH_TOKEN_EXPIRED`, `AUTH_ACCOUNT_REQUIRED`, `AUTH_UNAVAILABLE`,
  `CLIENT_OUTDATED` (+ `minVersion`), `PROTOCOL_UNSUPPORTED`.
- `auth:refresh` `{ token }` s potvrzením → `{ ok: true, expiresAt }` nebo `{ ok: false, code }`
  (bez potvrzení přijde událost `auth:refreshed`). Token jiného účtu spojení ukončí.
  Klient 2.0, který token neobnoví, dostane po vypršení `auth:expired` a odpojí se (nikdy uprostřed hry).
- Jeden účet = jedno spojení: nové spojení převezme staré, staré dostane `session:replaced` a hned se odpojí,
  takže `attemptReconnect` na novém spojení funguje okamžitě.
- Limity na každou událost (chat 5 / 10 s, herní akce 20 / s, hledání hry 3 naráz, …); přes limit
  přijde `RATE_LIMITED` (u `joinGame`/`startAIGame` vždy jako `joinGameResponse`), stálé zahlcování spojení ukončí.
  Omezený je i počet připojení z jedné adresy a origin prohlížeče.
- REST: zůstal jen `GET /api/ping`. Staré `/api/decks`, `/api/heroes`, `PATCH /api/profiles/hero`
  a statické soubory jsou pryč (nahradily je funkce databáze).

## Zápis výsledků

Výsledek každé hry zapisuje jen server, a to funkcí `record_match_result` (pravidla odměn, ranku a ochrany
proti zneužití jsou v ní, server je neopakuje). Zápis je idempotentní podle id hry. Když databáze
neodpovídá, výsledek se uloží do `MATCH_QUEUE_DIR/pending-results.json` a server ho zkouší zapsat znovu
(i po restartu); hráč dostane `rewardEarned` s `delayed: true`, jakmile se to podaří. Chybu samotné funkce
server neopakuje: výsledek zaloguje s `[ALERT]` a uloží do `failed-results.jsonl`.

Na Renderu bez trvalého disku se fronta při novém nasazení ztratí; před vypnutím se server pokusí frontu
vyprázdnit (SIGTERM).

## Přechod na 2.0 (LEGACY)

Server sám zjistí, které funkce a tabulky 2.0 v databázi jsou (`get_match_loadout`, `record_match_result`,
`legal_acceptances`, `legal_documents`), každou zvlášť, při startu a pak každých 10 minut. Dokud nejsou,
používá kód označený LEGACY (`meta/legacy.js`: balíček a zápis výsledku po staru). `meta/compat.js` drží
spolupráci s dnešním `GameManager.js`. Obojí se při vydání 2.0 smaže.

## Testy

```bash
npm test                              # všechny unit testy (bez sítě a bez databáze)
bash test/meta/integration/run.sh     # server proti lokální databázi (postgres:15.8 + PostgREST v Dockeru)
bash db/tests/run_tests.sh            # migrace databáze
```

Integrační test si spustí vlastní kontejnery, po skončení je smaže a živé databáze se nedotkne.

## AI protivníci

Kód je ve složce `game/ai`:

| Soubor | K čemu slouží |
|---|---|
| `difficulties.js` | nastavení obtížností a odměn |
| `decks.js` | balíčky |
| `personalities.js` | postavy a jejich hlášky |
| `chat.js` | kdy a na co AI v chatu reaguje |
| `planner.js` | hledání nejlepšího tahu |
| `evaluation.js` | hodnocení pozice |
| `simulator.js` | simulace tahů a skrytí informací, které AI nesmí znát |
| `catalog.js` | karty z databáze a záložní `cardSnapshot.json` |

```bash
npm test                  # testy
npm run ai:arena          # o kolik je která obtížnost silnější
npm run ai:arena balance  # vyváženost balíčků
```

Po změně karet v databázi spusťte `npm run ai:arena balance` a podle výsledku upravte balíčky.
Nová karta se speciálním efektem potřebuje hodnotu v `evaluation.js`, jinak ji AI bere jen podle útoku a zdraví.
Aréna počítá s hodnotami v `cardSnapshot.json`, takže ho nejdřív aktualizujte.
