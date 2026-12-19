'use strict';

// One account = one live socket (SECURITY-AUDIT §4.8). A new authenticated
// connection of the same user takes over: the old socket is told why and
// disconnected immediately, so its game enters the normal reconnect window and the
// new socket's `attemptReconnect` finds it (no wait for the old socket's ping timeout).

class SessionRegistry {
    constructor() {
        this.byUser = new Map();
    }

    // Registers the socket as the user's session; returns the socket it replaces.
    claim(socket) {
        const previous = this.byUser.get(socket.userId);
        this.byUser.set(socket.userId, socket);
        return previous && previous !== socket ? previous : null;
    }

    // Forgets the socket, unless a newer socket of the same user already took over.
    release(socket) {
        if (this.byUser.get(socket.userId) === socket) this.byUser.delete(socket.userId);
    }

    get(userId) {
        return this.byUser.get(userId) || null;
    }

    size() {
        return this.byUser.size;
    }
}

module.exports = { SessionRegistry };
