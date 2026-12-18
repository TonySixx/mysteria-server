# Mysteria Server

Backend implementace pro online karetní hru Mysteria.

## Technologie

- Node.js
- Express
- Socket.IO
- Supabase

## Instalace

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
