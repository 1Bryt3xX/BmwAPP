'use strict';
/**
 * AirConsole v2.0 - Fullscreen In-Car Multiplayer Gaming for BMW iDrive 7.
 *
 * Official-style architecture ("chrome": false):
 *   - Uses the entire 1920 x 720 BMW display without tabs or bottom bars
 *   - Shared game board on the car screen + PRIVATE cards/buttons on each passenger's smartphone
 *   - Real ISO/IEC 18004 scannable QR code + 6-digit PIN + Wi-Fi server on port 8088
 *   - Parked-only safety lock (auto-pauses above 3 km/h)
 */

const mgu = require('./kit/mgu');
const { withAlpha } = require('./kit/canvas');
const { Recorder } = require('./kit/record');
const G = require('./kit/gauges');
const Parked = require('./kit/parked');
const { PhoneServer } = require('./phone_server');
const { AirConsoleGames, CATALOG } = require('./games');

const W = 1600, H = 520;

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;

        /* ---------- Automotive Safety: Parked Only ---------- */
        const parked = Parked.watch(ctx, log);
        const isDriving = () => settings.get('parkedOnly') !== false && parked.moving();
        const aiEnabled = () => settings.get('aiOpponents') !== false;

        /* ---------- Subsystems ---------- */
        const phones = new PhoneServer(ctx, log);
        phones.maxPlayers = Number(settings.get('maxPlayers')) || 4;

        const games = new AirConsoleGames(phones, log);
        phones.getClientState = (playerId) => games.getPhoneState(playerId);
        phones.onAction = (slot, action) => games.handlePhoneAction(slot, action, aiEnabled());
        phones.start();

        let lastPos = null;
        let lastMoving = false;
        let lastPush = 0;

        /* ---------- BMW iDrive Controller (FrontCCU + mgu-inputgate) ---------- */
        function handleCcu(v) {
            if (!v) return;
            const pos = v.frontRotaryEncoderOperation;
            if (typeof pos === 'number' && pos !== 65535) {
                if (lastPos !== null) {
                    const d = ((pos - lastPos + 32768) & 0xffff) - 32768;
                    if (Math.abs(d) <= 64 && d !== 0) {
                        if (games.mode === 'lobby') {
                            if (d > 0) games.nextGame(); else games.prevGame();
                        } else if (games.activeGameId === 'drift' || games.activeGameId === 'pong') {
                            phones.pulseIdriveInput(d > 0 ? 'right' : 'left');
                        }
                    }
                }
                lastPos = pos;
            }

            const defl = v.frontRotaryEncoderDeflection;
            if (defl === 1 || defl === 2 || defl === 'NORD_KURZ_GEDRUECKT') phones.pulseIdriveInput('up');
            else if (defl === 7 || defl === 8 || defl === 'SUED_KURZ_GEDRUECKT') phones.pulseIdriveInput('down');
            else if (defl === 4 || defl === 5 || defl === 'OST_KURZ_GEDRUECKT') phones.pulseIdriveInput('right');
            else if (defl === 10 || defl === 11 || defl === 'WEST_KURZ_GEDRUECKT') {
                if (games.mode === 'game') games.toLobby();
                else phones.pulseIdriveInput('left');
            }

            const push = v.frontRotaryEncoderPushButton;
            const pushed = push === 1 || push === 2 || push === 'DREHGEBER_KURZ_GEDRUECKT';
            if (pushed && Date.now() - lastPush > 280) {
                lastPush = Date.now();
                if (games.mode === 'lobby') {
                    games.launchSelected(aiEnabled());
                } else if (games.activeGameId === 'uno') {
                    // Quick assist for P1 if playing via iDrive knob
                    const idx = games.uno.hands[0].findIndex((c) => games.unoCanPlay(c));
                    if (idx >= 0) games.unoPlayCard(0, idx, 'red');
                    else games.unoPlayerDraw(0);
                } else if (games.activeGameId === 'quiz') {
                    games.quizSubmit(0, 0);
                } else {
                    phones.pulseIdriveInput('a');
                }
            }
        }

        let ccuT = 0;
        if (ctx.controller && ctx.controller.onInput) {
            ctx.controller.onInput((v) => { ccuT = Date.now(); handleCcu(v); });
        }
        if (ctx.signals && typeof ctx.signals.watch === 'function') {
            ctx.signals.watch('de.bmw.infotainment.controlelements.FrontCCU', '1', {
                statusRotaryEncoderState: (v) => { if (Date.now() - ccuT > 1000) handleCcu(v); },
            }, log).catch(() => { /* optional in preview */ });
        }

        /* ---------- Bar Buttons (fallback / touch strip) ---------- */
        ui.onClick('BTN_ACTION', () => {
            if (games.mode === 'lobby') games.launchSelected(aiEnabled());
            else games.launchSelected(aiEnabled());
            return render();
        });
        ui.onClick('BTN_NEXT', () => {
            games.nextGame();
            return render();
        });
        ui.onClick('BTN_BOT', () => {
            phones.toggleBotPlayer();
            return render();
        });
        ui.onClick('BTN_LOBBY', () => {
            if (games.mode === 'game') games.toLobby();
            else phones.nextNetwork();
            return render();
        });

        /* ---------- Draw Fullscreen Scene (scales cleanly to 1920x720 or 1600x520) ---------- */
        function drawLobby(r, rw, rh, t) {
            const sx = rw / 1920, sy = rh / 720;
            const X = (v) => v * sx, Y = (v) => v * sy;

            r.fillRect(0, 0, rw, rh, '#080c14');

            // Top Brand Header inside fullscreen
            const stripes = ['#41b6ff', '#1652c7', '#e1001a'];
            stripes.forEach((c, i) => r.fillRect(X(48 + i * 38), Y(26), X(34), Y(6), c));
            r.text('AIRCONSOLE BMW', X(176), Y(44), Y(32), '#ffffff', { font: 'bold' });
            r.text('Schermo condiviso su BMW + Carte e Comandi PRIVATI sugli smartphone', X(48), Y(76), Y(20), t.dim);

            G.pill(r, t, X(1420), Y(24), X(220), Y(38), phones.getConnectedCount() + ' / ' + phones.maxPlayers + ' GIOCATORI', {
                color: '#2fd27a', size: Y(17), spacing: 1,
            });
            G.pill(r, t, X(1660), Y(24), X(212), Y(38), 'PIN: ' + phones.pin, {
                color: '#2a8cff', size: Y(18), spacing: 1.5,
            });

            // Left Column: Real Scannable QR Code + PIN + Player Slots
            r.roundRect(X(48), Y(100), X(740), Y(584), X(20), withAlpha('#b4bccc', 0.06));
            r.strokeRoundRect(X(48), Y(100), X(740), Y(584), X(20), 2, withAlpha('#ffffff', 0.14));

            // Real QR Code Matrix with white quiet zone
            const qr = phones.qrMatrix;
            const qrN = qr.length;
            const cell = Math.floor(Math.min(X(260), Y(260)) / qrN);
            const qrW = qrN * cell;
            const qx = X(80), qy = Y(126);
            r.roundRect(qx - 12, qy - 12, qrW + 24, qrW + 24, X(12), '#ffffff');
            for (let row = 0; row < qrN; row++) {
                for (let col = 0; col < qrN; col++) {
                    if (qr[row][col]) {
                        r.fillRect(qx + col * cell, qy + row * cell, cell, cell, '#000000');
                    }
                }
            }

            // Pairing Details beside QR
            const ix = qx + qrW + X(34);
            r.text('SCANSIONA QR COL TELEFONO', ix, Y(150), Y(20), t.accent2, { font: 'bold' });
            r.text('Oppure apri nel browser:', ix, Y(184), Y(18), t.dim);
            r.text('http://' + phones.hostIp + ':' + phones.port, ix, Y(216), Y(23), '#ffffff', { font: 'bold' });

            r.text('CODICE STANZA:', ix, Y(266), Y(17), t.dim, { font: 'bold' });
            r.roundRect(ix, Y(278), X(320), Y(64), X(12), withAlpha('#2a8cff', 0.18));
            r.strokeRoundRect(ix, Y(278), X(320), Y(64), X(12), 2, '#2a8cff');
            r.text(phones.pin.slice(0, 3) + ' ' + phones.pin.slice(3), ix + X(160), Y(324), Y(40), '#ffffff', { align: 'center', font: 'num' });

            const srvTxt = (phones.listening ? 'Server attivo :8088' : 'Server in avvio :8088') + '  -  rete: ' + phones.hostIface + (phones.ips.length > 1 ? ' (' + phones.ips.length + ' reti, tasto "Cambia rete")' : '');
            r.text(srvTxt, ix, Y(372), Y(16), phones.listening ? '#2fd27a' : t.dim);

            // 4 Player Slots below QR
            for (let i = 0; i < 4; i++) {
                const p = phones.players[i];
                const col = i % 2, row = Math.floor(i / 2);
                const px = X(76 + col * 346), py = Y(412 + row * 124), pw = X(328), ph = Y(108);
                r.roundRect(px, py, pw, ph, X(14), withAlpha(p.connected ? p.color : t.dim, p.connected ? 0.16 : 0.05));
                r.strokeRoundRect(px, py, pw, ph, X(14), 2, p.connected ? p.color : withAlpha(t.dim, 0.25));

                r.circle(px + X(42), py + ph / 2, X(24), p.connected ? p.color : withAlpha(t.dim, 0.25));
                r.text('P' + (i + 1), px + X(42), py + ph / 2 + Y(8), Y(20), '#ffffff', { align: 'center', font: 'bold' });
                r.text(p.name, px + X(80), py + Y(44), Y(22), p.connected ? '#ffffff' : t.dim, { font: 'bold' });
                const sub = p.source === 'wifi' ? 'Smartphone Wi-Fi' : p.source === 'bot' ? 'Bot CPU' : p.source === 'idrive' ? 'Manopola iDrive' : 'In attesa di QR...';
                r.text(sub, px + X(80), py + Y(76), Y(16), t.dim);
            }

            // Right Column: Fullscreen Game Selector
            r.roundRect(X(812), Y(100), X(1060), Y(584), X(20), withAlpha('#b4bccc', 0.06));
            r.strokeRoundRect(X(812), Y(100), X(1060), Y(584), X(20), 2, withAlpha('#ffffff', 0.14));
            r.text('SCEGLI IL GIOCO (A SCHERMO INTERO)', X(844), Y(146), Y(26), '#ffffff', { font: 'bold' });

            CATALOG.forEach((g, idx) => {
                const gy = Y(170 + idx * 114);
                const sel = idx === games.selectedIndex;
                r.roundRect(X(844), gy, X(996), Y(98), X(14), withAlpha(g.accent, sel ? 0.22 : 0.05));
                r.strokeRoundRect(X(844), gy, X(996), Y(98), X(14), sel ? 3 : 1.5, sel ? g.accent : withAlpha(t.dim, 0.22));

                r.roundRect(X(864), gy + Y(18), X(170), Y(62), X(10), withAlpha(g.accent, 0.3));
                r.text(g.tag, X(949), gy + Y(56), Y(16), '#ffffff', { align: 'center', font: 'bold' });

                r.text(g.title, X(1056), gy + Y(42), Y(28), '#ffffff', { font: 'bold' });
                r.text(g.desc + ' ' + g.desc2, X(1056), gy + Y(74), Y(18), t.dim);
            });

            r.text('Ruota manopola iDrive per scegliere  |  Premi per avviare  |  Oppure avvia direttamente dal tuo smartphone!', X(1342), Y(658), Y(18), t.dim, { align: 'center' });
        }

        function drawSafetyLock(r, rw, rh, t) {
            const sx = rw / 1920, sy = rh / 720;
            const X = (v) => v * sx, Y = (v) => v * sy;
            r.fillRect(0, 0, rw, rh, withAlpha('#000000', 0.9));
            r.roundRect(X(460), Y(180), X(1000), Y(360), X(24), '#1a0a0a');
            r.strokeRoundRect(X(460), Y(180), X(1000), Y(360), X(24), 4, t.crit);
            r.circle(X(960), Y(266), X(40), t.crit);
            r.text('!', X(960), Y(282), Y(48), '#ffffff', { align: 'center', font: 'bold' });
            r.text('PARKED ONLY - SICUREZZA ATTIVA', X(960), Y(360), Y(34), t.crit, { align: 'center', font: 'bold' });
            r.text('AirConsole e\' in pausa mentre la BMW e\' in movimento.', X(960), Y(416), Y(26), t.text, { align: 'center' });
            r.text('Fermati e inserisci la marcia P per riprendere.', X(960), Y(460), Y(22), t.dim, { align: 'center' });
        }

        function drawScene(r, rw, rh, t, moving) {
            if (games.mode === 'lobby') drawLobby(r, rw, rh, t);
            else games.drawActiveArena(r, rw, rh, t, aiEnabled());
            if (moving) drawSafetyLock(r, rw, rh, t);
        }

        /* ---------- Master Render ---------- */
        let sr = null;
        async function render() {
            const moving = isDriving();
            if (moving !== lastMoving) {
                lastMoving = moving;
                if (moving) log.warn('AirConsole paused: car moving');
            }
            if (!moving) games.tick(aiEnabled());

            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear('#080c14');
            const pl = cv.place;

            if (pl && pl.full) {
                // Real car GPU renderer: draw true native 1920x720 fullscreen
                if (!sr || sr.w !== pl.w || sr.h !== pl.h) sr = new Recorder(pl.w, pl.h);
                sr.reset();
                drawScene(sr, pl.w, pl.h, t, moving);
                cv.xf(1, 0, 0).append(sr).xf();
            } else {
                // Software fallback / PC preview
                drawScene(cv, W, H, t, moving);
            }

            if (ctx.controller) ctx.controller.grab(games.mode === 'game' && !moving);
            await ui.image('MAIN_GFX', cv);
        }

        ctx.loop('MAIN', 30, render);
        render().then(() => log.info('AirConsole v2.0 fullscreen initialized')).catch((e) => log.error('AirConsole render: ' + e.message));
    },
});
