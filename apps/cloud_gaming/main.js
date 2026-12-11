'use strict';
/**
 * apps/cloud_gaming/main.js - Client MGU Browser Remoto (Strict Node 8 Compatible).
 *
 * - Streaming MJPEG leggero da host-server (Termux Android locale 192.168.43.1, Tailscale casa, o PC 127.0.0.1)
 * - Decodifica JPEG baseline pura JS a buffer RGBA preallocato (zero crescita RAM su Node 8)
 * - Viewport 1600x520 con touch proporzionale (down / move / up)
 * - Mappatura completa rotore iDrive (Focus web, Scroll, Frecce direzionali, OK/Invio, Back)
 * - Riconnessione automatica e blocco sicurezza Parked-Only
 */

var fs = require('fs');
var path = require('path');
var mgu = require('./kit/mgu');
var canvasMod = require('./kit/canvas');
var withAlpha = canvasMod.withAlpha;
var recordMod = require('./kit/record');
var setImage = recordMod.setImage;
var G = require('./kit/gauges');
var Parked = require('./kit/parked');

var CFG = require('./config');
var JpegStreamDecoder = require('./jpeg_decoder').JpegStreamDecoder;
var MjpegClient = require('./mjpeg_client').MjpegClient;

var W = 1600;
var H = 520;
var IMG_ID = 1;
var VID_ID = 2;
var TABS = ['Browser', 'Siti Rapidi', 'Stato & Rete'];
var ROTOR_MODES = [
    { id: 'focus',  label: 'Rotore: Focus',  desc: 'Ruota = Evidenzia link/bottoni  |  Frecce = Direzioni  |  OK = Invio' },
    { id: 'scroll', label: 'Rotore: Scroll', desc: 'Ruota = Scorri pagina su/giu  |  Frecce = Direzioni  |  OK = Invio' },
    { id: 'game',   label: 'Rotore: Gioco',  desc: 'Ruota = Frecce SX/DX  |  Inclinazione = Su/Giu/SX/DX  |  OK = Invio' },
    { id: 'menu',   label: 'Rotore: Barra',  desc: 'Il rotore controlla le schede in alto e i tasti della barra BMW' }
];

// FrontCCU enum helpers (numbers or string names)
var DEFL_MAP = {
    MITTELSTELLUNG: 0,
    NORD_KURZ_GEDRUECKT: 1, NORD_LANG_GEDRUECKT: 2,
    OST_KURZ_GEDRUECKT: 4,  OST_LANG_GEDRUECKT: 5,
    SUED_KURZ_GEDRUECKT: 7, SUED_LANG_GEDRUECKT: 8,
    WEST_KURZ_GEDRUECKT: 10, WEST_LANG_GEDRUECKT: 11,
    SIGNAL_UNGUELTIG: 15
};
var PUSH_MAP = {
    KEINE_BETAETIGUNG: 0,
    DREHGEBER_KURZ_GEDRUECKT: 1,
    DREHGEBER_LANG_GEDRUECKT: 2,
    SIGNAL_UNGUELTIG: 15
};

function enumNum(val, table) {
    if (typeof val === 'number') return val;
    if (val != null && table[val] !== undefined) return table[val];
    return 15;
}

function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

