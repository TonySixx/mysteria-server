'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig, ConfigError } = require('../meta/config');
const { parseVersion, compareVersions } = require('../meta/version');

const BASE = {
    SUPABASE_URL: 'https://abcdefgh.supabase.co',
    SUPABASE_SERVICE_KEY: 'service-key',
    SUPABASE_JWT_SECRET: 'x'.repeat(40)
};

function fails(env, pattern) {
    assert.throws(() => loadConfig(env), error => error instanceof ConfigError && pattern.test(error.message));
}

test('konfigurace: výchozí hodnoty a odvozený issuer', () => {
    const config = loadConfig(BASE);
    assert.equal(config.jwtIssuer, 'https://abcdefgh.supabase.co/auth/v1');
    assert.deepEqual(config.corsOrigins, ['https://mysteria.vercel.app']);
    assert.equal(config.termsVersion, '1.0');
    assert.equal(config.minClientVersion, null);
    assert.equal(config.port, 3001);
    assert.equal(config.trustProxy, 0);
    assert.ok(config.matchQueueDir.endsWith('.data'));
});

test('konfigurace: server bez způsobu ověření tokenů nenastartuje', () => {
    fails({ ...BASE, SUPABASE_JWT_SECRET: '' }, /refuses to start/);
    fails({ ...BASE, SUPABASE_JWT_SECRET: 'short' }, /too short/);
    const jwks = loadConfig({ ...BASE, SUPABASE_JWT_SECRET: '', SUPABASE_JWKS_URL: 'https://abcdefgh.supabase.co/auth/v1/.well-known/jwks.json' });
    assert.equal(jwks.jwtSecret, null);
    assert.ok(jwks.jwksUrl.endsWith('/jwks.json'));
});

test('konfigurace: povinné proměnné, https, CORS jen jako čisté originy', () => {
    fails({ ...BASE, SUPABASE_URL: '' }, /SUPABASE_URL is required/);
    fails({ ...BASE, SUPABASE_SERVICE_KEY: '' }, /SUPABASE_SERVICE_KEY is required/);
    fails({ ...BASE, SUPABASE_URL: 'http://example.com' }, /https/);
    assert.equal(loadConfig({ ...BASE, SUPABASE_URL: 'http://127.0.0.1:54321' }).jwtIssuer, 'http://127.0.0.1:54321/auth/v1');
    fails({ ...BASE, CORS_ORIGIN: 'https://a.example/' }, /bare origins/);
    fails({ ...BASE, CORS_ORIGIN: '*' }, /CORS_ORIGIN/);
    assert.deepEqual(loadConfig({ ...BASE, CORS_ORIGIN: 'http://localhost:5173, https://mysteria.vercel.app' }).corsOrigins,
        ['http://localhost:5173', 'https://mysteria.vercel.app']);
});

test('konfigurace: chybová hláška nikdy neobsahuje hodnotu proměnné', () => {
    const secret = 'secret-value-that-must-not-leak';
    try {
        loadConfig({ ...BASE, SUPABASE_JWT_SECRET: secret.slice(0, 20) });
        assert.fail('expected a ConfigError');
    } catch (error) {
        assert.ok(!error.message.includes(secret.slice(0, 20)));
    }
});

test('konfigurace: MIN_CLIENT_VERSION, LEGAL_TERMS_VERSION, TRUST_PROXY, PORT', () => {
    assert.equal(loadConfig({ ...BASE, MIN_CLIENT_VERSION: '2.0.0' }).minClientVersion, '2.0.0');
    fails({ ...BASE, MIN_CLIENT_VERSION: 'v2' }, /MIN_CLIENT_VERSION/);
    assert.equal(loadConfig({ ...BASE, LEGAL_TERMS_VERSION: '1.1' }).termsVersion, '1.1');
    fails({ ...BASE, LEGAL_TERMS_VERSION: '1.0; drop table' }, /LEGAL_TERMS_VERSION/);
    assert.equal(loadConfig({ ...BASE, TRUST_PROXY: '1' }).trustProxy, 1);
    fails({ ...BASE, TRUST_PROXY: 'yes' }, /TRUST_PROXY/);
    fails({ ...BASE, PORT: '70000' }, /PORT/);
});

test('verze klienta: porovnání včetně předběžných verzí', () => {
    assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
    assert.equal(compareVersions('2.0.1', '2.0.0'), 1);
    assert.equal(compareVersions('1.9.9', '2.0.0'), -1);
    assert.equal(compareVersions('2.10.0', '2.9.0'), 1);
    assert.equal(compareVersions('2.0.0-rc.1', '2.0.0'), -1);
    assert.equal(parseVersion('2.0'), null);
    assert.equal(parseVersion('2.0.0<script>'), null);
    assert.equal(parseVersion(2), null);
});
