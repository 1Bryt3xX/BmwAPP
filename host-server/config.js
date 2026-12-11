'use strict';
/**
 * host-server/config.js - Configurazione Server Browser Remoto per BMW iDrive 7 MGU.
 *
 * Funziona sia su:
 *   - PC Windows / Linux / macOS (per test locali con emu.js su porta 8077)
 *   - Smartphone Android con Termux (Fase 1: Hotspot locale 192.168.43.1 | Fase 2: Tailscale/WireGuard a casa)
 */

module.exports = {
    // Ascolta su tutte le interfacce di rete (localhost, Hotspot Wi-Fi Android, Tailscale tun0)
    BIND_HOST: process.env.BIND_HOST || '0.0.0.0',
    PORT: Number(process.env.PORT || 8765),

    // Pagina iniziale aperta all'avvio del browser headless (sessione TV diretta con codice/QR AirConsole)
    START_URL: process.env.START_URL || 'https://www.airconsole.com/play',

    // Segnalibri rapidi richiamabili direttamente dalla barra/menu dell'app MGU
    BOOKMARKS: [
        { id: 'airconsole', label: 'AirConsole TV', url: 'https://www.airconsole.com/play' },
        { id: 'golazo',     label: 'Golazo! Calcio', url: 'https://www.airconsole.com/play/sports-games/golazo' },
        { id: 'google',     label: 'Google Search', url: 'https://www.google.com' },
        { id: 'youtube',    label: 'YouTube',       url: 'https://www.youtube.com' },
        { id: 'xbox',       label: 'Xbox Cloud',    url: 'https://www.xbox.com/play' },
    ],

    // Viewport widescreen identico al rapporto 1600:520 dello schermo BMW iDrive 7
    VIEWPORT: {
        width: 1280,
        height: 416,
    },

    // Parametri di default dello stream MJPEG (nitido per QR Code e testi su Codespaces / Hotspot)
    STREAM_DEFAULTS: {
        fps: 18,
        quality: 72,
        width: 1280,
        height: 416,
    },

    // Percorso eseguibile Chromium/Chrome (null = rilevamento automatico su Termux, Windows, Linux, macOS)
    CHROME_BIN: process.env.CHROME_BIN || null,

    // Imposta true (o avvia con --playwright / USE_PLAYWRIGHT=1) per usare Playwright invece del CDP diretto
    USE_PLAYWRIGHT: process.env.USE_PLAYWRIGHT === '1' || process.argv.indexOf('--playwright') >= 0,
};

