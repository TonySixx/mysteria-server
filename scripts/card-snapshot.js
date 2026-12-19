// Snímek tabulky cards pro AI (game/ai/cardSnapshot.json). AI z něj bere karty,
// když databáze není k dispozici, a odhaduje podle něj soupeřovu ruku.
//
//   node scripts/card-snapshot.js --from-db [--write]
//       Přečte tabulku cards (jen čtení; SUPABASE_URL a SUPABASE_SERVICE_KEY z prostředí)
//       a vypíše rozdíly proti snímku; s --write snímek přepíše.
//   node scripts/card-snapshot.js --apply-migration <soubor.sql> [--write]
//       Bez databáze: přenese do snímku změny karet z migrace ve formátu b30
//       (tabulka _b30_changes: 'cards', jméno, id, pole, typ, stará hodnota, nová hodnota).
//       Hodnota ve snímku musí být stará, nebo už nová; jinak skript skončí chybou.
//
// Bez --write skript nic nezapisuje.
const fs = require('fs');
const path = require('path');

const SNAPSHOT = path.join(__dirname, '..', 'game', 'ai', 'cardSnapshot.json');
const FIELDS = ['name', 'type', 'mana_cost', 'attack', 'health', 'effect', 'image', 'rarity'];

function readSnapshot() {
    return JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
}

// Stejný formát jako dosud: pole, jedna karta na řádek, seřazené podle jména
function formatSnapshot(rows) {
    const sorted = [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const lines = sorted.map(row => '  ' + JSON.stringify(Object.fromEntries(FIELDS.map(field => [field, row[field] ?? null]))));
    return `[\n${lines.join(',\n')}\n]\n`;
}

function diffRows(before, after) {
    const changes = [];
    const byName = new Map(before.map(row => [row.name, row]));
    for (const row of after) {
        const old = byName.get(row.name);
        if (!old) { changes.push(`+ ${row.name}`); continue; }
        for (const field of FIELDS) {
            if ((old[field] ?? null) !== (row[field] ?? null)) changes.push(`~ ${row.name}.${field}: ${JSON.stringify(old[field])} -> ${JSON.stringify(row[field])}`);
        }
        byName.delete(row.name);
    }
    for (const name of byName.keys()) changes.push(`- ${name}`);
    return changes;
}

// SQL řetězec '...' s '' uvnitř
const SQL_STRING = "'((?:[^']|'')*)'";
const unquote = text => text.replace(/''/g, "'");

// Řádky ('cards', 'Jméno', id|NULL, 'pole', 'typ', 'stará', 'nová') z migrace
function readMigrationChanges(sql) {
    const pattern = new RegExp(`\\(\\s*${SQL_STRING}\\s*,\\s*${SQL_STRING}\\s*,\\s*(\\d+|NULL)\\s*,\\s*${SQL_STRING}\\s*,\\s*${SQL_STRING}\\s*,\\s*${SQL_STRING}\\s*,\\s*${SQL_STRING}\\s*\\)`, 'g');
    const changes = [];
    for (const match of sql.matchAll(pattern)) {
        const [, table, name, , field, type, oldValue, newValue] = match;
        changes.push({ table: unquote(table), name: unquote(name), field: unquote(field), type: unquote(type), oldValue: unquote(oldValue), newValue: unquote(newValue) });
    }
    return changes;
}

function applyMigration(rows, changes) {
    const next = rows.map(row => ({ ...row }));
    for (const change of changes.filter(item => item.table === 'cards')) {
        const row = next.find(item => item.name === change.name);
        if (!row) throw new Error(`Karta ${change.name} ve snímku není`);
        if (!FIELDS.includes(change.field)) throw new Error(`Pole ${change.field} snímek nemá`);
        const parse = value => (change.type === 'integer' ? Number(value) : value);
        const current = row[change.field];
        if (current !== parse(change.oldValue) && current !== parse(change.newValue)) {
            throw new Error(`${change.name}.${change.field} je ${JSON.stringify(current)}, čekal jsem starou nebo novou hodnotu`);
        }
        row[change.field] = parse(change.newValue);
    }
    return next;
}

async function readDatabase() {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_KEY;
    if (!url || !key) throw new Error('Chybí SUPABASE_URL nebo SUPABASE_SERVICE_KEY');
    const { createClient } = require('@supabase/supabase-js');
    const client = createClient(url, key, { auth: { persistSession: false } });
    const { data, error } = await client.from('cards').select(FIELDS.join(',')).order('name');
    if (error) throw new Error(error.message);
    return data;
}

async function main(args) {
    const write = args.includes('--write');
    const before = readSnapshot();
    let after;
    if (args.includes('--from-db')) {
        after = await readDatabase();
    } else if (args.includes('--apply-migration')) {
        const file = args[args.indexOf('--apply-migration') + 1];
        if (!file) throw new Error('Chybí soubor migrace');
        after = applyMigration(before, readMigrationChanges(fs.readFileSync(file, 'utf8')));
    } else {
        console.log('Použití: node scripts/card-snapshot.js --from-db | --apply-migration <soubor.sql> [--write]');
        return;
    }
    const changes = diffRows(before, after);
    console.log(changes.length ? changes.join('\n') : 'Snímek odpovídá.');
    if (write && changes.length) {
        fs.writeFileSync(SNAPSHOT, formatSnapshot(after));
        console.log(`Zapsáno: ${SNAPSHOT}`);
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(error => {
        console.error(error.message);
        process.exit(1);
    });
}

module.exports = { formatSnapshot, readMigrationChanges, applyMigration, diffRows };
