'use strict';
/**
 * apps/dashcam_70mai/main.js - Client Nativo 70mai A810 per BMW iDrive 7 (v2.1.0, Node 8 stretto).
 *
 * Correzioni architetturali per vettura reale (mgu-render/1 + mgu-inputgate):
 *   1. Coordinate logiche native 1600x520 con G.frame() (elimina il doppio scaling/zoom 1920x720 * 1.164).
 *   2. Protocollo mgu-render/1 attivo (niente "chrome": false): nasconde stabilmente la barra nativa
 *      HMI sotto il renderer e reclama l'intero schermo touch, eliminando la scomparsa dell'overlay
 *      e i tasti HMI che spuntavano sotto al tocco.
 *   3. Controllo 100% Touch + Rotella iDrive tramite G.frame(), ctx.onTab(), cv.target() e ctx.onScroll().
 */

var mgu = require('./kit/mgu');
var canvasMod = require('./kit/canvas');
var withAlpha = canvasMod.withAlpha;
var recordMod = require('./kit/record');
var setImage = recordMod.setImage;
var G = require('./kit/gauges');
var Parked = require('./kit/parked');
var MaiA810Client = require('./api_client');
var VideoPlayer = require('./video_player');

var W = 1600;
var H = 520;
var IMG_ID = 1;
var TABS = ['Live & Player', 'Archivio Video', 'Diagnostica'];
var FILTERS = [
    { id: 'all',     label: 'Tutti' },
    { id: 'normal',  label: 'Normali' },
    { id: 'event',   label: 'Eventi' },
    { id: 'parking', label: 'Parcheggio' }
];
var RTSP_PRESETS = ['/livestream/12', '/liveRTSP/av4', '/live'];
var IP_PRESETS = ['192.168.0.1', '192.168.1.1', '192.168.43.1'];

function trimStr(s, maxLen) {
    var str = String(s || '');
    if (str.length <= maxLen) return str;
    return str.slice(0, Math.max(1, maxLen - 3)) + '...';
}

