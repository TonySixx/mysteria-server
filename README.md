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
| `SUPABASE_JWT_SECRET` | jedna z dvojice | JWT secret projektu (min. 32 znaků, bez mezer) — ověření tokenů hráčů (HS256) |
| `SUPABASE_JWKS_URL` | jedna z dvojice | `https://<projekt>.supabase.co/auth/v1/.well-known/jwks.json` — ověření tokenů podepsaných klíči projektu (ES256/RS256); lze nastavit obojí (viz níže) |
| `SUPABASE_JWT_ISSUER` | ne | očekávaný vydavatel tokenu, výchozí `<SUPABASE_URL>/auth/v1` |
| `CORS_ORIGIN` | ne | povolené originy klienta, oddělené čárkou, přesně (`https://mysteria.vercel.app`; žádné `*`) |
| `MIN_CLIENT_VERSION` | ne | nejnižší verze klienta (např. `2.0.0`); prázdné = připojí se i klient 1.x |
| `LEGAL_TERMS_VERSION` | ne | verze podmínek, kterou musí hráč přijmout; výchozí `1.0` = `TERMS_VERSION` klienta |
| `TRUST_PROXY` | v produkci ano | počet proxy před serverem, které do `X-Forwarded-For` připisují adresu klienta (Render: `1`, viz Nasazení) |
| `MATCH_QUEUE_DIR` | ne | složka pro výsledky čekající na zápis (výchozí `./.data`) |
| `MATCH_QUEUE_MAX` | ne | nejvýš tolik výsledků ve frontě (výchozí `5000`); další jdou s `[ALERT]` do `failed-results.jsonl` |
| `PORT`, `NODE_ENV` | ne | port (Render ho nastaví sám), `production` zapne HSTS |

Bez ověřovacího klíče, s nepoužitelným tajemstvím, s prázdným nebo zástupným (`*`) `CORS_ORIGIN`, v produkci
bez `TRUST_PROXY` nebo s jinou neplatnou hodnotou server nenastartuje a vypíše, která proměnná je špatně
(nikdy ne její hodnotu). Záložní tajemství neexistuje.

**Klíče tokenů.** Když je nastavené `SUPABASE_JWT_SECRET` i `SUPABASE_JWKS_URL`, platí oba: tokeny HS256 se
ověří tajemstvím, ES256/RS256 klíči z JWKS. To je stav jen na dobu přechodu Supabase na asymetrické klíče;
po přechodu (a po vypršení posledních tokenů HS256, nejvýš hodina) **`SUPABASE_JWT_SECRET` smažte**, jinak
by kdokoli se starým tajemstvím dál vyráběl platné tokeny. Sada klíčů JWKS se obnovuje každých 10 minut;
když endpoint nejde, slouží poslední dobrá sada (nejvýš 24 h, s `[ALERT]` v logu) a další pokus přijde
s rostoucím odstupem. Bez jakékoli sady klíčů dostane klient `AUTH_UNAVAILABLE`, ne „neplatný token“.
Token vydaný v budoucnu nebo platný déle než týden se odmítne i se správným podpisem.

## Nasazení (Render)

`render.yaml` nastavuje `NODE_ENV=production` a `TRUST_PROXY=1`; ostatní hodnoty se zadávají v dashboardu.

**Server běží jako jediný proces (jedna instance).** Více procesů nebo instancí za balancerem není
podporováno: hry, fronty hledání, relace účtů, limity připojení i fronta výsledků (`MATCH_QUEUE_DIR`) žijí
v paměti a na disku jednoho procesu. Na Renderu tedy jedna instance bez automatického škálování.

**`TRUST_PROXY` ověřte při každém nasazení na novou platformu.** Server bere adresu klienta (pro limity
připojení) z hlavičky `X-Forwarded-For`, a to položku `TRUST_PROXY`-tou zprava; položky vlevo od ní napsal
klient a neplatí. Správná hodnota je počet proxy, které adresu do hlavičky *připisují*:

- Render (jedna proxy, adresu připisuje): `1`.
- Před Renderem ještě CDN, která adresu také připisuje (např. Cloudflare): `2`.
- Klienti se připojují přímo, bez proxy: `0` (server pak v produkci zapíše `[ALERT]`, ať je to vědomá volba).

