'use strict';
/**
 * config.js - Configurazione Server Browser Remoto (Client BMW MGU - Node 8).
 *
 * MODIFICA QUI L'INDIRIZZO IP E LA PORTA DEL TUO TELEFONO ANDROID / SERVER:
 *   - Fase 1 (Hotspot Wi-Fi Android con Termux in auto): '192.168.43.1'
 *   - Fase 2 (Secondo telefono Android fisso a casa su Tailscale/WireGuard): es. '100.85.12.34'
 *   - Test su PC Windows (con emu.js su porta 8077): '127.0.0.1'
 *
 * Nota: puoi anche passare al volo tra config.js, Hotspot Android, Tailscale e PC Locale (127.0.0.1)
 * direttamente dal menu Impostazioni (Settings) dell'app sullo schermo iDrive!
 */

var REMOTE_BROWSER_CONFIG = {
    // ---> URL CLOUD (GitHub Codespaces o Oracle VPS gratis, es. 'https://nome-8765.app.github.dev') <---
    // Se impostato, l'auto si collega direttamente al browser nel cloud tramite il Wi-Fi di MGU Store!
    CLOUD_URL: 'https://psychic-space-fortnight-7qrwg9r997w2p7w7-8765.app.github.dev/',

    // ---> INDIRIZZO IP PRINCIPALE E PORTA DEL SERVER LOCALE <---
    SERVER_HOST: '192.168.43.1',
    SERVER_PORT: 8765,

    // ---> INDIRIZZO IP TAILSCALE / WIREGUARD DEL TELEFONO DI CASA (Fase 2) <---
    TAILSCALE_HOST: '100.64.0.1',

    // Altri preset selezionabili dal menu Impostazioni iDrive senza ricompilare
    PRESET_HOSTS: {
        hotspot: '192.168.43.1',
        hotspot_alt: '192.168.43.100',
        pc: '127.0.0.1'
    },

    // Riconnessione automatica se cade il segnale Wi-Fi / 4G / Tailscale
    RECONNECT_MIN_MS: 1200,
    RECONNECT_MAX_MS: 5000,
    STREAM_STALL_MS: 6500,

    // Siti rapidi apribili con un tocco dalla scheda "Siti Rapidi"
    BOOKMARKS: [
        { id: 'airconsole', title: 'AirConsole TV (QR)', desc: 'Sessione TV diretta con codice/QR per collegare i telefoni', url: 'https://www.airconsole.com/play', accent: '#2fd27a' },
        { id: 'golazo',     title: 'Golazo! Calcio',     desc: 'Avvia direttamente Golazo! Football su AirConsole',         url: 'https://www.airconsole.com/play/sports-games/golazo', accent: '#f5a623' },
        { id: 'google',     title: 'Google Web',         desc: 'Ricerca web completa e navigazione libera',                 url: 'https://www.google.com',     accent: '#2a8cff' },
        { id: 'youtube',    title: 'YouTube',            desc: 'Video e musica dal browser remoto',                        url: 'https://www.youtube.com',    accent: '#e1001a' },
        { id: 'xbox',       title: 'Xbox Cloud',         desc: 'Portale web Xbox Cloud Gaming (xCloud)',                   url: 'https://www.xbox.com/play',  accent: '#107c10' }
    ]
};

module.exports = REMOTE_BROWSER_CONFIG;

