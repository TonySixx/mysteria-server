'use strict';

// Legal gate (registration-consent.md, BACKEND-DESIGN §8): a player may start a PvP
// or AI game only after accepting the current Terms of Service.
//
// * The only source is the server-side table legal_acceptances (append-only, server
//   time, written by the database functions accept_terms / the sign-up trigger).
//   The token's user_metadata is editable by the user and is never consulted.
// * The version that must have been accepted is the server's LEGAL_TERMS_VERSION
//   (default '1.0'), which must equal TERMS_VERSION in the client's
//   src/legal/versions.ts and the current 'terms' row in legal_documents.
//   checkDocuments() reports a mismatch at start-up.
// * Before the 2.0 migrations (no legal_acceptances table) there is nothing to check:
//   LEGACY behaviour, no gate.

class LegalGate {
    constructor({ db, termsVersion, log = console }) {
        this.db = db;
        this.termsVersion = termsVersion;
        this.log = log;
    }

    async hasAccepted(userId) {
        const rows = await this.db.run(
            this.db.table('legal_acceptances')
                .select('id')
                .eq('user_id', userId)
                .eq('terms_version', this.termsVersion)
                .eq('age_confirmed', true)
                .limit(1),
            'legal acceptance');
        return Array.isArray(rows) && rows.length > 0;
    }

    // Compares the server's Terms version with the database's current one.
    // Returns { ok, current } and logs an error on a mismatch.
    async checkDocuments() {
        const rows = await this.db.run(
            this.db.table('legal_documents').select('version').eq('document', 'terms').eq('is_current', true).limit(1),
            'current terms');
        const current = Array.isArray(rows) && rows[0] ? String(rows[0].version) : null;
        const ok = current === this.termsVersion;
        if (!ok) {
            this.log.error(`[meta] LEGAL_TERMS_VERSION is ${this.termsVersion} but the current Terms in legal_documents are `
                + `${current ?? '(none)'}: players who accept the current Terms cannot pass the legal gate until both match`);
        }
        return { ok, current };
    }
}

module.exports = { LegalGate };
