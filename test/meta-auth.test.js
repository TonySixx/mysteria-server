'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SignJWT, generateKeyPair } = require('jose');

const { createTokenVerifier } = require('../meta/auth');
const { SECRET, ISSUER, USERS, mintToken, createSigningKeys } = require('./meta/fakes');

const verifier = createTokenVerifier({ jwtSecret: SECRET, issuer: ISSUER });

async function rejects(promise, code) {
    await assert.rejects(promise, error => {
        assert.equal(error.code, code);
        assert.match(error.message, /^[\x20-\x7E]+$/, 'English, printable message');
        return true;
    });
}

test('ověření tokenu: platný HS256 token Supabase dá id uživatele ze sub a čas vypršení', async () => {
    const token = await mintToken({ sub: USERS.alice.toUpperCase() });
    const identity = await verifier(token);
    assert.equal(identity.userId, USERS.alice);
    assert.ok(identity.expiresAt > Date.now());
});

test('ověření tokenu: podvržený podpis, alg none a cizí algoritmus jsou odmítnuté', async () => {
    await rejects(verifier(await mintToken({ secret: 'another-secret-another-secret-0123456789' })), 'AUTH_TOKEN_INVALID');
    // unsigned token ("alg": "none")
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub: USERS.alice, role: 'authenticated', aud: 'authenticated',
        iss: ISSUER, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    await rejects(verifier(`${header}.${body}.`), 'AUTH_TOKEN_INVALID');
    // HS512 with the right secret: algorithm not pinned -> refused
    const hs512 = await new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'HS512' })
        .setSubject(USERS.alice).setIssuer(ISSUER).setAudience('authenticated').setExpirationTime('1h')
        .sign(new TextEncoder().encode(SECRET));
    await rejects(verifier(hs512), 'AUTH_TOKEN_INVALID');
    await rejects(verifier('not-a-jwt'), 'AUTH_TOKEN_INVALID');
    await rejects(verifier('x'.repeat(9000)), 'AUTH_TOKEN_INVALID');
});

test('ověření tokenu: vypršený token, chybějící token', async () => {
    await rejects(verifier(await mintToken({ expiresInSeconds: -60 })), 'AUTH_TOKEN_EXPIRED');
    await rejects(verifier(undefined), 'AUTH_TOKEN_MISSING');
    await rejects(verifier(''), 'AUTH_TOKEN_MISSING');
    await rejects(verifier({ token: 'x' }), 'AUTH_TOKEN_MISSING');
});

test('ověření tokenu: issuer, audience, role, sub a anonymní účet se kontrolují', async () => {
    await rejects(verifier(await mintToken({ issuer: 'https://evil.example/auth/v1' })), 'AUTH_TOKEN_INVALID');
    await rejects(verifier(await mintToken({ issuer: null })), 'AUTH_TOKEN_INVALID');
    await rejects(verifier(await mintToken({ audience: 'service' })), 'AUTH_TOKEN_INVALID');
    // the anon key and the service-role key are JWTs signed with the same secret
    await rejects(verifier(await mintToken({ role: 'anon', sub: null })), 'AUTH_TOKEN_INVALID');
    await rejects(verifier(await mintToken({ role: 'service_role' })), 'AUTH_TOKEN_INVALID');
    await rejects(verifier(await mintToken({ sub: 'not-a-uuid' })), 'AUTH_TOKEN_INVALID');
    await rejects(verifier(await mintToken({ sub: null })), 'AUTH_TOKEN_INVALID');
    await rejects(verifier(await mintToken({ extra: { is_anonymous: true } })), 'AUTH_ACCOUNT_REQUIRED');
});

test('ověření tokenu: podpisové klíče projektu (JWKS, ES256); HS256 bez nastaveného tajemství neprojde', async () => {
    const { privateKey, jwks } = await createSigningKeys();
    const jwksOnly = createTokenVerifier({ jwks, issuer: ISSUER });
    const es256 = await mintToken({ alg: 'ES256', key: privateKey, kid: 'test-key' });
    assert.equal((await jwksOnly(es256)).userId, USERS.alice);
    await rejects(jwksOnly(await mintToken()), 'AUTH_TOKEN_INVALID');

    // a key that is not in the project's key set
    const stranger = await generateKeyPair('ES256');
    await rejects(jwksOnly(await mintToken({ alg: 'ES256', key: stranger.privateKey, kid: 'test-key' })), 'AUTH_TOKEN_INVALID');

    // both configured (key rotation): both kinds verify
    const both = createTokenVerifier({ jwks, jwtSecret: SECRET, issuer: ISSUER });
    assert.equal((await both(es256)).userId, USERS.alice);
    assert.equal((await both(await mintToken())).userId, USERS.alice);
});

test('ověření tokenu: bez tajemství i bez JWKS se ověřovač nevytvoří (žádný záložní klíč)', () => {
    assert.throws(() => createTokenVerifier({ issuer: ISSUER }), /no fallback/);
    assert.throws(() => createTokenVerifier({ jwtSecret: '', issuer: ISSUER }), /no fallback/);
});
