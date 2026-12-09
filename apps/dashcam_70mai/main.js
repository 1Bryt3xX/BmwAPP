'use strict';
/**
 * apps/dashcam_70mai/main.js - Client Nativo 70mai A810 tramite Wi-Fi di MGU Store (v2.2.0, Node 8 stretto).
 *
 * Come comunica con la dashcam in auto:
 *   - Sfrutta direttamente la connessione Wi-Fi gestita da MGU Store ("mgu-uplink" + "mguInternet": true).
 *   - Basta connettere MGU Store (Impostazioni -> Wi-Fi dentro MGU Store) all'hotspot Wi-Fi della 70mai A810!
 *   - Rileva automaticamente il gateway assegnato a MGU Store (es. 192.168.0.1 o 192.72.1.1) oppure legge da USB.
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
var IP_PRESETS = ['auto', '192.168.0.1', '192.72.1.1', '192.168.1.1', '192.168.43.1'];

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
        var player = new VideoPlayer(log, ctx.dataDir);

        var activeTab = 0;
        var filterIdx = 0;
        var listScrollRow = 0;
        var selectedClipId = null;
        var hasVideoFrame = false;
        var actionNotice = null;

        function syncSettings() {
            api.setConfig(
                settings.get('cameraIp') || 'auto',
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
            var cur = api.rtspPath || settings.get('rtspPath') || '/livestream/12';
            var idx = (RTSP_PRESETS.indexOf(cur) + 1) % RTSP_PRESETS.length;
            settings.set('rtspPath', RTSP_PRESETS[idx]);
            if (player.state === 'PLAYING' && player.isLive) {
                hasVideoFrame = false;
                player.play(api.getLiveRtspUrl(), true, 'LIVE RTSP ' + api.ip);
            }
            render();
        }

        function cycleCameraIp() {
            var cur = settings.get('cameraIp') || 'auto';
            var idx = (IP_PRESETS.indexOf(cur) + 1) % IP_PRESETS.length;
            settings.set('cameraIp', IP_PRESETS[idx]);
        }

        function triggerDecoderInstall() {
            if (player.installing) return;
            actionNotice = 'Download decoder statico MGU avviato...';
            render();
            player.installDecoder(function (pct, msg) {
                actionNotice = msg;
                render();
            }).then(function () {
                actionNotice = 'Decoder MGU installato per sempre! Ora puoi collegarti alla 70mai.';
                render();
            }).catch(function (err) {
                actionNotice = 'Errore download: ' + err.message;
                render();
            });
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
            if (api.status === 'CONNECTED_WIFI') return { text: 'UPLINK A810 OK', color: '#2fd27a' };
            if (api.status === 'CONNECTED_USB') return { text: 'USB SD OK', color: '#2a8cff' };
            if (api.status === 'AUTH_REQUIRED') return { text: 'CONFERMA SU CAM', color: '#f5a623' };
            if (api.status === 'PROBING') return { text: 'SCANSIONE...', color: '#2a8cff' };
            return { text: api.uplink && api.uplink.found ? 'WIFI STORE ATTIVO' : 'NO WIFI STORE', color: t.crit };
        }

        /* ==========================================================================
         * SCHEDA 1: LIVE & PLAYER (1600x520 via MGU Store Wi-Fi Uplink)
         * ========================================================================== */
        function drawLiveTab(cv, t) {
            var isStreaming = hasVideoFrame && (player.state === 'PLAYING' || player.state === 'STARTING');

            if (isStreaming) {
                var aspect = settings.get('aspectMode') || '16:9';
                var areaX = 24, areaY = 44, areaW = 1552, areaH = 464;

                if (aspect === 'wide') {
                    cv.image(IMG_ID, areaX, areaY, areaW, areaH);
                    cv.roundRect(40, 56, 260, 40, 20, withAlpha('#000000', 0.72));
                    cv.circle(62, 76, 6, '#ef4444');
                    cv.text(trimStr(player.sourceLabel, 18) + ' (' + player.fps + ' fps)', 78, 82, 15, '#ffffff', { font: 'bold' });

                    drawInteractiveBtn(cv, t, 1210, 56, 170, 40, '16:9 Originale', 'vid_aspect', toggleAspectMode, { active: true });
                    drawInteractiveBtn(cv, t, 1392, 56, 168, 40, 'STOP VIDEO', 'vid_stop', toggleLiveOrStop, { primary: true, color: '#e1001a' });
                } else {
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

            // Schermata Standby / Ponte Uplink MGU Store
            G.panel(cv, t, 24, 46, 940, 460, 'Connessione 70mai via MGU Store Wi-Fi');

            var connected = api.status === 'CONNECTED_WIFI' || api.status === 'CONNECTED_USB';
            var stColor = connected ? '#2fd27a' : (api.status === 'PROBING' ? '#2a8cff' : t.warn);
            var stTitle = player.state === 'STARTING'
                ? 'AVVIO STREAMING VIDEO IN CORSO...'
                : (connected ? '70MAI CONNESSA TRAMITE MGU STORE (' + api.ip + ')' : 'COLLEGA IL WI-FI DI MGU STORE ALLA 70MAI');

            G.pill(cv, t, 48, 104, 892, 42, stTitle, { color: stColor, size: 18, spacing: 1 });

            cv.text('Wi-Fi MGU Store:', 48, 180, 17, t.dim, { font: 'bold' });
            cv.text(trimStr(api.uplink ? api.uplink.summary : '--', 54), 230, 180, 19, api.uplink && api.uplink.found ? '#2fd27a' : t.warn, { font: 'bold' });

            cv.text('Endpoint RTSP:', 48, 216, 17, t.dim, { font: 'bold' });
            cv.text(api.getLiveRtspUrl() + '  (' + api.portsInfo + ')', 230, 216, 17, t.accent2, { font: 'bold' });

            var detailMsg = player.installMsg || player.lastError || api.lastError || ('Trovati ' + api.clips.length + ' video sulla scheda SD/USB.');
            cv.roundRect(48, 242, 892, 66, 12, withAlpha('#ffffff', 0.05));
            cv.text(trimStr(detailMsg, 78), 66, 282, 17, player.state === 'ERROR' ? t.crit : (player.installing ? '#2fd27a' : t.text));

            if (player.needsDecoderInstall() || player.installing) {
                var dlLabel = player.installing
                    ? ('SCARICAMENTO DECODER: ' + player.installProgress + '%...')
                    : 'INSTALLA DECODER MGU (1 VOLTA)';
                drawInteractiveBtn(cv, t, 48, 332, 434, 62, dlLabel, 'btn_dl_dec', triggerDecoderInstall, {
                    primary: true,
                    color: '#2fd27a'
                });
            } else {
                drawInteractiveBtn(cv, t, 48, 332, 434, 62, 'AVVIA LIVE RTSP', 'btn_start_live', toggleLiveOrStop, {
                    primary: true,
                    color: '#2a8cff'
                });
            }
            drawInteractiveBtn(cv, t, 506, 332, 434, 62, 'SCANSIONA WI-FI STORE / USB', 'btn_rescan', triggerScan, {
                active: api.status === 'PROBING'
            });

            drawInteractiveBtn(cv, t, 48, 412, 434, 54, 'ARCHIVIO VIDEO (' + api.clips.length + ')', 'btn_goto_arch', function () {
                activeTab = 1;
                render();
            });
            drawInteractiveBtn(cv, t, 506, 412, 434, 54, 'STREAM: ' + api.rtspPath, 'btn_cycle_rtsp', cycleRtspPreset);

            // Colonna destra: Istruzioni uso tramite MGU Store Uplink
            G.panel(cv, t, 984, 46, 592, 460, 'Come collegarla da MGU Store');
            var ipModeLabel = (settings.get('cameraIp') || 'auto') === 'auto' ? ('AUTO -> ' + api.ip) : api.ip;
            var infoRows = [
                ['1. ACCENDI HOTSPOT 70MAI', 'Attiva il Wi-Fi sulla dashcam 70mai A810 (2.4 GHz)'],
                ['2. WI-FI DI MGU STORE', 'In MGU Store -> Impostazioni -> Wi-Fi scegli 70mai_A810'],
                ['3. GATEWAY RILEVATO', ipModeLabel + '  |  ' + api.clips.length + ' file trovati'],
                ['4. ALTERNATIVA USB', 'Oppure inserisci la MicroSD in un lettore USB in auto']
            ];
            for (var i = 0; i < infoRows.length; i++) {
                var ry = 118 + i * 62;
                cv.text(infoRows[i][0], 1008, ry, 15, t.accent2, { font: 'bold' });
                cv.text(infoRows[i][1], 1008, ry + 24, 17, '#ffffff');
                cv.fillRect(1008, ry + 38, 544, 1, withAlpha(t.tick, 0.22));
            }

            drawInteractiveBtn(cv, t, 1008, 384, 264, 54, 'IP: ' + ((settings.get('cameraIp') || 'auto').toUpperCase()), 'btn_cycle_ip', cycleCameraIp);
            drawInteractiveBtn(cv, t, 1288, 384, 264, 54, 'FORMATO: ' + (settings.get('aspectMode') || '16:9').toUpperCase(), 'btn_aspect_home', toggleAspectMode);

            cv.text('Permesso mguInternet attivo: comunica direttamente col Wi-Fi MGU Store', 1280, 476, 14, '#2fd27a', { align: 'center', font: 'bold' });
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

                    var meta = clip.source.toUpperCase() + (clip.sizeMb ? ('  |  ' + clip.sizeMb + ' MB') : '') + '  |  RIPRODUCI >';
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
         * SCHEDA 3: DIAGNOSTICA UPLINK MGU STORE & PORTE 70MAI
         * ========================================================================== */
        function drawDiagTab(cv, t) {
            G.panel(cv, t, 24, 46, 1552, 460, 'Diagnostica Uplink Wi-Fi MGU Store <-> 70mai A810');

            var rows = [
                ['UPLINK MGU STORE', trimStr(api.uplink ? api.uplink.summary : 'Non rilevato', 68)],
                ['STATO & PORTE TCP', api.status + '   |   ' + api.portsInfo],
                ['GATEWAY / IP TARGET', 'Modalita\': ' + (settings.get('cameraIp') || 'auto').toUpperCase() + '  ->  IP attivo: ' + api.ip],
                ['ENDPOINT RTSP', api.getLiveRtspUrl()],
                ['RISPOSTA HTTP 70MAI', trimStr(api.devInfo || api.lastError || 'Nessuna risposta HTTP', 68)],
                ['DECODER VIDEO MGU', trimStr(player.getDecoderSummary() + ' (' + player.w + 'x' + player.h + ')', 68)]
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
            drawInteractiveBtn(cv, t, 1172, 434, 376, 52, player.installing ? ('DOWNLOAD ' + player.installProgress + '%') : 'INSTALLA DECODER MGU', 'diag_dec', triggerDecoderInstall, {
                active: !player.needsDecoderInstall()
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
            log.info('70mai A810 v2.2.0 initialized (MGU Store mgu-uplink + mguInternet enabled)');
        });
    }
});
