// Zprávy combat logu.
//
// Engine skládá zprávy šablonou html`…`: značky <span class="…"> napsané v šabloně
// zůstanou, každá dosazená hodnota (jméno hráče, jméno karty, číslo) se escapuje.
// Jméno hráče tak nikdy nemůže přidat značku, ani povolený <span>.
//
// Klient 1.x dostane zprávu jako HTML (vkládá ji přes innerHTML); pro jistotu ještě
// projde sanitizací, která propustí jen <span class="slovo"> a </span>.
// Klient 2.0 HTML nedostane vůbec: zpráva je prostý text a segments je seznam
// úseků { text, style } (viz docs/PROTOCOL.md, combat log).

const ALLOWED_TAG = /^<span class="[a-z-]+">$|^<\/span>$/;
const TAG = /(<\/?[^<>]*>?)/;
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const escapeHtml = text => String(text).replace(/[&<>"']/g, char => ENTITIES[char]);

// Escapuje text, ale už escapované entity nechá (sanitizace je tak idempotentní
// a hotové HTML ze šablony html`…` nezmění)
const escapeText = text => text.replace(/&(?!(?:amp|lt|gt|quot|#39);)|[<>"']/g, char => ENTITIES[char]);

const unescapeHtml = text => text.replace(/&(amp|lt|gt|quot|#39);/g, (entity, name) => ({
    amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'"
})[name]);

// Hotové HTML, které se při dosazení do šablony neescapuje
class SafeHtml {
    constructor(value) {
        this.value = value;
    }

    toString() {
        return this.value;
    }
}

// Šablona zprávy: html`<span class="spell-name">${card.name}</span>`
function html(strings, ...values) {
    let result = strings[0];
    values.forEach((value, index) => {
        result += (value instanceof SafeHtml ? value.value : escapeHtml(value)) + strings[index + 1];
    });
    return new SafeHtml(result);
}

// Spojí hotové kusy HTML (třeba seznam zasažených cílů)
const joinHtml = (parts, separator) => new SafeHtml(parts.map(part => (part instanceof SafeHtml ? part.value : escapeHtml(part))).join(escapeHtml(separator)));

function sanitizeLogHtml(message) {
    return String(message)
        .split(TAG)
        .map(part => (ALLOWED_TAG.test(part) ? part : escapeText(part)))
        .join('');
}

// Šablony barví jména podle pevného místa u stolu: hráč 0 = player-name,
// hráč 1 = enemy-name. Hráč 1 dostane barvy prohozené, aby "player-name"
// byl vždycky on sám.
function logForViewer(message, viewer) {
    if (viewer !== 1) return message;
    return message.replace(/<span class="(player-name|enemy-name)">/g,
        (tag, name) => `<span class="${name === 'player-name' ? 'enemy-name' : 'player-name'}">`);
}

// Styly úseků pro klienta 2.0 (uzavřený seznam, docs/PROTOCOL.md): jména z pohledu
// příjemce, ostatní podle třídy v šabloně. Neznámá třída = bez stylu (null).
const SEGMENT_STYLES = {
    'player-name': 'self-name', 'enemy-name': 'opponent-name', 'spell-name': 'spell-name',
    damage: 'damage', heal: 'heal', buff: 'buff', draw: 'draw', mana: 'mana', freeze: 'freeze',
    attack: 'attack', health: 'health'
};

// Zpráva (už z pohledu příjemce, viz logForViewer) jako prostý text a úseky
// { text, style }; style je null, nebo slovo jako 'spell-name', 'damage', 'heal'
function logSegments(message) {
    const segments = [];
    const styles = [];
    for (const part of sanitizeLogHtml(message).split(TAG)) {
        if (part === '') continue;
        const open = /^<span class="([a-z-]+)">$/.exec(part);
        if (open) {
            styles.push(SEGMENT_STYLES[open[1]] || null);
        } else if (part === '</span>') {
            styles.pop();
        } else {
            const text = unescapeHtml(part);
            const style = styles.length ? styles[styles.length - 1] : null;
            const last = segments[segments.length - 1];
            if (last && last.style === style) last.text += text;
            else segments.push({ text, style });
        }
    }
    return { text: segments.map(segment => segment.text).join(''), segments };
}

module.exports = { html, joinHtml, SafeHtml, sanitizeLogHtml, logForViewer, logSegments, escapeHtml, SEGMENT_STYLES };