Jak to ověřit: připojte se s vlastní hlavičkou `X-Forwarded-For: 203.0.113.1` a podívejte se do logu
proxy / na hlavičku, kterou server dostane — musí být `203.0.113.1, <vaše skutečná adresa>`. Když proxy
adresu nepřipisuje, `=1` by věřilo hodnotě od klienta (každý by si zvolil vlastní adresu a limit obešel);
když je hodnota vyšší, než kolik proxy adresu připisuje (např. `=2` za jedinou proxy), stačí klientovi
poslat dvě podvržené položky. Příliš nízká hodnota (`0` za proxy) naopak dá všem hráčům jednu společnou
adresu.

Limity připojení: z jedné adresy se počítají jen **neúspěšná** přihlášení (odmítnutý token, spojení bez
přihlášení: 20, pak 1 za 2 s) a nejvýš 10 současných nepřihlášených spojení; úspěšná přihlášení se počítají
na účet (10, pak 1 za 5 s). IPv6 adresa se počítá po síti /64 a navíc souhrnně za svou /56 (domácí
přidělení: 60 neúspěšných, pak 1,5 / s; 30 nepřihlášených spojení) a /48 (150, pak 4 / s; 80 spojení),
takže zákazník s mnoha /64 nemá mnohonásobný limit. Globální pojistka počítá jen odmítnuté tokeny (nečinná
spojení ji nekrmí) a z jedné sítě se vyčerpat nedá. Když se otevře (příliv odmítnutých tokenů ze spousty
adres) nebo je otevřeno 1000 nepřihlášených spojení, server zapíše `[ALERT]` a nová spojení pustí jen
malou rezervou (50, pak 10 / s; z jedné adresy / sítě /48 nejvýš 3, pak 1 za 5 s) — a takové spojení
přijme jen od hráče s běžící hrou (návrat do hry); ostatní dostanou `SERVER_BUSY`.

## Připojení klienta (Socket.IO)

- Handshake `auth`: `{ token, clientVersion, protocolVersion }`. `token` je access token ze Supabase
  (ověří se podpis, platnost, vydavatel, `aud`/`role` = `authenticated`; anonymní účet nestačí).
  Identita hráče je jen `sub` z tokenu; `userId` a `username` od klienta se ignorují, jméno se bere z databáze.
- Odmítnutí přijde jako `connect_error` s `err.data = { code, message }`: `AUTH_TOKEN_MISSING`,
  `AUTH_TOKEN_INVALID`, `AUTH_TOKEN_EXPIRED`, `AUTH_ACCOUNT_REQUIRED`, `AUTH_UNAVAILABLE`,
  `CLIENT_OUTDATED` (+ `minVersion`), `PROTOCOL_UNSUPPORTED`, `RATE_LIMITED`, `SERVER_BUSY`.
- `auth:refresh` `{ token }` s potvrzením → `{ ok: true, expiresAt }` nebo `{ ok: false, code }`
  (bez potvrzení přijde událost `auth:refreshed`). Token jiného účtu spojení ukončí.
  Klient 2.0, který token neobnoví, dostane po vypršení `auth:expired` a odpojí se (nikdy uprostřed hry).
- Jeden účet = jedno spojení: nové spojení převezme staré, staré dostane `session:replaced` a hned se odpojí,
  takže `attemptReconnect` na novém spojení funguje okamžitě.
- Limity na každou událost (chat 5 / 10 s, herní akce 40 naráz a pak 20 / s, hledání hry 3 naráz, …); přes limit
  přijde `RATE_LIMITED` (u `joinGame`/`startAIGame` vždy jako `joinGameResponse`), stálé zahlcování spojení ukončí.
  Omezený je i počet připojení z jedné adresy a origin prohlížeče.
- REST: zůstal jen `GET /api/ping`. Staré `/api/decks`, `/api/heroes`, `PATCH /api/profiles/hero`
  a statické soubory jsou pryč (nahradily je funkce databáze).

## Zápis výsledků