mgu.run({
    start: function (ctx) {
        var ui = ctx.ui;
        var settings = ctx.settings;
        var log = ctx.log;

        /* ---------- Sicurezza Parked-Only ---------- */
        var parked = Parked.watch(ctx, log);
        function isDriving() {
            return settings.get('parkedOnly') !== false && parked.moving();
        }

        /* ---------- Sottosistemi 70mai & Decoder ---------- */
        var api = new MaiA810Client(ctx, log);
        var player = new VideoPlayer(log);

        var activeTab = 0;
        var filterIdx = 0;
        var listScrollRow = 0;
        var selectedClipId = null;
        var hasVideoFrame = false;
        var actionNotice = null;

        function syncSettings() {
            api.setConfig(
                settings.get('cameraIp') || '192.168.0.1',
                settings.get('rtspPath') || '/livestream/12'
            );
            player.setResolution(settings.get('videoRes') || '960x540');
            var aspect = settings.get('aspectMode') || '16:9';
            ui.text('BTN_ASPECT', aspect === 'wide' ? 'Formato: Wide' : 'Formato: 16:9');
        }

        syncSettings();
        settings.onChange(function (key) {
            syncSettings();
            if (key === 'cameraIp') {
                triggerScan();
            } else {
                render();
            }
        });

        player.onFrame = function (rgbaBuf, w, h) {
            setImage(IMG_ID, w, h, rgbaBuf);
            hasVideoFrame = true;
        };

        process.on('exit', function () {
            player.stop();
        });

        /* ---------- Azioni Interattive (Touch & Rotella iDrive) ---------- */
        function getFilteredClips() {
            var fid = FILTERS[filterIdx].id;
            if (fid === 'all') return api.clips;
            var out = [];
            for (var i = 0; i < api.clips.length; i++) {
                if (api.clips[i].type === fid) out.push(api.clips[i]);
            }
            return out;
        }

        function triggerScan() {
            actionNotice = null;
            render();
            api.scan().then(function () {
                listScrollRow = 0;
                render();
            });
        }

        function toggleLiveOrStop() {
            if (isDriving()) return;
            if (player.state === 'PLAYING' || player.state === 'STARTING') {
                player.stop();
                hasVideoFrame = false;
                ui.text('BTN_PLAY', 'Live / Play');
            } else {
                hasVideoFrame = false;
                activeTab = 0;
                player.play(api.getLiveRtspUrl(), true, 'LIVE RTSP ' + api.ip);
                ui.text('BTN_PLAY', 'Stop Video');
            }
            render();
        }

        function playClip(clip) {
            if (!clip || isDriving()) return;
            selectedClipId = clip.id;
            hasVideoFrame = false;
            activeTab = 0;
            player.play(clip.url, false, clip.filename);
            ui.text('BTN_PLAY', 'Stop Video');
            render();
        }

        function toggleAspectMode() {
            var cur = settings.get('aspectMode') || '16:9';
            settings.set('aspectMode', cur === '16:9' ? 'wide' : '16:9');
            render();
        }

        function cycleRtspPreset() {
            var cur = settings.get('rtspPath') || '/livestream/12';
            var idx = (RTSP_PRESETS.indexOf(cur) + 1) % RTSP_PRESETS.length;
            settings.set('rtspPath', RTSP_PRESETS[idx]);
            if (player.state === 'PLAYING' && player.isLive) {
                hasVideoFrame = false;
                player.play(api.getLiveRtspUrl(), true, 'LIVE RTSP ' + api.ip);
            }
            render();
        }

        function cycleCameraIp() {
            var cur = settings.get('cameraIp') || '192.168.0.1';
            var idx = (IP_PRESETS.indexOf(cur) + 1) % IP_PRESETS.length;
            settings.set('cameraIp', IP_PRESETS[idx]);
        }

        function saveCurrentClip() {
            var list = getFilteredClips();
            var target = null;
            for (var i = 0; i < list.length; i++) {
                if (list[i].id === selectedClipId) { target = list[i]; break; }
            }
            if (!target && list.length > 0) target = list[0];
            if (!target) {
                actionNotice = 'Nessun file video selezionato da salvare.';
                render();
                return;
            }
            actionNotice = 'Salvataggio di ' + target.filename + ' sulla MGU...';
            render();
            api.saveClipToMgu(target).then(function () {
                actionNotice = 'Salvato su MGU: ' + target.filename;
                return api.scan();
            }).then(function () {
                render();
            }).catch(function (err) {
                actionNotice = 'Errore salvataggio: ' + err.message;
                render();
            });
        }

        /* ---------- Navigazione Nativa mgu-render/1 (Tab, Scroll, Barra) ---------- */
        ctx.onTab(function (idx) {
            activeTab = idx;
            render();
        });

        ctx.onScroll(function (dy) {
            if (activeTab !== 1) return false;
            var list = getFilteredClips();
            var maxStart = Math.max(0, list.length - 5);
            if (maxStart === 0) return false;
            var step = dy > 0 ? 1 : -1;
            var next = Math.max(0, Math.min(maxStart, listScrollRow + step));
            if (next === listScrollRow) return false;
            listScrollRow = next;
            render();
            return true;
        });

        ui.onClick('BTN_PLAY', function () { toggleLiveOrStop(); });
        ui.onClick('BTN_SCAN', function () { triggerScan(); });
        ui.onClick('BTN_ASPECT', function () { toggleAspectMode(); });

        // Avvia prima scansione automatica all'apertura
        triggerScan();

        /* ---------- Helper Bottone Interattivo (Touch + Rotella iDrive) ---------- */
        function drawInteractiveBtn(cv, t, x, y, w, h, label, key, onPress, opts) {
            var o = opts || {};
            var accent = o.color || t.accent;
            var bg = o.primary ? withAlpha(accent, 0.86) : (o.active ? withAlpha(accent, 0.28) : withAlpha('#ffffff', 0.07));
            var border = o.primary ? '#ffffff' : (o.active ? accent : withAlpha('#ffffff', 0.22));

            cv.roundRect(x, y, w, h, h / 2, bg);
            cv.strokeRoundRect(x, y, w, h, h / 2, o.active || o.primary ? 2 : 1.5, border);
            cv.text(label, x + w / 2, y + h / 2 + Math.round(h * 0.14), Math.round(h * 0.38), '#ffffff', {
                align: 'center',
                font: 'bold'
            });
            cv.target(x, y, w, h, onPress, key);
        }

        function statusBadge(t) {
            if (player.state === 'PLAYING') return { text: (player.isLive ? 'LIVE ' : 'VIDEO ') + player.fps + ' FPS', color: '#2fd27a' };
            if (api.status === 'CONNECTED_WIFI') return { text: 'WIFI A810 OK', color: '#2fd27a' };
            if (api.status === 'CONNECTED_USB') return { text: 'USB SD OK', color: '#2a8cff' };
            if (api.status === 'AUTH_REQUIRED') return { text: 'CONFERMA SU CAM', color: '#f5a623' };
            if (api.status === 'PROBING') return { text: 'SCANSIONE...', color: '#2a8cff' };
            return { text: 'NON CONNESSA', color: t.crit };
        }

        /* ==========================================================================
         * SCHEDA 1: LIVE & PLAYER (Coordinate rigorose 1600x520 -> area utile 24..1576 x 46..508)
         * ========================================================================== */
        function drawLiveTab(cv, t) {
            var isStreaming = hasVideoFrame && (player.state === 'PLAYING' || player.state === 'STARTING');

            if (isStreaming) {
                var aspect = settings.get('aspectMode') || '16:9';
                var areaX = 24, areaY = 44, areaW = 1552, areaH = 464;

                if (aspect === 'wide') {
                    // Modalita' panoramica widescreen
                    cv.image(IMG_ID, areaX, areaY, areaW, areaH);
                    // Controlli flottanti discreti in alto a sinistra/destra
                    cv.roundRect(40, 56, 260, 40, 20, withAlpha('#000000', 0.72));
                    cv.circle(62, 76, 6, '#ef4444');
                    cv.text(trimStr(player.sourceLabel, 18) + ' (' + player.fps + ' fps)', 78, 82, 15, '#ffffff', { font: 'bold' });

                    drawInteractiveBtn(cv, t, 1210, 56, 170, 40, '16:9 Originale', 'vid_aspect', toggleAspectMode, { active: true });
                    drawInteractiveBtn(cv, t, 1392, 56, 168, 40, 'STOP VIDEO', 'vid_stop', toggleLiveOrStop, { primary: true, color: '#e1001a' });
                } else {
                    // Modalita' 16:9 non deformata (825 x 464) a sinistra + pannello comandi rapidi a destra!
                    var vh = areaH;
                    var vw = Math.round(vh * (player.w / Math.max(1, player.h)));
                    if (vw > 1060) vw = 1060;
                    cv.roundRect(areaX, areaY, vw, vh, 12, '#000000');
                    cv.image(IMG_ID, areaX, areaY, vw, vh);
                    cv.strokeRoundRect(areaX, areaY, vw, vh, 12, 1.5, withAlpha('#ffffff', 0.18));

                    var sideX = areaX + vw + 20;
                    var sideW = areaX + areaW - sideX;
                    G.panel(cv, t, sideX, areaY, sideW, vh, player.isLive ? 'Diretta 70mai A810' : 'Riproduzione Clip');

                    cv.circle(sideX + 30, areaY + 84, 7, '#2fd27a');
                    cv.text(trimStr(player.sourceLabel, 34), sideX + 48, areaY + 90, 19, '#ffffff', { font: 'bold' });
                    cv.text('Risoluzione: ' + player.w + 'x' + player.h + '  |  Frame rate: ' + player.fps + ' FPS', sideX + 24, areaY + 124, 16, t.dim);

                    var bw = sideW - 48;
                    drawInteractiveBtn(cv, t, sideX + 24, areaY + 162, bw, 52, 'FERMA STREAMING (STOP)', 'live_stop', toggleLiveOrStop, {
                        primary: true,
                        color: '#e1001a'
                    });
                    drawInteractiveBtn(cv, t, sideX + 24, areaY + 230, bw, 48, 'Allarga a Schermo Intero (Wide)', 'live_wide', toggleAspectMode);
                    drawInteractiveBtn(cv, t, sideX + 24, areaY + 292, bw, 48, 'Cambia Canale RTSP (' + api.rtspPath + ')', 'live_rtsp', cycleRtspPreset);
                    drawInteractiveBtn(cv, t, sideX + 24, areaY + 354, bw, 48, 'Apri Archivio Registrazioni (' + api.clips.length + ')', 'live_arch', function () {
                        activeTab = 1;
                        render();
                    });
                }
                return;
            }

            // Schermata Standby / Controllo Rapido (perfettamente centrata in 1600x520)
            G.panel(cv, t, 24, 46, 940, 460, 'Controllo Diretta 70mai A810');

            var connected = api.status === 'CONNECTED_WIFI' || api.status === 'CONNECTED_USB';
            var stColor = connected ? '#2fd27a' : (api.status === 'PROBING' ? '#2a8cff' : t.warn);
            var stTitle = player.state === 'STARTING'
                ? 'AVVIO STREAMING VIDEO IN CORSO...'
                : (connected ? '70MAI A810 PRONTA ALLA RIPRODUZIONE' : '70MAI A810 IN ATTESA DI CONNESSIONE');

            G.pill(cv, t, 48, 106, 892, 42, stTitle, { color: stColor, size: 18, spacing: 1 });

            cv.text('Endpoint RTSP:', 48, 184, 17, t.dim, { font: 'bold' });
            cv.text(api.getLiveRtspUrl(), 220, 184, 19, t.accent2, { font: 'bold' });

            cv.text('Rete Wi-Fi BMW:', 48, 220, 17, t.dim, { font: 'bold' });
            cv.text(trimStr(api.mguNetInfo, 56), 220, 220, 18, '#ffffff');

            var detailMsg = player.lastError || api.lastError || ('Trovati ' + api.clips.length + ' video sulla scheda SD/USB.');
            cv.roundRect(48, 246, 892, 64, 12, withAlpha('#ffffff', 0.05));
            cv.text(trimStr(detailMsg, 78), 68, 285, 17, player.state === 'ERROR' ? t.crit : t.text);

            // 4 Grandi Pulsanti Touch + Rotella iDrive direttamente sulla pagina!
            drawInteractiveBtn(cv, t, 48, 334, 434, 62, 'AVVIA LIVE RTSP', 'btn_start_live', toggleLiveOrStop, {
                primary: true,
                color: '#2a8cff'
            });
            drawInteractiveBtn(cv, t, 506, 334, 434, 62, 'SCANSIONA WI-FI / USB', 'btn_rescan', triggerScan, {
                active: api.status === 'PROBING'
            });

            drawInteractiveBtn(cv, t, 48, 412, 434, 54, 'ARCHIVIO VIDEO (' + api.clips.length + ')', 'btn_goto_arch', function () {
                activeTab = 1;
                render();
            });
            drawInteractiveBtn(cv, t, 506, 412, 434, 54, 'STREAM: ' + api.rtspPath, 'btn_cycle_rtsp', cycleRtspPreset);

            // Colonna destra: Guida Rapida Connessione in Auto
            G.panel(cv, t, 984, 46, 592, 460, 'Stato Sistema & Guida');
            var infoRows = [
                ['IP DASHCAM', api.ip + ' (tocca sotto per cambiare)'],
                ['CLIP RILEVATE', api.clips.length + ' file MP4 (Wi-Fi / USB / MGU)'],
                ['FORMATO VIDEO', (settings.get('aspectMode') || '16:9') === '16:9' ? '16:9 Originale nitido' : 'Wide Schermo Intero'],
                ['DECODER MGU', player.ffmpegPath ? 'ffmpeg attivo' : 'ffmpeg assente sulla MGU']
            ];
            for (var i = 0; i < infoRows.length; i++) {
                var ry = 122 + i * 62;
                cv.text(infoRows[i][0], 1008, ry, 15, t.dim, { font: 'bold' });
                cv.text(infoRows[i][1], 1008, ry + 24, 18, '#ffffff', { font: 'bold' });
                cv.fillRect(1008, ry + 38, 544, 1, withAlpha(t.tick, 0.22));
            }

            drawInteractiveBtn(cv, t, 1008, 384, 264, 54, 'IP: ' + api.ip, 'btn_cycle_ip', cycleCameraIp);
            drawInteractiveBtn(cv, t, 1288, 384, 264, 54, 'PROPORZIONI: ' + (settings.get('aspectMode') || '16:9').toUpperCase(), 'btn_aspect_home', toggleAspectMode);

            cv.text('Usa Touch o Rotella iDrive per selezionare ogni pulsante', 1280, 476, 15, t.dim, { align: 'center' });
        }

        /* ==========================================================================
         * SCHEDA 2: ARCHIVIO VIDEO SD / USB (Con filtri, click diretto e scroll)
         * ========================================================================== */
        function drawArchiveTab(cv, t) {
            G.panel(cv, t, 24, 46, 1552, 460, 'Archivio Registrazioni 70mai A810 (Wi-Fi & USB)');

            // Barra filtri + Azioni in alto (y = 98)
            var fx = 48;
            for (var f = 0; f < FILTERS.length; f++) {
                (function (idx) {
                    var item = FILTERS[idx];
                    var w = 156;
                    drawInteractiveBtn(cv, t, fx, 96, w, 42, item.label, 'flt_' + item.id, function () {
                        filterIdx = idx;
                        listScrollRow = 0;
                        render();
                    }, { active: filterIdx === idx });
                    fx += w + 12;
                })(f);
            }

            drawInteractiveBtn(cv, t, 1170, 96, 184, 42, 'Salva su MGU', 'arch_save', saveCurrentClip);
            drawInteractiveBtn(cv, t, 1368, 96, 184, 42, 'Scansiona Ora', 'arch_scan', triggerScan, { primary: true });

            var list = getFilteredClips();
            if (!list.length) {
                cv.roundRect(48, 160, 1504, 280, 14, withAlpha('#ffffff', 0.03));
                cv.text('Nessun file video trovato in questa categoria (' + api.ip + ' / porte USB).', 800, 275, 23, t.dim, {
                    align: 'center',
                    font: 'bold'
                });
                cv.text(api.lastError || 'Collega il Wi-Fi della BMW all\'hotspot 70mai oppure inserisci la MicroSD in USB e premi Scansiona Ora.', 800, 318, 18, t.accent2, {
                    align: 'center'
                });
                return;
            }

            var maxVisible = 5;
            if (listScrollRow > Math.max(0, list.length - maxVisible)) {
                listScrollRow = Math.max(0, list.length - maxVisible);
            }
            var visible = list.slice(listScrollRow, listScrollRow + maxVisible);

            for (var i = 0; i < visible.length; i++) {
                (function (clip, rowIdx) {
                    var ry = 154 + rowIdx * 62;
                    var rw = list.length > maxVisible ? 1482 : 1504;
                    var isSel = clip.id === selectedClipId || (!selectedClipId && rowIdx === 0);
                    var badgeCol = clip.type === 'event' ? '#e1001a' : (clip.type === 'parking' ? '#f5a623' : '#2a8cff');

                    cv.roundRect(48, ry, rw, 54, 12, withAlpha(isSel ? t.accent : '#ffffff', isSel ? 0.2 : 0.05));
                    cv.strokeRoundRect(48, ry, rw, 54, 12, isSel ? 2 : 1, isSel ? t.accent : withAlpha('#ffffff', 0.14));

                    G.pill(cv, t, 64, ry + 10, 132, 34, clip.type.toUpperCase(), { color: badgeCol, size: 14, spacing: 1 });
                    cv.text(trimStr(clip.filename, 44), 216, ry + 34, 21, '#ffffff', { font: 'bold' });

                    var meta = clip.source.toUpperCase() + (clip.sizeMb ? ('  |  ' + clip.sizeMb + ' MB') : '') + '  |  RIPRODUCI >';
                    cv.text(meta, 48 + rw - 22, ry + 33, 16, isSel ? '#ffffff' : t.dim, { align: 'right', font: 'bold' });

                    cv.target(48, ry, rw, 54, function () {
                        playClip(clip);
                    }, 'clip_' + (listScrollRow + rowIdx), 12);
                })(visible[i], i);
            }

            // Barra di scorrimento laterale per liste lunghe (integrata con Display.onScroll)
            if (list.length > maxVisible) {
                var trackY = 154, trackH = 302;
                var barH = Math.max(44, Math.round(trackH * (maxVisible / list.length)));
                var barY = trackY + Math.round((trackH - barH) * (listScrollRow / (list.length - maxVisible)));
                cv.roundRect(1542, trackY, 8, trackH, 4, withAlpha('#ffffff', 0.1));
                cv.roundRect(1542, barY, 8, barH, 4, t.accent);
                cv.scroll = { y: 150, bar: { x: 1542, y: barY, w: 8, h: barH } };
            }

            var footerText = actionNotice || ('Mostrati ' + (listScrollRow + 1) + '-' + (listScrollRow + visible.length) + ' di ' + list.length + ' video  |  Tocca o premi OK per riprodurre');
            cv.text(footerText, 800, 488, 16, actionNotice ? '#2fd27a' : t.dim, { align: 'center', font: 'bold' });
        }

        /* ==========================================================================
         * SCHEDA 3: DIAGNOSTICA RETE & DECODER
         * ========================================================================== */
        function drawDiagTab(cv, t) {
            G.panel(cv, t, 24, 46, 1552, 460, 'Diagnostica Reale Connessione BMW <-> 70mai A810');

            var rows = [
                ['STATO CONNESSIONE', api.status + (api.lastScanTime ? ' (ore ' + api.lastScanTime + ')' : '')],
                ['INTERFACCE RETE BMW', trimStr(api.mguNetInfo, 68)],
                ['IP DASHCAM TARGET', api.ip + '   |   RTSP: ' + api.getLiveRtspUrl()],
                ['RISPOSTA CGI 70MAI', trimStr(api.devInfo || api.lastError || 'Nessuna risposta HTTP CGI', 68)],
                ['DECODER VIDEO MGU', player.ffmpegPath ? ('Attivo: ' + player.ffmpegPath + ' (' + player.w + 'x' + player.h + ')') : 'NON TROVATO (/usr/bin/ffmpeg assente)'],
                ['CARTELLA CLIP MGU', trimStr(api.savedDir, 68)]
            ];

            for (var i = 0; i < rows.length; i++) {
                var ry = 118 + i * 52;
                cv.text(rows[i][0], 52, ry, 16, t.dim, { font: 'bold' });
                cv.text(rows[i][1], 1548, ry, 18, '#ffffff', { align: 'right', font: 'bold' });
                if (i < rows.length - 1) cv.fillRect(52, ry + 15, 1496, 1, withAlpha(t.tick, 0.24));
            }

            drawInteractiveBtn(cv, t, 52, 434, 340, 52, 'TEST CONNESSIONE ORA', 'diag_scan', triggerScan, { primary: true });
            drawInteractiveBtn(cv, t, 412, 434, 340, 52, 'CAMBIA IP (' + api.ip + ')', 'diag_ip', cycleCameraIp);
            drawInteractiveBtn(cv, t, 772, 434, 380, 52, 'CANALE RTSP (' + api.rtspPath + ')', 'diag_rtsp', cycleRtspPreset);
        }

        function drawParkedLock(cv, t) {
            cv.fillRect(0, 0, W, H, withAlpha('#000000', 0.9));
            cv.roundRect(360, 110, 880, 300, 20, '#1a0a0a');
            cv.strokeRoundRect(360, 110, 880, 300, 20, 3, t.crit);
            cv.text('SICUREZZA DI GUIDA - VEICOLO IN MOVIMENTO', W / 2, 215, 30, t.crit, { align: 'center', font: 'bold' });
            cv.text('Il flusso video della 70mai A810 e\' in pausa durante la marcia.', W / 2, 270, 22, '#ffffff', { align: 'center' });
            cv.text('Fermati per utilizzare il player o disattiva il blocco da Settings.', W / 2, 316, 18, t.dim, { align: 'center' });
        }

        /* ---------- Master Render Loop (1600x520 puro, zero doppio scaling!) ---------- */
        function render() {
            var moving = isDriving();
            if (moving && (player.state === 'PLAYING' || player.state === 'STARTING')) {
                player.stop();
                hasVideoFrame = false;
                ui.text('BTN_PLAY', 'Live / Play');
            }

            var t = ctx.theme();
            var cv = ctx.canvas(W, H).clear(t.bg);

            if (activeTab === 0) drawLiveTab(cv, t);
            else if (activeTab === 1) drawArchiveTab(cv, t);
            else drawDiagTab(cv, t);

            var aspectBadge = {
                text: (settings.get('aspectMode') || '16:9').toUpperCase(),
                color: '#2a8cff'
            };
            G.frame(cv, t, TABS, activeTab, [statusBadge(t), aspectBadge]);

            if (moving) drawParkedLock(cv, t);

            return ui.image('MAIN_GFX', cv);
        }

        ctx.loop('MAIN', 20, render);
        return render().then(function () {
            log.info('70mai A810 v2.1.0 initialized (native mgu-render/1 1600x520)');
        });
    }
});
