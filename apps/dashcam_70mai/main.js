'use strict';
/**
 * apps/dashcam_70mai/main.js - Client Nativo 70mai A810 su base RideTube (v2.4.0, Node 8 stretto).
 *
 * Architettura identica a RideTube:
 *   - Comunica con la 70mai A810 tramite il Wi-Fi di MGU Store (`mgu-uplink` + `mguInternet: true`) o USB.
 *   - Riproduce i video tramite lo strumento nativo `mgu-videodec` (`/run/mgu-videodec/ctl.sock`):
 *       * H.264 MP4 -> decodifica hardware GPU Intel HD 505 con `ytdec` di RideTube (`/dev/shm/mgu-video-ridetube`)
 *       * 4K H.265 (HEVC) MP4 & Live RTSP -> buffer MGVF zero-copy (`/dev/shm/mgu-video-dashcam`)
 *   - Visualizzazione zero-copy a 60 fps sul Video Layer di `mgu-render/1` (`gpu.video` + `cv.video`).
 */

var fs = require('fs');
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
var VID_ID = 1;
var PC_IMG_ID = 2;

var TABS = ['Live & Player', 'Archivio Video', 'Diagnostica'];
var FILTERS = [
    { id: 'all',     label: 'Tutti' },
    { id: 'normal',  label: 'Normali' },
    { id: 'event',   label: 'Eventi' },
    { id: 'parking', label: 'Parcheggio' }
];
var RTSP_PRESETS = ['/livestream/12', '/liveRTSP/av4', '/live'];
var IP_PRESETS = ['auto', '192.168.0.1', '192.72.1.1', '192.168.1.1', '192.168.43.1'];

function trimStr(s, maxLen) {
    var str = String(s || '');
    if (str.length <= maxLen) return str;
    return str.slice(0, Math.max(1, maxLen - 3)) + '...';
}

