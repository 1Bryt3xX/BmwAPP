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

    // Pagina iniziale aperta all'avvio del browser headless
    START_URL: process.env.START_URL || 'https://www.airconsole.com',

    // Segnalibri rapidi richiamabili direttamente dalla barra/menu dell'app MGU
    BOOKMARKS: [
        { id: 'airconsole', label: 'AirConsole TV', url: 'https://www.airconsole.com' },
        { id: 'google',     label: 'Google Search', url: 'https://www.google.com' },
        { id: 'youtube',    label: 'YouTube',       url: 'https://www.youtube.com' },
        { id: 'xbox',       label: 'Xbox Cloud',    url: 'https://www.xbox.com/play' },
        { id: 'geforce',    label: 'GeForce NOW',   url: 'https://play.geforcenow.com' },
    ],

    // Viewport fisso identico all'area canvas dell'app iDrive 7 (1600 x 520)
    VIEWPORT: {
        width: 1600,
        height: 520,
    },

    // Parametri di default dello stream MJPEG (il client MGU puo' sovrascriverli via query ?fps=&q=&w=&h=)
    STREAM_DEFAULTS: {
        fps: 15,          // FPS massimi inviati al client (es. 10-20 per Hotspot, 8-12 per Tailscale)
        quality: 58,      // Qualita' JPEG 20..90 (55-65 = ottimo compromesso nitidezza / ~25-40 KB a frame)
        width: 1200,      // Larghezza JPEG inviata (scalata in hardware GPU a 1600x520 su MGU)
        height: 390,      // Altezza JPEG inviata (mantiene rapporto 1600:520 = 3.0769)
    },

    // Percorso eseguibile Chromium/Chrome (null = rilevamento automatico su Termux, Windows, Linux, macOS)
    CHROME_BIN: process.env.CHROME_BIN || null,

    // Imposta true (o avvia con --playwright / USE_PLAYWRIGHT=1) per usare Playwright invece del CDP diretto
    USE_PLAYWRIGHT: process.env.USE_PLAYWRIGHT === '1' || process.argv.indexOf('--playwright') >= 0,
};

