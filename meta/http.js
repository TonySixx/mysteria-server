'use strict';

// HTTP side of the game server. The game itself runs over Socket.IO; the only REST
// endpoint left is the keep-alive ping. Removed (SECURITY-AUDIT M2, L4;
// BACKEND-DESIGN §11): GET/POST /api/decks, GET /api/heroes, PATCH /api/profiles/hero
// (unauthenticated, replaced by database RPCs and direct reads), static file
// serving, raw database error messages in responses.

const express = require('express');
const cors = require('cors');

function securityHeaders(production) {
    return (req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
        if (production) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
        next();
    };
}

// extend(app): more routes before the 404 handler (tests)
function createHttpApp({ corsOrigins, production = false, log = console, extend = null }) {
    const allowed = new Set(corsOrigins);
    const app = express();
    app.disable('x-powered-by');
    app.use(securityHeaders(production));
    // Allow-list only; a request from another origin gets no CORS headers (the
    // browser blocks it). Requests without Origin are not browser cross-origin calls.
    app.use(cors({
        origin: (origin, callback) => callback(null, Boolean(origin) && allowed.has(origin)),
        methods: ['GET'],
        credentials: false,
        maxAge: 600
    }));

    // Keep-alive for the hosting's idle timeout; no environment details.
    app.get('/api/ping', (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    if (extend) extend(app);

    app.use((req, res) => {
        res.status(404).json({ status: 'error', message: 'Not found' });
    });

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        log.error(`[meta] HTTP error: ${err && err.message}`);
        res.status(500).json({ status: 'error', message: 'Internal server error' });
    });

    return app;
}

module.exports = { createHttpApp };
