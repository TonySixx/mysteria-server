'use strict';

// The data GameManager asks for (interfaces agreed with WP-SRV-GAME):
//   loadoutProvider.get(userId)  -> Promise<Loadout>  (the JSON of get_match_loadout)
//   profileProvider.get(userId)  -> Promise<{ userId, username, rank } | null>
//   catalogProvider.getCards()   -> Promise<cardsRow[]>
// Everything comes from the database; nothing the client sends is used. Usernames
// are returned exactly as stored: they are untrusted text, and every consumer must
// treat them as plain text (never as HTML).

const { isUuid } = require('./auth');

const ABILITY_COST_MIN = 0;
const ABILITY_COST_MAX = 10;

// Thrown when a provider cannot answer. GameManager may show `message` to the
// player, so it stays a plain sentence; `detail` (for the log) says what failed.
const PLAYER_MESSAGE = 'Your game data could not be loaded. Try again in a moment.';

class ProviderError extends Error {
    constructor(detail, message = PLAYER_MESSAGE) {
        super(message);
        this.name = 'ProviderError';
        this.detail = detail;
    }
}

function clampAbilityCost(value) {
    const cost = Number.isInteger(value) ? value : 2;
    return Math.min(ABILITY_COST_MAX, Math.max(ABILITY_COST_MIN, cost));
}

// Defensive check of the loadout JSON before GameManager builds a game from it.
function normalizeLoadout(raw, userId) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ProviderError('loadout: not an object');
    if (raw.ok === false) {
        return { ...raw, ok: false, error: typeof raw.error === 'string' ? raw.error : 'server_error', userId };
    }
    if (raw.userId !== userId) throw new ProviderError('loadout: user id mismatch');
    if (typeof raw.username !== 'string' || raw.username.length === 0) throw new ProviderError('loadout: no username');
    const hero = raw.hero;
    if (!hero || typeof hero !== 'object' || !Number.isInteger(hero.id)) throw new ProviderError('loadout: no hero');
    const deck = raw.deck;
    if (!deck || !Array.isArray(deck.cards) || deck.cards.length === 0) throw new ProviderError('loadout: no deck');
    for (const card of deck.cards) {
        if (!card || !Number.isInteger(card.id) || !Number.isInteger(card.quantity) || card.quantity < 1 || card.quantity > 2) {
            throw new ProviderError('loadout: malformed deck card');
        }
    }
    return {
        ...raw,
        ok: true,
        error: null,
        hero: { ...hero, ability_cost: clampAbilityCost(hero.ability_cost) }
    };
}

// db, caps (Capabilities), legal (LegalGate), legacy (LEGACY backend)
function createLoadoutProvider({ db, caps, legal, legacy, log = console }) {
    async function legalRefusal(userId, loadout) {
        const state = await caps.ensureKnown('legalAcceptances');
        // LEGACY database (no 2.0 migrations at all): no gate. A 2.0 loadout without the
        // acceptance table is not a state the migrations produce: refuse.
        if (state === 'missing' && caps.state('matchLoadout') === 'missing') return null;
        if (state !== 'available') {
            // Fail closed: the table exists (or might) but cannot be read.
            log.error(`[meta] legal gate: legal_acceptances is ${state}; refusing the game start`);
            throw new ProviderError('legal acceptances cannot be read');
        }
        if (await legal.hasAccepted(userId)) return null;
        return { ...loadout, ok: false, error: 'legal_acceptance_required' };
    }

    async function get(userId) {
        if (!isUuid(userId)) throw new ProviderError('loadout: invalid user id');
        const state = await caps.ensureKnown('matchLoadout');
        let loadout;
        if (state === 'available') {
            loadout = normalizeLoadout(await db.rpc('get_match_loadout', { p_user_id: userId }), userId);
        } else if (state === 'missing') {
            // LEGACY: get_match_loadout is not deployed (decided at start-up, capabilities.js)
            loadout = normalizeLoadout(await legacy.loadout(userId), userId);
        } else {
            // unknown or denied: refuse rather than guess
            throw new ProviderError(`get_match_loadout is ${state}`);
        }
        if (loadout.ok === false) return loadout;
        return (await legalRefusal(userId, loadout)) || loadout;
    }

    return {
        async get(userId) {
            try {
                return await get(userId);
            } catch (error) {
                if (error instanceof ProviderError) throw error;
                // database errors name functions and tables: keep them in the log only
                throw new ProviderError(error && error.message);
            }
        }
    };
}

function createProfileProvider({ db }) {
    return {
        async get(userId) {
            if (!isUuid(userId)) return null;
            const row = await db.run(
                db.table('profiles').select('id, username, rank').eq('id', userId).maybeSingle(), 'profile');
            if (!row) return null;
            return { userId: row.id, username: row.username, rank: row.rank };
        }
    };
}

function createCatalogProvider({ db }) {
    return {
        async getCards() {
            const rows = await db.run(db.table('cards').select('*').order('id', { ascending: true }), 'card catalogue');
            if (!Array.isArray(rows) || rows.length === 0) throw new ProviderError('card catalogue is empty');
            return rows;
        }
    };
}

module.exports = {
    createLoadoutProvider, createProfileProvider, createCatalogProvider, normalizeLoadout, clampAbilityCost, ProviderError
};
