'use strict';

// Configuration of the game server, read once from environment variables.
// Every variable is documented in README.md and env_example.txt. Values are never
// logged; error messages name the variable only.

const path = require('node:path');
const { parseVersion } = require('./version');

const DEFAULT_CORS_ORIGINS = ['https://mysteria.vercel.app'];
const DEFAULT_TERMS_VERSION = '1.0';

class ConfigError extends Error {}

function isLocalHost(hostname) {
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function readUrl(env, name, { required }) {
    const raw = (env[name] || '').trim();
    if (!raw) {
        if (required) throw new ConfigError(`${name} is required`);
        return null;
    }
    let url;
    try {
        url = new URL(raw);
    } catch {
        throw new ConfigError(`${name} is not a valid URL`);
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
        throw new ConfigError(`${name} must use https (http is allowed only for localhost)`);
    }
    return url;
}

function readOrigins(env) {
    const raw = (env.CORS_ORIGIN || '').trim();
    if (!raw) return DEFAULT_CORS_ORIGINS;
    const list = raw.split(',').map(origin => origin.trim()).filter(Boolean);
    if (list.length === 0) throw new ConfigError('CORS_ORIGIN has no origins');
    for (const origin of list) {
        let url;
        try {
            url = new URL(origin);
        } catch {
            throw new ConfigError('CORS_ORIGIN must be a comma-separated list of origins such as https://example.com');
        }
        if (url.origin !== origin || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
            throw new ConfigError('CORS_ORIGIN entries must be bare origins (scheme://host[:port], no path, no trailing slash)');
        }
        // exact host names only: no wildcards (they are compared literally and would match nothing)
        if (!/^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)$/i.test(url.hostname)) {
            throw new ConfigError('CORS_ORIGIN entries must name exact hosts (wildcards such as *.vercel.app are not supported)');
        }
    }
    return list;
}

function readInteger(env, name, fallback, { min, max }) {
    const raw = (env[name] || '').trim();
    if (!raw) return fallback;
    if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a whole number`);
    const value = Number(raw);
    if (value < min || value > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
    return value;
}

// Builds the configuration; throws ConfigError when the server must not start.
function loadConfig(env = process.env, { serverDir = path.join(__dirname, '..') } = {}) {
    const supabaseUrl = readUrl(env, 'SUPABASE_URL', { required: true });
    const serviceKey = (env.SUPABASE_SERVICE_KEY || '').trim();
    if (!serviceKey) throw new ConfigError('SUPABASE_SERVICE_KEY is required');

    // Access tokens: the legacy shared secret (HS256) and/or the project's signing keys
    // (JWKS, ES256/RS256). At least one must be configured; there is no fallback.
    const jwtSecret = env.SUPABASE_JWT_SECRET || '';
    if (jwtSecret && (jwtSecret.length < 32 || jwtSecret !== jwtSecret.trim() || /\s/.test(jwtSecret)
        || new Set(jwtSecret).size < 8)) {
        throw new ConfigError('SUPABASE_JWT_SECRET is not usable (Supabase secrets have at least 32 characters, '
            + 'no spaces, and are random)');
    }
    const jwksUrl = readUrl(env, 'SUPABASE_JWKS_URL', { required: false });
    if (!jwtSecret && !jwksUrl) {
        throw new ConfigError('set SUPABASE_JWT_SECRET (legacy JWT secret) or SUPABASE_JWKS_URL (JWT signing keys); '
            + 'the server refuses to start without a way to verify access tokens');
    }
    const issuer = (env.SUPABASE_JWT_ISSUER || '').trim()
        || `${supabaseUrl.origin}${supabaseUrl.pathname.replace(/\/$/, '')}/auth/v1`;

    const minClientVersionRaw = (env.MIN_CLIENT_VERSION || '').trim();
    if (minClientVersionRaw && !parseVersion(minClientVersionRaw)) {
        throw new ConfigError('MIN_CLIENT_VERSION must look like 2.0.0');
    }

    const termsVersion = (env.LEGAL_TERMS_VERSION || '').trim() || DEFAULT_TERMS_VERSION;
    if (!/^[0-9A-Za-z._-]{1,20}$/.test(termsVersion)) {
        throw new ConfigError('LEGAL_TERMS_VERSION must be a short version string such as 1.0');
    }

    const matchQueueDir = (env.MATCH_QUEUE_DIR || '').trim() || path.join(serverDir, '.data');

    // Number of proxies in front of the server that append the client address to
    // X-Forwarded-For (README "Nasazení"). In production it must be set explicitly.
    const production = env.NODE_ENV === 'production';
    const trustProxyRaw = (env.TRUST_PROXY || '').trim();
    if (production && !trustProxyRaw) {
        throw new ConfigError('TRUST_PROXY must be set in production (1 on Render; 0 only when clients connect directly)');
    }

    return Object.freeze({
        production,
        port: readInteger(env, 'PORT', 3001, { min: 0, max: 65535 }),
        supabaseUrl: supabaseUrl.toString().replace(/\/$/, ''),
        serviceKey,
        jwtSecret: jwtSecret || null,
        jwksUrl: jwksUrl ? jwksUrl.toString() : null,
        jwtIssuer: issuer,
        corsOrigins: Object.freeze(readOrigins(env)),
        minClientVersion: minClientVersionRaw || null,
        termsVersion,
        trustProxy: readInteger(env, 'TRUST_PROXY', 0, { min: 0, max: 5 }),
        maxQueuedResults: readInteger(env, 'MATCH_QUEUE_MAX', 5000, { min: 100, max: 100000 }),
        matchQueueDir
    });
}

module.exports = { loadConfig, ConfigError, DEFAULT_TERMS_VERSION };
