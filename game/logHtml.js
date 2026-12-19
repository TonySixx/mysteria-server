// HTML zpráv combat logu pro klienta 1.x (klient 2.0 si log skládá z událostí).
//
// Šablony v enginu skládají zprávy z <span class="…"> a textu, do kterého patří
// i jména hráčů a karet. Jméno může obsahovat cokoli, proto každá zpráva projde
// sanitizací: projdou jen značky <span class="slovo"> a </span>, všechno ostatní
// se escapuje. Hráčem zadaný text se tak ke klientovi nikdy nedostane jako HTML.

const ALLOWED_TAG = /^<span class="[a-z-]+">$|^<\/span>$/;
const TAG = /(<\/?[^<>]*>?)/;

const escapeHtml = text => text.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

function sanitizeLogHtml(html) {
    return String(html)
        .split(TAG)
        .map(part => (ALLOWED_TAG.test(part) ? part : escapeHtml(part)))
        .join('');
}

// Šablony barví jména podle pevného místa u stolu: hráč 0 = player-name,
// hráč 1 = enemy-name. Hráč 1 dostane barvy prohozené, aby "player-name"
// byl vždycky on sám.
function logForViewer(html, viewer) {
    if (viewer !== 1) return html;
    return html.replace(/<span class="(player-name|enemy-name)">/g,
        (tag, name) => `<span class="${name === 'player-name' ? 'enemy-name' : 'player-name'}">`);
}

module.exports = { sanitizeLogHtml, logForViewer, escapeHtml };
