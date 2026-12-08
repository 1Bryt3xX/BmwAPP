'use strict';
/**
 * 70mai A810 - Real Dash Cam Client for BMW iDrive 7 (Fullscreen "chrome": false).
 *
 * Connects to:
 *   - 70mai A810 Wi-Fi Hotspot (192.168.0.1:80 HTTP / :554 RTSP)
 *   - USB Mass Storage (/media, /mnt) if SD card or camera is plugged via USB
 * Decodes real RTSP live stream & MP4 files via ffmpeg -> setImage() RGBA GPU buffer.
 */

const mgu = require('./kit/mgu');
const { withAlpha } = require('./kit/canvas');
const { Recorder, setImage } = require('./kit/record');
const G = require('./kit/gauges');
const Parked = require('./kit/parked');
const MaiA810Client = require('./api_client');
const VideoPlayer = require('./video_player');

const W = 1600, H = 520, IMG = 1;
const VIEWS = ['LIVE / PLAYER', 'ARCHIVIO SD / USB', 'DIAGNOSTICA A810'];

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;

        /* ---------- Safety: Parked Only ---------- */
        const parked = Parked.watch(ctx, log);
        const isDriving = () => settings.get('parkedOnly') !== false && parked.moving();

        /* ---------- Subsystems ---------- */
        const api = new MaiA810Client(ctx, log);
        const player = new VideoPlayer(log);

        const syncCfg = () => {
            api.setConfig(settings.get('cameraIp') || '192.168.0.1', settings.get('rtspPath') || '/livestream/12');
            player.setResolution(settings.get('videoRes') || '960x540');
        };
        syncCfg();
        if (settings.onChange) settings.onChange(syncCfg);

        let hasVideoFrame = false;
        player.onFrame = (rgbaBuf, w, h) => {
            setImage(IMG, w, h, rgbaBuf);
            hasVideoFrame = true;
        };

        let viewIdx = 0; // 0: Live/Player, 1: File Archive, 2: Diagnostics
        let lastPos = null;
        let lastPush = 0;
        let saveMsg = null;

        // Scan A810 Wi-Fi + USB on startup
        api.scan().catch(() => {});

        /* ---------- Controls: Bar Buttons + FrontCCU ---------- */
        function playLiveOrSelected() {
            if (isDriving()) return;
            if (player.state === 'PLAYING' || player.state === 'STARTING') {
                player.stop();
                hasVideoFrame = false;
                return;
            }
            if (viewIdx === 1) {
                const clip = api.getSelectedClip();
                if (clip) {
                    viewIdx = 0;
                    player.play(clip.url, false);
                }
            } else {
                player.play(api.getLiveRtspUrl(), true);
            }
        }

        function handleCcu(v) {
            if (!v) return;
            const pos = v.frontRotaryEncoderOperation;
            if (typeof pos === 'number' && pos !== 65535) {
                if (lastPos !== null) {
                    const d = ((pos - lastPos + 32768) & 0xffff) - 32768;
                    if (Math.abs(d) <= 64 && d !== 0 && viewIdx === 1) {
                        if (d > 0) api.nextClip(); else api.prevClip();
                    }
                }
                lastPos = pos;
            }
            const defl = v.frontRotaryEncoderDeflection;
            if (defl === 4 || defl === 5 || defl === 'OST_KURZ_GEDRUECKT') {
                viewIdx = (viewIdx + 1) % VIEWS.length;
            } else if (defl === 10 || defl === 11 || defl === 'WEST_KURZ_GEDRUECKT') {
                viewIdx = (viewIdx + VIEWS.length - 1) % VIEWS.length;
            }
            const push = v.frontRotaryEncoderPushButton;
            const pushed = push === 1 || push === 2 || push === 'DREHGEBER_KURZ_GEDRUECKT';
            if (pushed && Date.now() - lastPush > 300) {
                lastPush = Date.now();
                playLiveOrSelected();
            }
        }

        let ccuT = 0;
        if (ctx.controller && ctx.controller.onInput) {
            ctx.controller.onInput((v) => { ccuT = Date.now(); handleCcu(v); });
        }
        if (ctx.signals && typeof ctx.signals.watch === 'function') {
            ctx.signals.watch('de.bmw.infotainment.controlelements.FrontCCU', '1', {
                statusRotaryEncoderState: (v) => { if (Date.now() - ccuT > 1000) handleCcu(v); },
            }, log).catch(() => {});
        }

        ui.onClick('BTN_PLAY', () => { playLiveOrSelected(); return render(); });
        ui.onClick('BTN_VIEW', () => { viewIdx = (viewIdx + 1) % VIEWS.length; return render(); });
        ui.onClick('BTN_NEXT', () => { api.nextClip(); return render(); });
        ui.onClick('BTN_REFRESH', () => {
            saveMsg = null;
            api.scan().then(() => render());
            return render();
        });

        process.on('exit', () => player.stop());

        /* ---------- Drawing Views ---------- */
        function statusBadge() {
            if (api.status === 'CONNECTED_WIFI') return { text: 'WIFI A810 OK', color: '#2fd27a' };
            if (api.status === 'CONNECTED_USB') return { text: 'USB SD OK', color: '#2a8cff' };
            if (api.status === 'AUTH_REQUIRED') return { text: 'AUTORIZZA SU CAM', color: '#f5a623' };
            if (api.status === 'PROBING') return { text: 'SCANSIONE...', color: '#2a8cff' };
            return { text: 'NON CONNESSA', color: '#e1001a' };
        }

        function drawHeader(r, rw, rh, t) {
            const sx = rw / 1920, sy = rh / 720;
            const X = (v) => v * sx, Y = (v) => v * sy;

            r.fillRect(0, 0, rw, Y(76), withAlpha('#0b1018', 0.92));
            r.fillRect(0, Y(74), rw, Y(2), withAlpha('#ffffff', 0.16));

            r.text('70mai A810', X(48), Y(48), Y(30), '#ffffff', { font: 'bold' });

            VIEWS.forEach((name, idx) => {
                const tx = X(290 + idx * 300), tw = X(280);
                const on = idx === viewIdx;
                if (on) {
                    r.roundRect(tx, Y(14), tw, Y(48), X(10), withAlpha(t.accent, 0.24));
                    r.fillRect(tx, Y(72), tw, Y(4), t.accent);
                }
                r.text(name, tx + tw / 2, Y(45), Y(19), on ? '#ffffff' : t.dim, { align: 'center', font: 'bold' });
            });

            const b = statusBadge();
            G.pill(r, t, X(1630), Y(18), X(242), Y(40), b.text, { color: b.color, size: Y(16), spacing: 1 });
        }

        function drawLiveView(r, rw, rh, t) {
            const sx = rw / 1920, sy = rh / 720;
            const X = (v) => v * sx, Y = (v) => v * sy;

            if (hasVideoFrame && player.state === 'PLAYING') {
                // Real decoded video from 70mai A810 fitted fullscreen!
                const vw = Math.round(rh * (player.w / player.h));
                const vx = Math.round((rw - vw) / 2);
                r.image(IMG, vx, 0, vw, rh);

                // Minimal translucent HUD bar on top of real video
                r.fillRect(X(36), Y(94), X(410), Y(46), withAlpha('#000000', 0.65));
                r.circle(X(62), Y(117), X(8), '#e1001a');
                r.text((player.isLive ? 'LIVE RTSP ' : 'PLAYBACK ') + player.fps + ' FPS', X(84), Y(125), Y(20), '#ffffff', { font: 'bold' });
                return;
            }

            // Standby / Real diagnostic screen (never draws fake video!)
            r.roundRect(X(48), Y(100), X(1824), Y(584), X(20), '#0c121b');
            r.strokeRoundRect(X(48), Y(100), X(1824), Y(584), X(20), 2, withAlpha('#ffffff', 0.14));

            r.text('FLUSSO VIDEO REALE 70mai A810', X(960), Y(180), Y(34), '#ffffff', { align: 'center', font: 'bold' });
            r.text('RTSP Target: ' + api.getLiveRtspUrl(), X(960), Y(228), Y(22), t.accent2, { align: 'center', font: 'bold' });

            const ffmpegOk = !!player.ffmpegPath;
            const msg = player.lastError || api.lastError || 'Pronto per avviare lo stream o selezionare un file MP4.';
            const boxCol = (ffmpegOk && api.status !== 'DISCONNECTED') ? '#2fd27a' : '#e1001a';
            r.roundRect(X(260), Y(270), X(1400), Y(120), X(16), withAlpha(boxCol, 0.12));
            r.strokeRoundRect(X(260), Y(270), X(1400), Y(120), X(16), 2, boxCol);
            r.text(msg, X(960), Y(326), Y(24), '#ffffff', { align: 'center', font: 'bold' });
            r.text(ffmpegOk ? ('Decoder rilevato: ' + player.ffmpegPath) : 'Manca il binario ffmpeg nella MGU per decodificare H.264/H.265 in tempo reale.', X(960), Y(366), Y(19), t.dim, { align: 'center' });

            // Checklist of real steps
            const steps = [
                ['1. Connessione Wi-Fi o USB', 'Collega il Wi-Fi della BMW all\'hotspot della 70mai A810 (192.168.0.1) oppure inserisci la MicroSD via USB.'],
                ['2. Autorizzazione A810', 'Su firmware recenti A810, conferma l\'accesso sullo schermo/tasto della dashcam se richiesto.'],
                ['3. Decodifica Video (ffmpeg)', 'Premi Play/Live o scegli un file MP4 dall\'archivio SD/USB. Richiede ffmpeg x86_64 installato sulla MGU.'],
            ];
            steps.forEach((s, i) => {
                const syRow = Y(430 + i * 74);
                r.text(s[0], X(280), syRow, Y(21), t.accent2, { font: 'bold' });
                r.text(s[1], X(280), syRow + Y(28), Y(18), t.dim);
            });
        }

        function drawArchiveView(r, rw, rh, t) {
            const sx = rw / 1920, sy = rh / 720;
            const X = (v) => v * sx, Y = (v) => v * sy;

            r.roundRect(X(48), Y(100), X(1824), Y(584), X(20), '#0c121b');
            r.strokeRoundRect(X(48), Y(100), X(1824), Y(584), X(20), 2, withAlpha('#ffffff', 0.14));

            r.text('ARCHIVIO FILE REALI (70mai SD / USB / MGU)', X(84), Y(148), Y(28), '#ffffff', { font: 'bold' });
            r.text('Trovati: ' + api.clips.length + ' file video  |  Ultima scansione: ' + (api.lastScanTime || '--'), X(1836), Y(148), Y(20), t.dim, { align: 'right' });

            if (!api.clips.length) {
                r.text('Nessun file .MP4 trovato su http://' + api.ip + '/sd/ o su porte USB (/media, /mnt).', X(960), Y(360), Y(26), t.dim, { align: 'center', font: 'bold' });
                r.text(api.lastError || 'Premi Scansiona dopo aver collegato la 70mai A810 o la scheda SD.', X(960), Y(408), Y(20), t.accent2, { align: 'center' });
                return;
            }

            const start = Math.max(0, api.selectedIndex - 3);
            const slice = api.clips.slice(start, start + 6);
            slice.forEach((c, idx) => {
                const realIdx = start + idx;
                const on = realIdx === api.selectedIndex;
                const cy = Y(178 + idx * 78);
                const badgeCol = c.type === 'event' ? '#e1001a' : c.type === 'parking' ? '#f5a623' : '#2a8cff';

                r.roundRect(X(84), cy, X(1752), Y(66), X(12), withAlpha(on ? t.accent : '#ffffff', on ? 0.2 : 0.04));
                r.strokeRoundRect(X(84), cy, X(1752), Y(66), X(12), on ? 2.5 : 1, on ? t.accent : withAlpha(t.dim, 0.2));

                G.pill(r, t, X(104), cy + Y(15), X(140), Y(36), c.type.toUpperCase(), { color: badgeCol, size: Y(16), spacing: 1 });
                r.text(c.filename, X(268), cy + Y(42), Y(24), '#ffffff', { font: 'bold' });
                const info = c.source.toUpperCase() + (c.sizeMb != null ? ('  |  ' + c.sizeMb + ' MB') : '') + '  |  ' + c.url;
                r.text(info, X(1810), cy + Y(42), Y(17), t.dim, { align: 'right' });
            });

            if (saveMsg) r.text(saveMsg, X(960), Y(660), Y(20), '#2fd27a', { align: 'center', font: 'bold' });
        }

        function drawDiagView(r, rw, rh, t) {
            const sx = rw / 1920, sy = rh / 720;
            const X = (v) => v * sx, Y = (v) => v * sy;

            r.roundRect(X(48), Y(100), X(1824), Y(584), X(20), '#0c121b');
            r.strokeRoundRect(X(48), Y(100), X(1824), Y(584), X(20), 2, withAlpha('#ffffff', 0.14));
            r.text('DIAGNOSTICA REALE CONNESSIONE 70mai A810', X(84), Y(152), Y(28), '#ffffff', { font: 'bold' });

            const rows = [
                ['STATO CONNESSIONE', api.status],
                ['ULTIMO ESITO / ERRORE', api.lastError || 'Connesso senza errori'],
                ['IP CONFIGURATO', api.ip],
                ['PERCORSO RTSP LIVE', api.getLiveRtspUrl()],
                ['RISPOSTA CGI A810', api.devInfo || 'Nessuna risposta da /cgi-bin/getdevinfo.cgi'],
                ['DECODER VIDEO FFMPEG', player.ffmpegPath || 'NON INSTALLATO sulla MGU'],
                ['RISOLUZIONE DECODIFICA', player.w + ' x ' + player.h],
                ['CARTELLA CLIP SALVATE', api.savedDir],
            ];
            rows.forEach((row, i) => {
                const ry = Y(214 + i * 56);
                r.text(row[0], X(84), ry, Y(19), t.dim, { font: 'bold' });
                r.text(row[1], X(1836), ry, Y(20), '#ffffff', { align: 'right' });
                if (i < rows.length - 1) r.fillRect(X(84), ry + Y(18), X(1752), 1, withAlpha(t.tick, 0.25));
            });
        }

        function drawSafetyLock(r, rw, rh, t) {
            const sx = rw / 1920, sy = rh / 720;
            const X = (v) => v * sx, Y = (v) => v * sy;
            r.fillRect(0, 0, rw, rh, withAlpha('#000000', 0.9));
            r.roundRect(X(460), Y(180), X(1000), Y(360), X(24), '#1a0a0a');
            r.strokeRoundRect(X(460), Y(180), X(1000), Y(360), X(24), 4, t.crit);
            r.text('SICUREZZA DI GUIDA - SOLO DA FERMO', X(960), Y(320), Y(34), t.crit, { align: 'center', font: 'bold' });
            r.text('La riproduzione video della dashcam e\' bloccata mentre guidi.', X(960), Y(384), Y(24), t.text, { align: 'center' });
        }

        function drawScene(r, rw, rh, t, moving) {
            r.fillRect(0, 0, rw, rh, '#080c14');
            if (viewIdx === 0) drawLiveView(r, rw, rh, t);
            else if (viewIdx === 1) drawArchiveView(r, rw, rh, t);
            else drawDiagView(r, rw, rh, t);

            if (!(viewIdx === 0 && hasVideoFrame && player.state === 'PLAYING')) {
                drawHeader(r, rw, rh, t);
            }
            if (moving) drawSafetyLock(r, rw, rh, t);
        }

        /* ---------- Master Render Loop ---------- */
        let sr = null;
        async function render() {
            const moving = isDriving();
            if (moving && (player.state === 'PLAYING' || player.state === 'STARTING')) {
                player.stop();
                hasVideoFrame = false;
            }
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear('#080c14');
            const pl = cv.place;

            if (pl && pl.full) {
                if (!sr || sr.w !== pl.w || sr.h !== pl.h) sr = new Recorder(pl.w, pl.h);
                sr.reset();
                drawScene(sr, pl.w, pl.h, t, moving);
                cv.xf(1, 0, 0).append(sr).xf();
            } else {
                drawScene(cv, W, H, t, moving);
            }

            if (ctx.controller) ctx.controller.grab(!moving);
            await ui.image('MAIN_GFX', cv);
        }

        ctx.loop('MAIN', 25, render);
        render().then(() => log.info('70mai A810 v2.0 initialized')).catch((e) => log.error('70mai render: ' + e.message));
    },
});