Výsledek každé hry zapisuje jen server: na migrované databázi funkcí `record_match_result` (pravidla odměn,
ranku a ochrany proti zneužití jsou v ní, server je neopakuje), na databázi bez migrací 2.0 kódem LEGACY
(níže). Zápis přes `record_match_result` je idempotentní podle id hry.

Výsledek se zapíše do fronty `MATCH_QUEUE_DIR/pending-results.jsonl` (žurnál, každý zápis s fsync) **dřív**,
než se pošle do databáze, a z fronty zmizí, až ho databáze přijme. Pád nebo SIGTERM uprostřed zápisu ho
tedy neztratí; při SIGTERM server počká na rozběhnuté zápisy (nejvýš 10 s) a zbytek zůstane ve frontě
na příští start. Když databáze neodpovídá, server výsledek zkouší zapsat znovu s rostoucím odstupem
(i po restartu); hráč dostane `rewardEarned` s `delayed: true` a `gameId`, jakmile se to podaří (v jednom
procesu nejvýš jednou na hru). Balíčky se ve frontě ukládají jako jména/id karet s počty (asi 1 KB na hru).
Chybu samotné funkce (P0001, 22003, …) server neopakuje: výsledek zaloguje s `[ALERT]` a uloží do
`failed-results.jsonl`; tam skončí s `[ALERT]` i výsledek, který se nepodaří zapsat 7 dní, a výsledky nad
`MATCH_QUEUE_MAX`. Poškozený řádek fronty se při startu nahlásí `[ALERT]`, soubor se zkopíruje vedle
a čitelné výsledky zůstanou (nečitelný starý `pending-results.json` se odloží jako `….damaged-…`).
Žurnál se přepisuje (zhušťuje) na pozadí, nejvýš jednou na každých ~1000 nových řádků, takže ani
vyprázdnění dlouhé fronty po výpadku nezdrží zápis nových výsledků.

Na Renderu bez trvalého disku se fronta při novém nasazení ztratí; před vypnutím se server pokusí frontu
vyprázdnit (SIGTERM).

## Přechod na 2.0 (LEGACY)

Server sám zjistí, které funkce a tabulky 2.0 v databázi jsou (`get_match_loadout`, `record_match_result`,
`legal_acceptances`, `legal_documents`), každou zvlášť, při startu (server už přitom poslouchá; start
čeká na odpovědi nejvýš 10 s) a pak každých 10 minut. Dokud nejsou, používá kód označený LEGACY
(`meta/legacy.js`: balíček a zápis výsledku po staru), který se při vydání 2.0 smaže.

LEGACY zapisuje bez idempotence, proto se zapíná opatrně, aby se žádná hra nezaplatila dvakrát:

- „Funkce chybí“ server usoudí jen z prvních odpovědí procesu, a to až po třech shodných „nenalezeno“
  (PGRST202/PGRST205). Jiná chyba nebo nečekaná odpověď znamená „nevím“: výsledky čekají ve frontě
  a hry se nespustí.
- Jakmile byla funkce v tomto procesu jednou dostupná, pozdější „nenalezeno“ (PostgREST zrovna načítá
  schéma, vrácená migrace) LEGACY nezapne: server zapíše `[ALERT]`, výsledky čekají a LEGACY zůstane
  vypnuté až do restartu. Totéž platí pro právní bránu — nikdy se neotevře sama od sebe.
- Výsledek, který už jednou odešel do `record_match_result`, nikdy nepůjde přes LEGACY (ani po restartu);
  když ho databáze nepřijme do 7 dní, skončí s `[ALERT]` ve `failed-results.jsonl`.
- Databáze, která má cokoli z 2.0 (např. právní tabulky), není 1.x: „nenalezeno“ u jiné funkce znamená
  „nevím“ (fronta, `[ALERT]`), nikdy LEGACY. Jakmile server databázi jednou uvidí jako 2.0, zapíše to do
  `MATCH_QUEUE_DIR/db-seen-v2.json` (s adresou databáze) a ani po restartu už LEGACY nezapne. Úmyslný
  návrat na databázi 1.x = smazat ten soubor.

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