mgu.run({
    start: function (ctx) {
        var ui = ctx.ui;
        var settings = ctx.settings;
        var log = ctx.log;

        var parked = Parked.watch(ctx, log);
        function isDriving() {
            return settings.get('parkedOnly') !== false && parked.moving();
        }

        function readUplinkGateway() {
            var paths = [path.join(ctx.dataDir || '', 'uplink.json'), '/run/mgu-uplink/lease.json'];
            for (var i = 0; i < paths.length; i++) {
                try {
                    if (paths[i] && fs.existsSync(paths[i])) {
                        var j = JSON.parse(fs.readFileSync(paths[i], 'utf8'));
                        if (j && j.router) return j.router;
                    }
                } catch (e) {}
            }
            return null;
        }

        function resolveBaseUrl() {
            var target = settings.get('serverTarget') || 'auto';
            if (target === 'pc') return 'http://127.0.0.1:' + CFG.SERVER_PORT;
            if (target === 'cloud') return CFG.CLOUD_URL || ('http://' + CFG.SERVER_HOST + ':' + CFG.SERVER_PORT);
            if (target === 'hotspot') return 'http://' + (readUplinkGateway() || CFG.PRESET_HOSTS.hotspot || '192.168.43.1') + ':' + CFG.SERVER_PORT;
            if (target === 'tailscale') return 'http://' + (CFG.TAILSCALE_HOST || CFG.SERVER_HOST) + ':' + CFG.SERVER_PORT;
            if (target === 'config') return 'http://' + CFG.SERVER_HOST + ':' + CFG.SERVER_PORT;
            // 'auto': su PC / emu.js usa 127.0.0.1; su BMW usa CLOUD_URL se configurato, altrimenti gateway MGU Store
            if (process.platform === 'win32' || process.platform === 'darwin' || process.env.MGU_EMU === '1' ||
                (process.env.MGU_RENDERD_SOCKET && process.env.MGU_RENDERD_SOCKET.indexOf('/run/') !== 0)) {
                return 'http://127.0.0.1:' + CFG.SERVER_PORT;
            }
            if (CFG.CLOUD_URL && String(CFG.CLOUD_URL).trim()) return String(CFG.CLOUD_URL).trim();
            return 'http://' + (readUplinkGateway() || CFG.SERVER_HOST) + ':' + CFG.SERVER_PORT;
        }

        function parseRes(str) {
            var parts = String(str || '1200x390').split('x');
            var rw = parseInt(parts[0], 10) || 1200;
            var rh = parseInt(parts[1], 10) || 390;
            return { w: rw, h: rh };
        }

        var res0 = parseRes(settings.get('streamRes'));
        var decoder = new JpegStreamDecoder();
        var client = new MjpegClient({
            baseUrl: resolveBaseUrl(),
            fps: parseInt(settings.get('streamFps'), 10) || 15,
            quality: parseInt(settings.get('streamQuality'), 10) || 58,
            width: res0.w,
            height: res0.h
        }, log);

        var activeTab = 0;
        var rotorModeIdx = 0;
        var hasFrame = false;
        var videoLayerReady = false;
        var currentShmIno = null;
        var frameW = 0;
        var frameH = 0;
        var decodeMs = 0;
        var lastTouchHandled = 0;
        var lastTouchIndicator = null;

        function getGpu() {
            return (ctx.display && ctx.display.gpu && ctx.display.gpu.native) ? ctx.display.gpu : null;
        }

        function syncVideoLayer() {
            var g = getGpu();
            var want = activeTab === 0 && !isDriving() && client.zeroCopyActive;
            var curIno = null;
            var shm = client.shmPath || '/dev/shm/mgu-video-dashcam';
            if (want) {
                try {
                    var st = fs.statSync(shm);
                    if (st.isFile() && st.size >= 64) curIno = st.ino + ':' + shm;
                } catch (e) { curIno = null; }
            }
            if (g) {
                if (!curIno || curIno !== currentShmIno) g.dropVideo(VID_ID);
                if (curIno) g.video(VID_ID, shm);
            }
            currentShmIno = curIno;
            videoLayerReady = !!(curIno && g);
        }

        var syncTimer = setInterval(function () {
            try { syncVideoLayer(); } catch (e) {}
        }, 250);
        if (syncTimer.unref) syncTimer.unref();

        function syncSettings() {
            var r = parseRes(settings.get('streamRes'));
            client.configure({
                baseUrl: resolveBaseUrl(),
                fps: parseInt(settings.get('streamFps'), 10) || 15,
                quality: parseInt(settings.get('streamQuality'), 10) || 58,
                width: r.w,
                height: r.h
            });
        }
        if (settings.onChange) {
            settings.onChange(function () {
                syncSettings();
            });
        }

        client.start();

        process.on('exit', function () {
            clearInterval(syncTimer);
            client.destroy();
        });

        /* ---------- Bar & Tab Navigation ---------- */
        function updateRotorLabel() {
            ui.text('BTN_ROTOR', ROTOR_MODES[rotorModeIdx].label);
        }
        updateRotorLabel();

        ui.onClick('BTN_BACK', function () {
            client.sendInput({ type: 'back' });
        });
        ui.onClick('BTN_ROTOR', function () {
            rotorModeIdx = (rotorModeIdx + 1) % ROTOR_MODES.length;
            updateRotorLabel();
            return render();
        });
        ui.onClick('BTN_RELOAD', function () {
            if (client.state !== 'STREAMING') client.reconnectNow();
            else client.sendInput({ type: 'nav', action: 'reload' });
            return render();
        });
        ui.onClick('BTN_HOME', function () {
            activeTab = 0;
            client.sendInput({ type: 'nav', action: 'home' });
            return render();
        });

        ctx.onTab(function (idx) {
            if (idx !== activeTab) {
                activeTab = idx;
                return render();
            }
        });

        /* ---------- Proportional Touch (1600 x 520 remote viewport) ---------- */
        // In Full-screen GPU layout, Display maps logical {x:12, y:38, w:1576, h:482} edge-to-edge;
        // in Standard layout, y:0..38 is G.frame's tab bar and {x:0, y:38, w:1600, h:482} is the content area.
        var viewBox = { x: 12, y: 38, w: 1576, h: 482 };

        function mapTouchAndSend(phase, x, y) {
            if (activeTab !== 0 || isDriving()) return;
            if (y < viewBox.y) return;
            var nx = clamp((x - viewBox.x) / viewBox.w, 0, 1);
            var ny = clamp((y - viewBox.y) / viewBox.h, 0, 1);
            client.sendInput({ type: 'touch', phase: phase, nx: nx, ny: ny });
            if (phase === 1 || phase === 2) {
                lastTouchIndicator = { x: x, y: y, at: Date.now() };
            }
        }

        if (typeof ctx.onTouch === 'function') {
            ctx.onTouch(function (phase, x, y) {
                lastTouchHandled = Date.now();
                mapTouchAndSend(phase, x, y);
            });
        }

        ctx.onTap(function (x, y) {
            // Fallback only if onTouch did not already fire for this gesture
            if (Date.now() - lastTouchHandled < 400) return;
            mapTouchAndSend(1, x, y);
            setTimeout(function () { mapTouchAndSend(3, x, y); }, 45);
        });

        /* ---------- iDrive Rotary Encoder & Push Buttons ---------- */
        var ccuLast = null;
        var ccuRendererAt = 0;

        function handleRotorEvent(v) {
            if (!v || activeTab !== 0 || isDriving()) return false;
            var mode = ROTOR_MODES[rotorModeIdx].id;
            if (mode === 'menu') return false; // Let Display._ccu navigate tabs & bar buttons

            var k = typeof v.frontRotaryEncoderOperation === 'number' ? v.frontRotaryEncoderOperation : null;
            var pb = enumNum(v.frontRotaryEncoderPushButton, PUSH_MAP);
            var df = enumNum(v.frontRotaryEncoderDeflection, DEFL_MAP);
            if (pb === 15 && df === 15) return false;

            var prev = ccuLast;
            ccuLast = { k: k, pb: pb, df: df };

            var delta = 0;
            if (k !== null && prev && prev.k !== null && k !== 65535 && prev.k !== 65535) {
                delta = ((k - prev.k + 32768) & 0xFFFF) - 32768;
                if (Math.abs(delta) > 64) delta = 0;
            }

            if (delta !== 0) {
                if (mode === 'focus') {
                    client.sendInput({ type: 'focus', delta: delta });
                } else if (mode === 'scroll') {
                    client.sendInput({ type: 'scroll', dx: 0, dy: delta * 110 });
                } else if (mode === 'game') {
                    client.sendInput({ type: 'key', key: delta > 0 ? 'ArrowRight' : 'ArrowLeft' });
                }
            }

            var prevDf = prev ? prev.df : 0;
            if (df !== prevDf) {
                if (df === 1 || df === 2) client.sendInput({ type: 'key', key: 'ArrowUp' });
                else if (df === 7 || df === 8) client.sendInput({ type: 'key', key: 'ArrowDown' });
                else if (df === 4 || df === 5) client.sendInput({ type: 'key', key: 'ArrowRight' });
                else if (df === 11) client.sendInput({ type: 'back' }); // Long left tilt = Browser Back
                else if (df === 10) client.sendInput({ type: 'key', key: 'ArrowLeft' });
            }

            var isDown = (pb === 1 || pb === 2);
            var wasDown = prev ? (prev.pb === 1 || prev.pb === 2) : false;
            if (isDown && !wasDown) {
                if (pb === 2) client.sendInput({ type: 'back' }); // Long press = Browser Back / Escape
                else client.sendInput({ type: 'key', key: 'Enter' });
            }

            return true; // Consumed by remote browser
        }

        if (ctx.controller && ctx.controller.onInput) {
            ctx.controller.onInput(function (v) {
                ccuRendererAt = Date.now();
                return handleRotorEvent(v);
            });
        }

        if (ctx.signals && typeof ctx.signals.watch === 'function') {
            ctx.signals.watch('de.bmw.infotainment.controlelements.FrontCCU', '1', {
                statusRotaryEncoderState: function (v) {
                    if (Date.now() - ccuRendererAt > 900) handleRotorEvent(v);
                }
            }, log).catch(function () {});
        }

        /* ---------- Drawing Tabs ---------- */
        function drawConnectingScreen(cv, t, yTop, hBox) {
            cv.roundRect(24, yTop + 10, W - 48, hBox - 20, 14, withAlpha('#b4bccc', 0.06));
            cv.strokeRoundRect(24, yTop + 10, W - 48, hBox - 20, 14, 2, withAlpha(t.accent, 0.35));

            var title = client.state === 'CONNECTING'
                ? 'CONNESSIONE AL BROWSER REMOTO IN CORSO...'
                : 'SERVER BROWSER REMOTO NON RAGGIUNGIBILE';
            var col = client.state === 'CONNECTING' ? '#2a8cff' : t.warn;

            cv.text(title, W / 2, yTop + 105, 30, col, { align: 'center', font: 'bold' });
            cv.text('Target attivo: ' + client.baseUrl + '/stream.mjpg', W / 2, yTop + 152, 22, '#ffffff', { align: 'center', font: 'bold' });

            if (client.lastError) {
                cv.text('Dettaglio: ' + client.lastError + '  (Tentativi riconnessione: ' + client.reconnects + ')', W / 2, yTop + 194, 19, t.dim, { align: 'center' });
            } else {
                cv.text('Riconnessione automatica attiva tramite MGU Store Wi-Fi (mgu-videodec)', W / 2, yTop + 194, 19, t.dim, { align: 'center' });
            }

            // Quick instructions box
            var bx = 160, by = yTop + 232, bw = 1280, bh = 210;
            cv.roundRect(bx, by, bw, bh, 12, withAlpha('#000000', 0.35));
            cv.text('1. GitHub Codespaces (Gratis, 0 PC/Termux): avvia il Codespace dal telefono e metti URL in config.js (CLOUD_URL)', bx + 28, by + 48, 19, t.text);
            cv.text('2. Su BMW: attiva l\'hotspot normale del telefono in MGU Store -> Impostazioni -> Wi-Fi', bx + 28, by + 94, 19, t.text);
            cv.text('3. Strumento mgu-videodec: ' + (client.ctlConnected ? (client.hevcReady ? 'ATTIVO GPU + HTTPS' : 'ATTIVO (scarico modulo streaming...)') : 'in attesa avvio servizio'), bx + 28, by + 140, 19, '#2fd27a');
            cv.text('Test locale PC: node host-server/server.js  |  Cambia Target dal tasto Settings!', bx + 28, by + 184, 18, t.accent2, { font: 'bold' });
        }

        function drawBrowserTab(cv, t) {
            viewBox = cv.chrome ? { x: 12, y: 38, w: 1576, h: 482 } : { x: 0, y: 38, w: W, h: H - 38 };

            if (videoLayerReady || (hasFrame && (client.state === 'STREAMING' || client.framesReceived > 0))) {
                if (videoLayerReady) {
                    var g = getGpu();
                    if (g) g.video(VID_ID, client.shmPath || '/dev/shm/mgu-video-dashcam');
                    cv.fillRect(viewBox.x, viewBox.y, viewBox.w, viewBox.h, '#000000');
                    cv.video(VID_ID, viewBox.x, viewBox.y, viewBox.w, viewBox.h, 0);
                } else {
                    cv.image(IMG_ID, viewBox.x, viewBox.y, viewBox.w, viewBox.h);
                }

                // Subtle touch ripple feedback (fades in 280 ms)
                if (lastTouchIndicator) {
                    var age = Date.now() - lastTouchIndicator.at;
                    if (age < 280) {
                        var alpha = (1 - age / 280) * 0.55;
                        cv.circle(lastTouchIndicator.x, lastTouchIndicator.y, 14 + age * 0.06, withAlpha('#2a8cff', alpha));
                    } else {
                        lastTouchIndicator = null;
                    }
                }

                // Small translucent banner only while reconnecting over a frozen last frame
                if (client.state !== 'STREAMING') {
                    cv.roundRect(W / 2 - 250, viewBox.y + 14, 500, 42, 10, withAlpha('#000000', 0.78));
                    cv.strokeRoundRect(W / 2 - 250, viewBox.y + 14, 500, 42, 10, 2, t.warn);
                    cv.text('Segnale perso: riconnessione a ' + client.host + '...', W / 2, viewBox.y + 42, 19, t.warn, { align: 'center', font: 'bold' });
                }
            } else {
                drawConnectingScreen(cv, t, viewBox.y, viewBox.h);
            }
        }

        function drawBookmarksTab(cv, t) {
            G.panel(cv, t, 24, 44, 1020, 468, 'Siti Rapidi & Cloud Gaming');

            var i;
            for (i = 0; i < CFG.BOOKMARKS.length; i++) {
                (function (bm, idx) {
                    var y = 102 + idx * 76;
                    cv.roundRect(48, y, 972, 64, 10, withAlpha(bm.accent, 0.14));
                    cv.strokeRoundRect(48, y, 972, 64, 10, 2, withAlpha(bm.accent, 0.6));
                    cv.circle(82, y + 32, 14, bm.accent);
                    cv.text(bm.title, 114, y + 29, 23, '#ffffff', { font: 'bold' });
                    cv.text(bm.desc + '  (' + bm.url + ')', 114, y + 52, 16, t.dim);

                    G.button(cv, t, 836, y + 11, 164, 42, 'APRI SITO', function () {
                        client.sendInput({ type: 'nav', action: 'goto', url: bm.url });
                        activeTab = 0;
                        return render();
                    }, { key: 'bm_' + bm.id, primary: true, color: bm.accent });

                    if (!cv.own) {
                        // Also allow direct tap when G.button is hidden
                        cv.target(48, y, 972, 64, function () {
                            client.sendInput({ type: 'nav', action: 'goto', url: bm.url });
                            activeTab = 0;
                            return render();
                        }, 'row_' + bm.id);
                    }
                })(CFG.BOOKMARKS[i], i);
            }

            G.panel(cv, t, 1064, 44, 512, 468, ' Controlli Rotore iDrive');
            var m = ROTOR_MODES[rotorModeIdx];
            G.pill(cv, t, 1088, 106, 464, 42, m.label.toUpperCase(), { color: t.accent, size: 18, spacing: 1 });
            cv.text(m.desc, 1088, 180, 17, t.text);

            var tips = [
                ['INCLINA SU/GIU/SX/DX', 'Frecce direzionali browser'],
                ['PREMI ROTORE (OK)', 'Invio / Click elemento'],
                ['INCLINA SX LUNGO', 'Indietro (Back / Escape)'],
                ['TOUCH SCHERMO', '1600x520 proporzionale + drag'],
                ['HOST ATTIVO', client.host + ':' + client.port]
            ];
            var ti;
            for (ti = 0; ti < tips.length; ti++) {
                var ry = 232 + ti * 48;
                cv.text(tips[ti][0], 1088, ry, 16, t.dim, { font: 'bold' });
                cv.text(tips[ti][1], 1552, ry, 17, '#ffffff', { align: 'right' });
                if (ti < tips.length - 1) cv.fillRect(1088, ry + 13, 464, 1, withAlpha(t.tick, 0.25));
            }
        }

        function drawStatusTab(cv, t) {
            G.panel(cv, t, 24, 44, 760, 468, 'Connessione Server Remoto');

            var stCol = client.state === 'STREAMING' ? '#2fd27a' : (client.state === 'CONNECTING' ? '#2a8cff' : t.warn);
            G.pill(cv, t, 48, 102, 712, 42, 'STATO: ' + client.state + '  (' + client.host + ':' + client.port + ')', {
                color: stCol, size: 18, spacing: 1
            });

            var rows = [
                ['SERVER_HOST (config.js)', CFG.SERVER_HOST + ':' + CFG.SERVER_PORT],
                ['TAILSCALE_HOST (config.js)', CFG.TAILSCALE_HOST + ':' + CFG.SERVER_PORT],
                ['HOST IN USO ORA', client.host + ':' + client.port],
                ['TITOLO PAGINA', (client.remoteTitle || '--').slice(0, 42)],
                ['URL REMOTO', (client.remoteUrl || '--').slice(0, 46)],
                ['RICONNESSIONI', String(client.reconnects) + (client.lastError ? ' (' + client.lastError.slice(0, 26) + ')' : '')]
            ];
            var i;
            for (i = 0; i < rows.length; i++) {
                var y = 182 + i * 50;
                cv.text(rows[i][0], 48, y, 17, t.dim, { font: 'bold' });
                cv.text(rows[i][1], 760, y, 18, '#ffffff', { align: 'right' });
                if (i < rows.length - 1) cv.fillRect(48, y + 14, 712, 1, withAlpha(t.tick, 0.25));
            }

            G.panel(cv, t, 804, 44, 772, 468, 'Telemetria Streaming & RAM MGU');
            var memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

            G.ring(cv, t, 980, 245, 108, {
                value: client.rxFps,
                min: 0,
                max: 30,
                unit: 'FPS',
                label: 'Stream Live',
                color: '#2fd27a'
            });

            var perf = [
                ['RISOLUZIONE JPEG', (frameW || client.width) + ' x ' + (frameH || client.height) + ' -> 1600x520'],
                ['BANDA DI RETE', client.kbps + ' kbps (' + Math.round(client.kbps / 8) + ' KB/s)'],
                ['TEMPO DECODIFICA JS', decodeMs.toFixed(1) + ' ms / frame'],
                ['PING HTTP /HEALTH', client.pingMs !== null ? (client.pingMs + ' ms') : '--'],
                ['MEMORIA RSS NODE', memMb + ' MB (Buffer fisso)']
            ];
            for (i = 0; i < perf.length; i++) {
                var py = 148 + i * 62;
                cv.text(perf[i][0], 1130, py, 16, t.dim, { font: 'bold' });
                cv.text(perf[i][1], 1552, py + 24, 20, t.accent2, { align: 'right', font: 'bold' });
            }
        }

        function drawParkedOverlay(cv, t) {
            cv.fillRect(0, 0, W, H, withAlpha('#000000', 0.9));
            cv.roundRect(380, 110, 840, 300, 18, '#1a0a0a');
            cv.strokeRoundRect(380, 110, 840, 300, 18, 3, t.crit);
            cv.circle(W / 2, 185, 30, t.crit);
            cv.text('!', W / 2, 197, 36, '#ffffff', { align: 'center', font: 'bold' });
            cv.text('PARKED ONLY - BROWSER IN PAUSA', W / 2, 260, 28, t.crit, { align: 'center', font: 'bold' });
            cv.text('Lo streaming video si mette in pausa mentre il veicolo e\' in marcia.', W / 2, 308, 21, t.text, { align: 'center' });
            cv.text('Fermati per riprendere automaticamente la sessione.', W / 2, 346, 18, t.dim, { align: 'center' });
        }

        /* ---------- Render Loop ---------- */
        function render() {
            var moving = isDriving();
            client.setPaused(moving);

            if (!moving && !client.zeroCopyActive) {
                var jpeg = client.consumeJpeg();
                if (jpeg) {
                    var t0 = Date.now();
                    try {
                        var img = decoder.decode(jpeg);
                        decodeMs = Date.now() - t0;
                        frameW = img.width;
                        frameH = img.height;
                        setImage(IMG_ID, img.width, img.height, img.data);
                        hasFrame = true;
                    } catch (e) {
                        log.warn('JPEG decode skipped: ' + e.message);
                    }
                }
            }

            var t = ctx.theme();
            var cv = ctx.canvas(W, H).clear('#080c14');

            // Tell Display whether this frame sits under full-screen GPU chrome before drawing Browser tab
            if (activeTab === 0) drawBrowserTab(cv, t);
            else if (activeTab === 1) drawBookmarksTab(cv, t);
            else drawStatusTab(cv, t);

            var hostBadge = client.state === 'STREAMING'
                ? { text: client.rxFps + ' FPS', color: '#2fd27a' }
                : { text: 'OFFLINE', color: t.warn };
            var modeBadge = { text: ROTOR_MODES[rotorModeIdx].id.toUpperCase(), color: '#2a8cff' };

            G.frame(cv, t, TABS, activeTab, [hostBadge, modeBadge]);

            if (moving) drawParkedOverlay(cv, t);

            return ui.image('MAIN_GFX', cv);
        }

        // Grab controller while on Browser tab (unless user chose Rotor: Barra)
        setInterval(function () {
            if (ctx.controller && ctx.controller.grab) {
                var wantGrab = activeTab === 0 && ROTOR_MODES[rotorModeIdx].id !== 'menu' && !isDriving();
                ctx.controller.grab(wantGrab);
            }
        }, 400);

        ctx.loop('MAIN', 15, render);
        return render().then(function () {
            log.info('Cloud Browser MGU client started -> ' + client.host + ':' + client.port);
        });
    }
});
