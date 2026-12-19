'use strict';

// Mysteria game server entry point. Configuration: README.md / env_example.txt.
// The server is assembled in meta/app.js (authentication, limits, database access,
// result recording) around GameManager.js (the game itself).

require('dotenv').config();

// Last net: the engine and the meta layer handle their own promises; anything that
// still escapes is logged instead of going unnoticed.
process.on('unhandledRejection', reason => console.error('[server] unhandled rejection', reason));

const { createClient } = require('@supabase/supabase-js');
const { loadConfig, ConfigError } = require('./meta/config');
const { createGameServer } = require('./meta/app');

async function main() {
    let config;
    try {
        config = loadConfig(process.env);
    } catch (error) {
        if (error instanceof ConfigError) {
            console.error(`[meta] configuration error: ${error.message}`);
            process.exit(1);
        }
        throw error;
    }

    // Service-role client: bypasses RLS; used only by the server's own modules.
    const supabase = createClient(config.supabaseUrl, config.serviceKey, {
        auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
    });

    const server = createGameServer({ config, supabase });
    const address = await server.start(config.port);
    console.log(`[meta] game server listening on port ${address.port}`);

    let stopping = false;
    const shutdown = signal => {
        if (stopping) return;
        stopping = true;
        console.log(`[meta] ${signal} received: finishing queued results and closing`);
        server.stop({ drainMs: 10000 })
            .catch(error => console.error(`[meta] shutdown error: ${error.message}`))
            .finally(() => process.exit(0));
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch(error => {
    console.error(`[meta] the server could not start: ${error.message}`);
    process.exit(1);
});