function fmtTimeMs(ms) {
    var sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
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

        /* ---------- Sottosistemi 70mai & Strumento mgu-videodec ---------- */
        var api = new MaiA810Client(ctx, log);
        var player = new VideoPlayer(log);

        var activeTab = 0;
        var filterIdx = 0;
        var listScrollRow = 0;
        var selectedClipId = null;
        var hasPcFrame = false;
        var videoLayerReady = false;
        var currentShmIno = null;
        var currentShmPath = null;
        var actionNotice = null;

        function getGpu() {
            return (ctx.display && ctx.display.gpu && ctx.display.gpu.native) ? ctx.display.gpu : null;
        }

        /* ---------- Sincronizzazione Zero-Copy Video Layer (come RideTube sync()) ---------- */
        function syncVideoLayer() {
            var g = getGpu();
            var want = activeTab === 0 && !isDriving() &&
                       (player.state === 'PLAYING' || player.state === 'PAUSED' || player.state === 'STARTING');
            var curIno = null;
            var shm = player.shmPath || '/dev/shm/mgu-video-ridetube';

            if (want && player.toolConnected) {
                try {
                    var st = fs.statSync(shm);
                    if (st.isFile() && st.size >= 64) {
                        curIno = st.ino + ':' + shm;
                    }
                } catch (e) {
                    curIno = null;
                }
            }

            if (g) {
                if (!curIno || curIno !== currentShmIno || shm !== currentShmPath) {
                    g.dropVideo(VID_ID);
                }
                if (curIno) {
                    g.video(VID_ID, shm);
                }
            }

            currentShmIno = curIno;
            currentShmPath = shm;
            var readyNow = !!(curIno && g);
            if (readyNow !== videoLayerReady) {
                videoLayerReady = readyNow;
                render();
            }
        }

        var syncTimer = setInterval(function () {
            try { syncVideoLayer(); } catch (e) {}
        }, 200);
        if (syncTimer.unref) syncTimer.unref();

        function syncSettings() {
            api.setConfig(
                settings.get('cameraIp') || 'auto',
                settings.get('rtspPath') || '/livestream/12'
            );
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

        player.onState = function () {
            syncVideoLayer();
            if (player.state === 'PLAYING' || player.state === 'PAUSED' || player.state === 'STARTING') {
                ui.text('BTN_PLAY', 'Stop Video');
            } else {
                ui.text('BTN_PLAY', 'Live / Play');
            }
            render();
        };

        player.onPcFrame = function (rgbaBuf, w, h) {
            setImage(PC_IMG_ID, w, h, rgbaBuf);
            hasPcFrame = true;
            render();
        };

        process.on('exit', function () {
            clearInterval(syncTimer);
            player.close();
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

        function stopVideo() {
            player.stop();
            hasPcFrame = false;
            syncVideoLayer();
            ui.text('BTN_PLAY', 'Live / Play');
            render();
        }

        function toggleLiveOrStop() {
            if (isDriving()) return;
            if (player.state === 'PLAYING' || player.state === 'PAUSED' || player.state === 'STARTING') {
                stopVideo();
            } else {
                hasPcFrame = false;
                activeTab = 0;
                player.play(api.getLiveRtspUrl(), true, 'LIVE RTSP ' + api.ip);
                ui.text('BTN_PLAY', 'Stop Video');
                render();
            }
        }

        function playClip(clip) {
            if (!clip || isDriving()) return;
            selectedClipId = clip.id;
            hasPcFrame = false;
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
            var cur = api.rtspPath || settings.get('rtspPath') || '/livestream/12';
            var idx = (RTSP_PRESETS.indexOf(cur) + 1) % RTSP_PRESETS.length;
            settings.set('rtspPath', RTSP_PRESETS[idx]);
            if ((player.state === 'PLAYING' || player.state === 'STARTING') && player.isLive) {
                player.play(api.getLiveRtspUrl(), true, 'LIVE RTSP ' + api.ip);
            }
            render();
        }

        function cycleCameraIp() {
            var cur = settings.get('cameraIp') || 'auto';
            var idx = (IP_PRESETS.indexOf(cur) + 1) % IP_PRESETS.length;
            settings.set('cameraIp', IP_PRESETS[idx]);
        }

        function triggerHevcInstall() {
            if (player.installing) return;
            actionNotice = 'Richiesta download modulo 4K HEVC/RTSP inviata a mgu-videodec...';
            player.installHevcAddon();
            render();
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

        /* ---------- Navigazione Nativa mgu-render/1 (Tab, Scroll, Back, Barra) ---------- */
        ctx.onTab(function (idx) {
            activeTab = idx;
            syncVideoLayer();
            render();
        });

        if (ctx.onBack) {
            ctx.onBack(function () {
                if (activeTab === 0 && (player.state === 'PLAYING' || player.state === 'PAUSED' || player.state === 'STARTING')) {
                    stopVideo();
                    if (!player.isLive && api.clips.length) activeTab = 1;
                    render();
                    return true;
                }
                return false;
            });
        }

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

        triggerScan();

        /* ---------- Helper Bottone Interattivo (Touch + Rotella iDrive) ---------- */
        function drawInteractiveBtn(cv, t, x, y, w, h, label, key, onPress, opts) {
            var o = opts || {};
            var accent = o.color || t.accent;
            var bg = o.primary ? withAlpha(accent, 0.86) : (o.active ? withAlpha(accent, 0.28) : withAlpha('#ffffff', 0.08));
            var border = o.primary ? '#ffffff' : (o.active ? accent : withAlpha('#ffffff', 0.22));

            cv.roundRect(x, y, w, h, h / 2, bg);
            cv.strokeRoundRect(x, y, w, h, h / 2, o.active || o.primary ? 2 : 1.5, border);
            cv.text(label, x + w / 2, y + h / 2 + Math.round(h * 0.14), Math.round(h * 0.36), '#ffffff', {
                align: 'center',
                font: 'bold'
            });
            cv.target(x, y, w, h, onPress, key);
        }

        function statusBadge(t) {
            if (player.state === 'PLAYING') {
                var hw = player.backend === 'ytdec-gpu' ? 'GPU ' : '';
                return { text: hw + (player.fps ? (player.fps + ' FPS') : 'PLAY'), color: '#2fd27a' };
            }
            if (player.state === 'PAUSED') return { text: 'IN PAUSA', color: '#f5a623' };
            if (api.status === 'CONNECTED_WIFI') return { text: 'WIFI 70MAI OK', color: '#2fd27a' };
            if (api.status === 'CONNECTED_USB') return { text: 'USB SD OK', color: '#2a8cff' };
            if (api.status === 'PROBING') return { text: 'SCANSIONE...', color: '#2a8cff' };
            return { text: player.toolConnected ? 'VIDEODEC OK' : 'AVVIA STRUMENTO', color: player.toolConnected ? '#2a8cff' : t.warn };
        }

        function drawVideoSurface(cv, x, y, w, h, radius) {
            cv.roundRect(x, y, w, h, radius || 0, '#000000');
            if (videoLayerReady) {
                var g = getGpu();
                if (g && currentShmPath) g.video(VID_ID, currentShmPath);
                cv.video(VID_ID, x, y, w, h, radius || 0);
            } else if (hasPcFrame) {
                cv.image(PC_IMG_ID, x, y, w, h);
            } else {
                cv.text(
                    player.state === 'STARTING' ? 'apertura stream video GPU...' : 'In attesa del primo fotogramma...',
                    x + w / 2,
                    y + h / 2 + 8,
                    22,
                    '#cccccc',
                    { align: 'center', font: 'bold' }
                );
            }
        }

        /* ==========================================================================
         * SCHEDA 1: LIVE & PLAYER (Zero-Copy GPU Video Layer su base RideTube)
         * ========================================================================== */
        function drawLiveTab(cv, t) {
            var activeSession = (player.state === 'PLAYING' || player.state === 'PAUSED' || player.state === 'STARTING');

            if (activeSession) {
                var aspect = settings.get('aspectMode') || '16:9';
                var areaX = 24, areaY = 44, areaW = 1552, areaH = 464;

                if (aspect === 'wide') {
                    drawVideoSurface(cv, areaX, areaY, areaW, areaH, 10);

                    // HUD flottante minimale sopra il video
                    cv.roundRect(40, 56, 420, 40, 20, withAlpha('#000000', 0.72));
                    cv.circle(62, 76, 6, player.state === 'PAUSED' ? '#f5a623' : '#2fd27a');
                    var hudLbl = trimStr(player.sourceLabel, 24) + (player.isLive ? ' (LIVE)' : ('  ' + fmtTimeMs(player.posMs) + '/' + fmtTimeMs(player.durationMs)));
                    cv.text(hudLbl, 78, 82, 15, '#ffffff', { font: 'bold' });

                    if (!player.isLive) {
                        drawInteractiveBtn(cv, t, 910, 56, 90, 40, '-10s', 'w_rew', function () { player.seekDelta(-10000); });
                        drawInteractiveBtn(cv, t, 1010, 56, 110, 40, player.state === 'PAUSED' ? 'PLAY' : 'PAUSA', 'w_pause', function () { player.togglePause(); });
                        drawInteractiveBtn(cv, t, 1130, 56, 90, 40, '+10s', 'w_fwd', function () { player.seekDelta(10000); });
                    }
                    drawInteractiveBtn(cv, t, 1234, 56, 150, 40, '16:9 Pannello', 'vid_aspect', toggleAspectMode, { active: true });
                    drawInteractiveBtn(cv, t, 1396, 56, 164, 40, 'CHIUDI', 'vid_stop', stopVideo, { primary: true, color: '#e1001a' });
                } else {
                    var vh = areaH;
                    var vw = 980;
                    drawVideoSurface(cv, areaX, areaY, vw, vh, 12);
                    cv.strokeRoundRect(areaX, areaY, vw, vh, 12, 1.5, withAlpha('#ffffff', 0.18));

                    var sideX = areaX + vw + 20;
                    var sideW = areaX + areaW - sideX;
                    G.panel(cv, t, sideX, areaY, sideW, vh, player.isLive ? 'Diretta RTSP 70mai' : 'Player GPU RideTube');

                    cv.circle(sideX + 28, areaY + 80, 7, player.state === 'PAUSED' ? '#f5a623' : '#2fd27a');
                    cv.text(trimStr(player.sourceLabel, 34), sideX + 46, areaY + 86, 19, '#ffffff', { font: 'bold' });

                    var decInfo = (player.backend === 'ytdec-gpu' ? 'GPU Hardware (ytdec)' : 'Zero-Copy MGVF') +
                                  (player.codec ? (' • ' + player.codec.toUpperCase()) : '') +
                                  (player.fps ? (' • ' + player.fps + ' FPS') : '');
                    cv.text(decInfo, sideX + 24, areaY + 116, 15, t.dim, { font: 'bold' });

                    var bw = sideW - 48;

                    if (!player.isLive) {
                        // Barra di avanzamento video
                        var prog = player.durationMs > 0 ? Math.min(1, player.posMs / player.durationMs) : 0;
                        cv.roundRect(sideX + 24, areaY + 138, bw, 10, 5, withAlpha('#ffffff', 0.14));
                        if (prog > 0) {
                            cv.roundRect(sideX + 24, areaY + 138, Math.max(10, Math.round(bw * prog)), 10, 5, t.accent);
                        }
                        cv.text(fmtTimeMs(player.posMs), sideX + 24, areaY + 168, 15, '#ffffff', { font: 'bold' });
                        cv.text(fmtTimeMs(player.durationMs), sideX + 24 + bw, areaY + 168, 15, t.dim, { align: 'right', font: 'bold' });

                        var third = Math.floor((bw - 20) / 3);
                        drawInteractiveBtn(cv, t, sideX + 24, areaY + 186, third, 48, '<< -10s', 'p_rew', function () { player.seekDelta(-10000); });
                        drawInteractiveBtn(cv, t, sideX + 24 + third + 10, areaY + 186, third, 48, player.state === 'PAUSED' ? 'RIPRENDI' : 'PAUSA', 'p_pause', function () { player.togglePause(); }, { active: true });
                        drawInteractiveBtn(cv, t, sideX + 24 + (third + 10) * 2, areaY + 186, third, 48, '+10s >>', 'p_fwd', function () { player.seekDelta(10000); });
                    } else {
                        drawInteractiveBtn(cv, t, sideX + 24, areaY + 166, bw, 48, 'Cambia Canale RTSP (' + api.rtspPath + ')', 'live_rtsp', cycleRtspPreset);
                    }

                    drawInteractiveBtn(cv, t, sideX + 24, areaY + 252, bw, 48, 'Schermo Intero (Wide)', 'live_wide', toggleAspectMode);
                    drawInteractiveBtn(cv, t, sideX + 24, areaY + 314, bw, 48, 'Archivio Registrazioni (' + api.clips.length + ')', 'live_arch', function () {
                        activeTab = 1;
                        syncVideoLayer();
                        render();
                    });
                    drawInteractiveBtn(cv, t, sideX + 24, areaY + 382, bw, 54, 'FERMA VIDEO (STOP)', 'live_stop', stopVideo, {
                        primary: true,
                        color: '#e1001a'
                    });
                }
                return;
            }

            // Schermata Standby
            G.panel(cv, t, 24, 46, 940, 460, '70mai A810 — Motore Video GPU su Base RideTube');

            var connected = api.status === 'CONNECTED_WIFI' || api.status === 'CONNECTED_USB';
            var stColor = connected ? '#2fd27a' : (api.status === 'PROBING' ? '#2a8cff' : t.warn);
            var stTitle = connected
                ? ('PRONTO: ' + (api.status === 'CONNECTED_WIFI' ? ('70MAI WI-FI (' + api.ip + ')') : ('ARCHIVIO USB (' + api.clips.length + ' FILE)')))
                : 'COLLEGA WI-FI MGU STORE ALLA 70MAI O INSERISCI USB';

            G.pill(cv, t, 48, 104, 892, 42, stTitle, { color: stColor, size: 18, spacing: 1 });

            cv.text('Motore Video:', 48, 178, 17, t.dim, { font: 'bold' });
            cv.text(trimStr(player.getDecoderSummary(), 56), 210, 178, 18, player.toolConnected ? '#2fd27a' : t.warn, { font: 'bold' });

            cv.text('Wi-Fi Store:', 48, 214, 17, t.dim, { font: 'bold' });
            cv.text(trimStr(api.uplink ? api.uplink.summary : '--', 56), 210, 214, 18, api.uplink && api.uplink.found ? '#2fd27a' : t.dim, { font: 'bold' });

            var detailMsg = actionNotice || player.lastError || player.installError || api.lastError ||
                            ('Trovati ' + api.clips.length + ' file MP4. I video H.264 partono subito in GPU (ytdec); 4K HEVC/RTSP usano il modulo aggiuntivo.');
            cv.roundRect(48, 240, 892, 68, 12, withAlpha('#ffffff', 0.05));
            cv.text(trimStr(detailMsg, 82), 66, 281, 16, (player.lastError || player.installError) ? t.crit : t.text);

            drawInteractiveBtn(cv, t, 48, 330, 434, 62, 'ARCHIVIO VIDEO (' + api.clips.length + ')', 'btn_goto_arch', function () {
                activeTab = 1;
                render();
            }, { primary: api.clips.length > 0, color: '#2a8cff' });

            drawInteractiveBtn(cv, t, 506, 330, 434, 62, 'AVVIA LIVE RTSP', 'btn_start_live', toggleLiveOrStop, {
                primary: api.status === 'CONNECTED_WIFI',
                color: '#2fd27a'
            });

            drawInteractiveBtn(cv, t, 48, 410, 434, 54, 'SCANSIONA WI-FI / USB', 'btn_rescan', triggerScan, {
                active: api.status === 'PROBING'
            });

            if (player.toolConnected && !player.hevcReady) {
                var hevcLbl = player.installing
                    ? ('SCARICAMENTO 4K HEVC: ' + player.installProgress + '%')
                    : 'SCARICA MODULO 4K HEVC / RTSP';
                drawInteractiveBtn(cv, t, 506, 410, 434, 54, hevcLbl, 'btn_hevc_dl', triggerHevcInstall, {
                    active: true,
                    color: '#2fd27a'
                });
            } else {
                drawInteractiveBtn(cv, t, 506, 410, 434, 54, 'STREAM: ' + api.rtspPath, 'btn_cycle_rtsp', cycleRtspPreset);
            }

            // Colonna destra: Stato architettura RideTube
            G.panel(cv, t, 984, 46, 592, 460, 'Stato Componenti MGU');
            var ipModeLabel = (settings.get('cameraIp') || 'auto') === 'auto' ? ('AUTO -> ' + api.ip) : api.ip;
            var infoRows = [
                ['1. STRUMENTO MGU-VIDEODEC', player.toolConnected ? 'Attivo (/run/mgu-videodec/ctl.sock)' : 'Installa da MGU Store e riavvia MGU'],
                ['2. GPU H.264 (YTDEC RIDETUBE)', player.ytdecReady ? 'Pronto in hardware (0 download!)' : 'In attesa del servizio'],
                ['3. SUPPORTO 4K HEVC & RTSP', player.hevcReady ? 'Installato e verificato in cache' : (player.installing ? ('Download ' + player.installProgress + '%...') : 'Auto-download appena c\'e\' Hotspot')],
                ['4. SORGENTE 70MAI / USB', ipModeLabel + '  •  ' + api.clips.length + ' video rilevati']
            ];
            for (var i = 0; i < infoRows.length; i++) {
                var ry = 116 + i * 62;
                cv.text(infoRows[i][0], 1008, ry, 14, t.accent2, { font: 'bold' });
                cv.text(infoRows[i][1], 1008, ry + 24, 17, '#ffffff');
                cv.fillRect(1008, ry + 38, 544, 1, withAlpha(t.tick, 0.22));
            }

            drawInteractiveBtn(cv, t, 1008, 384, 264, 54, 'IP: ' + ((settings.get('cameraIp') || 'auto').toUpperCase()), 'btn_cycle_ip', cycleCameraIp);
            drawInteractiveBtn(cv, t, 1288, 384, 264, 54, 'FORMATO: ' + (settings.get('aspectMode') || '16:9').toUpperCase(), 'btn_aspect_home', toggleAspectMode);

            cv.text('Zero-Copy GPU Video Layer (mgu-render/1 + ytdec)', 1280, 476, 14, '#2fd27a', { align: 'center', font: 'bold' });
        }

        /* ==========================================================================
         * SCHEDA 2: ARCHIVIO VIDEO SD / USB
         * ========================================================================== */
        function drawArchiveTab(cv, t) {
            G.panel(cv, t, 24, 46, 1552, 460, 'Archivio Registrazioni 70mai A810 (Wi-Fi MGU Store & USB)');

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
                cv.text('Nessun file video trovato su ' + api.ip + ' o sulle porte USB.', 800, 272, 23, t.dim, {
                    align: 'center',
                    font: 'bold'
                });
                cv.text(api.lastError || 'Connetti il Wi-Fi di MGU Store alla rete 70mai_A810 (oppure collega la SD via USB) e premi Scansiona Ora.', 800, 316, 18, t.accent2, {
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

                    var meta = clip.source.toUpperCase() + (clip.sizeMb ? ('  |  ' + clip.sizeMb + ' MB') : '') + '  |  RIPRODUCI GPU >';
                    cv.text(meta, 48 + rw - 22, ry + 33, 16, isSel ? '#ffffff' : t.dim, { align: 'right', font: 'bold' });

                    cv.target(48, ry, rw, 54, function () {
                        playClip(clip);
                    }, 'clip_' + (listScrollRow + rowIdx), 12);
                })(visible[i], i);
            }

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
         * SCHEDA 3: DIAGNOSTICA UPLINK MGU STORE & STRUMENTO MGU-VIDEODEC
         * ========================================================================== */
        function drawDiagTab(cv, t) {
            G.panel(cv, t, 24, 46, 1552, 460, 'Diagnostica Uplink MGU Store & Strumento mgu-videodec');

            var rows = [
                ['STRUMENTO MGU-VIDEODEC', player.toolConnected ? 'CONNESSO (/run/mgu-videodec/ctl.sock)' : 'NON CONNESSO (installa strumento e riavvia MGU)'],
                ['DECODER DISPONIBILI', trimStr(player.getDecoderSummary(), 70)],
                ['LEASE WI-FI MGU STORE', trimStr(api.uplink ? api.uplink.summary : 'Non rilevato', 70)],
                ['STATO & PORTE 70MAI', api.status + '   |   ' + api.portsInfo + '   |   IP: ' + api.ip],
                ['ENDPOINT RTSP', api.getLiveRtspUrl()],
                ['ULTIMO MESSAGGIO', trimStr(player.lastError || player.installError || api.devInfo || api.lastError || 'Tutto regolare', 70)]
            ];

            for (var i = 0; i < rows.length; i++) {
                var ry = 116 + i * 52;
                cv.text(rows[i][0], 52, ry, 16, t.dim, { font: 'bold' });
                cv.text(rows[i][1], 1548, ry, 18, '#ffffff', { align: 'right', font: 'bold' });
                if (i < rows.length - 1) cv.fillRect(52, ry + 15, 1496, 1, withAlpha(t.tick, 0.24));
            }

            drawInteractiveBtn(cv, t, 52, 434, 340, 52, 'SCANSIONA UPLINK ORA', 'diag_scan', triggerScan, { primary: true });
            drawInteractiveBtn(cv, t, 412, 434, 360, 52, 'MODALITA IP: ' + (settings.get('cameraIp') || 'auto').toUpperCase(), 'diag_ip', cycleCameraIp);
            drawInteractiveBtn(cv, t, 792, 434, 360, 52, 'CANALE RTSP (' + api.rtspPath + ')', 'diag_rtsp', cycleRtspPreset);
            var hevcBtnTxt = player.hevcReady ? '4K HEVC INSTALLATO OK' : (player.installing ? ('DOWNLOAD ' + player.installProgress + '%') : 'SCARICA MODULO 4K HEVC');
            drawInteractiveBtn(cv, t, 1172, 434, 376, 52, hevcBtnTxt, 'diag_dec', triggerHevcInstall, {
                active: player.hevcReady
            });
        }

        function drawParkedLock(cv, t) {
            cv.fillRect(0, 0, W, H, withAlpha('#000000', 0.9));
            cv.roundRect(360, 110, 880, 300, 20, '#1a0a0a');
            cv.strokeRoundRect(360, 110, 880, 300, 20, 3, t.crit);
            cv.text('SICUREZZA DI GUIDA - VEICOLO IN MOVIMENTO', W / 2, 215, 30, t.crit, { align: 'center', font: 'bold' });
            cv.text('Il flusso video della 70mai A810 e\' in pausa durante la marcia.', W / 2, 270, 22, '#ffffff', { align: 'center' });
            cv.text('Fermati per utilizzare il player o disattiva il blocco da Settings.', W / 2, 316, 18, t.dim, { align: 'center' });
        }

        function render() {
            var moving = isDriving();
            if (moving && (player.state === 'PLAYING' || player.state === 'PAUSED' || player.state === 'STARTING')) {
                stopVideo();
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

        ctx.loop('MAIN', 15, render);
        return render().then(function () {
            log.info('70mai A810 v2.4.0 initialized on RideTube base (mgu-videodec + mgu-render/1 video layer)');
        });
    }
});
