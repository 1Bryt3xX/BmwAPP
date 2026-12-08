'use strict';
/**
 * games.js - AirConsole Official-Style Fullscreen Games (1920x720 coordinate space).
 *
 * Games:
 *   1. uno   - UNO! BMW Party: shared table on car screen, PRIVATE hands on each smartphone!
 *   2. quiz  - BMW Trivia Quiz: shared question on car screen, PRIVATE A/B/C/D buttons on phones!
 *   3. drift - M-Drift Arena: full-bleed 4-player neon racing arena.
 *   4. pong  - Neon Pong Duel: full-bleed 1v1 arcade duel.
 */
const { withAlpha } = require('./kit/canvas');
const G = require('./kit/gauges');

const CATALOG = [
    {
        id: 'uno',
        title: 'UNO! BMW Party',
        genre: 'Carte Private - 2-4 Giocatori',
        desc: 'Le tue carte appaiono SOLO sul tuo telefono!',
        desc2: 'Sullo schermo BMW vedi il tavolo comune e gli scarti.',
        accent: '#e1001a',
        tag: 'CARTE PRIVATE',
    },
    {
        id: 'quiz',
        title: 'BMW Trivia Quiz',
        genre: 'Quiz Party - 1-4 Giocatori',
        desc: 'Domande su motori, BMW M e cultura generale.',
        desc2: 'Ogni passeggero risponde in segreto dal proprio telefono.',
        accent: '#2a8cff',
        tag: 'QUIZ SHOW',
    },
    {
        id: 'drift',
        title: 'M-Drift Arena',
        genre: 'Racing - 1-4 Giocatori',
        desc: 'Circuito neon a schermo intero: raccogli le sfere M',
        desc2: 'e attiva il Turbo Boost per battere i passeggeri.',
        accent: '#2fd27a',
        tag: '60 FPS ARCADE',
    },
    {
        id: 'pong',
        title: 'Neon Pong Duel',
        genre: 'Arcade Sport - 1v1 / Bot',
        desc: 'Sfida arcade ultraveloce a schermo intero BMW.',
        desc2: 'Controlla la racchetta da smartphone o rotella iDrive.',
        accent: '#f5a623',
        tag: '1V1 DUELLO',
    },
];

const UNO_COLORS = {
    red: '#d61c2e',
    blue: '#1668db',
    green: '#1e9e54',
    yellow: '#e09a09',
    wild: '#232b38',
};
const UNO_COLOR_NAMES = { red: 'ROSSO', blue: 'BLU', green: 'VERDE', yellow: 'GIALLO' };

const QUIZ_BANK = [
    { q: 'Qual e il significato storico della sigla BMW?', opts: ['Bayerische Motoren Werke', 'Berliner Motor Wagen', 'Bavarian Mobility Works', 'Baden Motorsport Werk'], ans: 0 },
    { q: 'Come si chiama il celebre cambio automatico a 8 marce montato su molte BMW?', opts: ['DSG7', 'ZF 8HP', 'PDK8', 'Tiptronic 8'], ans: 1 },
    { q: 'Quali sono i tre colori della striscia BMW M Motorsport?', opts: ['Verde, Bianco, Rosso', 'Azzurro, Blu scuro, Rosso', 'Giallo, Blu, Nero', 'Rosso, Bianco, Nero'], ans: 1 },
    { q: 'Qual e la trazione integrale intelligente sviluppata da BMW?', opts: ['Quattro', '4Matic', 'xDrive', 'AllGrip'], ans: 2 },
    { q: 'In quale citta tedesca ha sede il museo e il quartier generale BMW ("4 Cilindri")?', opts: ['Stoccarda', 'Monaco di Baviera', 'Francoforte', 'Berlino'], ans: 1 },
    { q: 'Quale architettura motore e diventata un simbolo iconico della tradizione BMW?', opts: ['V4 trasversale', '6 cilindri in linea', 'Boxer 3 cilindri', 'W12 aspirato'], ans: 1 },
    { q: 'Quanti giri impiega un motore a 6000 RPM in un solo secondo?', opts: ['60 giri', '100 giri', '600 giri', '120 giri'], ans: 1 },
    { q: 'Quale casa automobilistica ha collaborato con BMW sul telaio/motore della Supra Mk5?', opts: ['Nissan', 'Honda', 'Toyota', 'Mazda'], ans: 2 },
    { q: 'Quale sistema audio top di gamma BMW usa tweeter in diamante?', opts: ['Bang & Olufsen Base', 'Bowers & Wilkins Diamond', 'Bose Performance', 'Beats Studio'], ans: 1 },
    { q: 'Che cosa indica la sigla "CS" nei modelli BMW M piu estremi?', opts: ['City Sport', 'Competition Sport', 'Carbon Series', 'Club Sedan'], ans: 1 },
    { q: 'Quale circuito tedesco ospita il celebre "Inferno Verde" dove si testano le BMW M?', opts: ['Hockenheimring', 'Nurburgring Nordschleife', 'Monza', 'Spa-Francorchamps'], ans: 1 },
    { q: 'Quale pilota italiano vinse con BMW nella storia del turismo / GT?', opts: ['Alex Zanardi', 'Valentino Rossi', 'Entrambi (Zanardi e Rossi)', 'Nessuno dei due'], ans: 2 },
];

function makeUnoDeck() {
    const colors = ['red', 'blue', 'green', 'yellow'];
    const deck = [];
    for (const c of colors) {
        deck.push({ color: c, value: '0', label: '0' });
        for (let n = 1; n <= 9; n++) {
            deck.push({ color: c, value: String(n), label: String(n) });
            deck.push({ color: c, value: String(n), label: String(n) });
        }
        for (let k = 0; k < 2; k++) {
            deck.push({ color: c, value: 'skip', label: 'STOP' });
            deck.push({ color: c, value: 'rev', label: 'GIRO' });
            deck.push({ color: c, value: '+2', label: '+2' });
        }
    }
    for (let k = 0; k < 4; k++) {
        deck.push({ color: 'wild', value: 'wild', label: 'JOLLY' });
        deck.push({ color: 'wild', value: '+4', label: '+4' });
    }
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = deck[i]; deck[i] = deck[j]; deck[j] = tmp;
    }
    return deck;
}

class AirConsoleGames {
    constructor(phoneServer, log) {
        this.phones = phoneServer;
        this.log = log;
        this.selectedIndex = 0;
        this.mode = 'lobby'; // 'lobby' | 'game'
        this.activeGameId = 'uno';
        this.lastTick = Date.now();

        this.resetUno();
        this.resetQuiz();
        this.resetDrift();
        this.resetPong();
    }

    getCatalog() { return CATALOG; }
    getSelectedGame() { return CATALOG[this.selectedIndex] || CATALOG[0]; }
    nextGame() { this.selectedIndex = (this.selectedIndex + 1) % CATALOG.length; }
    prevGame() { this.selectedIndex = (this.selectedIndex - 1 + CATALOG.length) % CATALOG.length; }

    launchSelected(aiEnabled) {
        const g = this.getSelectedGame();
        this.activeGameId = g.id;
        this.mode = 'game';
        this.lastTick = Date.now();
        // Ensure at least 2 players in UNO / Drift when bots enabled
        if (aiEnabled && this.phones.getConnectedCount() < 2) {
            this.phones.toggleBotPlayer();
        }
        if (g.id === 'uno') this.resetUno();
        else if (g.id === 'quiz') this.resetQuiz();
        else if (g.id === 'drift') this.resetDrift();
        else if (g.id === 'pong') this.resetPong();
        if (this.log) this.log.info('AirConsole launched: ' + g.title);
    }

    toLobby() {
        this.mode = 'lobby';
    }

    /* ---------------- 1. UNO! BMW Party ---------------- */
    resetUno() {
        const deck = makeUnoDeck();
        const hands = [[], [], [], []];
        for (let s = 0; s < 4; s++) {
            for (let k = 0; k < 7; k++) hands[s].push(deck.pop());
        }
        let first = deck.pop();
        while (first.color === 'wild') {
            deck.unshift(first);
            first = deck.pop();
        }
        this.uno = {
            deck,
            discard: [first],
            hands,
            activeColor: first.color,
            turn: 0,
            dir: 1,
            winner: null,
            banner: 'Partita iniziata! Tocca a P1',
            botTimer: 0,
            unoCalled: [false, false, false, false],
        };
    }

    unoActiveSlots() {
        const list = [];
        for (let i = 0; i < this.phones.maxPlayers; i++) {
            if (this.phones.players[i].connected) list.push(i);
        }
        return list.length >= 2 ? list : [0, 1];
    }

    unoAdvance(steps) {
        const slots = this.unoActiveSlots();
        const idx = Math.max(0, slots.indexOf(this.uno.turn));
        const n = slots.length;
        const nextIdx = ((idx + steps * this.uno.dir) % n + n) % n;
        this.uno.turn = slots[nextIdx];
    }

    unoDrawCards(slot, count) {
        const u = this.uno;
        for (let i = 0; i < count; i++) {
            if (u.deck.length === 0 && u.discard.length > 1) {
                const top = u.discard.pop();
                u.deck = u.discard.splice(0);
                for (let k = u.deck.length - 1; k > 0; k--) {
                    const j = Math.floor(Math.random() * (k + 1));
                    const tmp = u.deck[k]; u.deck[k] = u.deck[j]; u.deck[j] = tmp;
                }
                u.discard = [top];
            }
            if (u.deck.length > 0) u.hands[slot].push(u.deck.pop());
        }
        u.unoCalled[slot] = false;
    }

    unoCanPlay(card) {
        const u = this.uno;
        const top = u.discard[u.discard.length - 1];
        return card.color === 'wild' || card.color === u.activeColor || card.value === top.value;
    }

    unoPlayCard(slot, cardIdx, chosenColor) {
        const u = this.uno;
        if (u.winner !== null || u.turn !== slot) return false;
        const hand = u.hands[slot];
        const card = hand[cardIdx];
        if (!card || !this.unoCanPlay(card)) return false;

        hand.splice(cardIdx, 1);
        u.discard.push(card);
        u.activeColor = card.color === 'wild' ? (UNO_COLORS[chosenColor] ? chosenColor : 'red') : card.color;

        const pName = this.phones.players[slot].name || ('P' + (slot + 1));
        if (hand.length === 0) {
            u.winner = slot;
            u.banner = pName + ' ha vinto la partita!';
            return true;
        }

        let step = 1;
        if (card.value === 'rev') {
            if (this.unoActiveSlots().length === 2) step = 2;
            else u.dir = -u.dir;
            u.banner = pName + ' inverte il giro!';
        } else if (card.value === 'skip') {
            step = 2;
            u.banner = pName + ' salta il turno successivo!';
        } else if (card.value === '+2') {
            this.unoAdvance(1);
            const victim = this.uno.turn;
            this.unoDrawCards(victim, 2);
            u.banner = pName + ' lancia +2! ' + (this.phones.players[victim].name || 'P' + (victim + 1)) + ' pesca 2 carte';
            step = 1;
        } else if (card.value === '+4') {
            this.unoAdvance(1);
            const victim = this.uno.turn;
            this.unoDrawCards(victim, 4);
            u.banner = pName + ' lancia +4 (' + UNO_COLOR_NAMES[u.activeColor] + ')!';
            step = 1;
        } else if (card.value === 'wild') {
            u.banner = pName + ' sceglie ' + UNO_COLOR_NAMES[u.activeColor];
        } else {
            u.banner = pName + ' gioca ' + card.label + ' ' + UNO_COLOR_NAMES[u.activeColor];
        }

        this.unoAdvance(step);
        u.botTimer = 0;
        return true;
    }

    unoPlayerDraw(slot) {
        const u = this.uno;
        if (u.winner !== null || u.turn !== slot) return;
        this.unoDrawCards(slot, 1);
        const pName = this.phones.players[slot].name || ('P' + (slot + 1));
        u.banner = pName + ' pesca una carta';
        this.unoAdvance(1);
        u.botTimer = 0;
    }

    updateUno(dt) {
        const u = this.uno;
        if (u.winner !== null) return;
        const curPlayer = this.phones.players[u.turn];
        if (!curPlayer.connected || curPlayer.source === 'bot') {
            u.botTimer += dt;
            if (u.botTimer >= 1.2) {
                const hand = u.hands[u.turn];
                const playableIdx = hand.findIndex((c) => this.unoCanPlay(c));
                if (playableIdx >= 0) {
                    const colors = ['red', 'blue', 'green', 'yellow'];
                    const pick = colors[Math.floor(Math.random() * 4)];
                    this.unoPlayCard(u.turn, playableIdx, pick);
                } else {
                    this.unoPlayerDraw(u.turn);
                }
            }
        }
    }

    drawUno(r, rw, rh, t) {
        const sx = rw / 1920, sy = rh / 720;
        const X = (v) => v * sx, Y = (v) => v * sy;
        const u = this.uno;
        const slots = this.unoActiveSlots();

        // Fullscreen felt table background
        r.fillRect(0, 0, rw, rh, '#0b1612');
        r.roundRect(X(40), Y(36), X(1840), Y(648), X(40), '#0f241b');
        r.strokeRoundRect(X(40), Y(36), X(1840), Y(648), X(40), 4, withAlpha('#2fd27a', 0.3));

        // Active color glow aura around center discard pile
        const colHex = UNO_COLORS[u.activeColor] || '#2a8cff';
        r.circle(X(1070), Y(345), X(170), withAlpha(colHex, 0.16));

        // Draw Deck (left of center)
        const dx = X(770), dy = Y(225), cw = X(160), ch = Y(240);
        r.roundRect(dx, dy, cw, ch, X(18), '#18202c');
        r.strokeRoundRect(dx, dy, cw, ch, X(18), 3, '#ffffff');
        r.roundRect(dx + X(14), dy + Y(18), cw - X(28), ch - Y(36), X(12), '#c9182b');
        r.text('UNO', dx + cw / 2, dy + ch / 2 + Y(12), Y(36), '#f5a623', { align: 'center', font: 'bold' });
        r.text('MAZZO (' + u.deck.length + ')', dx + cw / 2, dy + ch + Y(32), Y(20), t.dim, { align: 'center', font: 'bold' });

        // Top Discard Card (center-right)
        const top = u.discard[u.discard.length - 1];
        const sxCard = X(990), syCard = Y(225);
        r.roundRect(sxCard, syCard, cw, ch, X(18), UNO_COLORS[top.color] || '#232b38');
        r.strokeRoundRect(sxCard, syCard, cw, ch, X(18), 4, '#ffffff');
        r.circle(sxCard + cw / 2, syCard + ch / 2, X(58), withAlpha('#ffffff', 0.18));
        r.text(top.label, sxCard + cw / 2, syCard + ch / 2 + Y(20), top.label.length > 2 ? Y(36) : Y(64), '#ffffff', { align: 'center', font: 'bold' });
        r.text('COLORE: ' + UNO_COLOR_NAMES[u.activeColor], sxCard + cw / 2, syCard + ch + Y(32), Y(20), colHex, { align: 'center', font: 'bold' });

        // Direction & Turn Banner at Top
        const dirText = u.dir === 1 ? 'GIRO ORARIO >>' : '<< GIRO ANTIORARIO';
        r.text('UNO! BMW PARTY', X(960), Y(94), Y(36), '#ffffff', { align: 'center', font: 'bold' });
        r.text(u.banner + '   |   ' + dirText, X(960), Y(138), Y(24), t.accent2, { align: 'center', font: 'bold' });

        // Player Seats (NO private cards shown on car display - only face-down backs + count!)
        const seatCoords = [
            { x: X(110), y: Y(110) },
            { x: X(1450), y: Y(110) },
            { x: X(110), y: Y(440) },
            { x: X(1450), y: Y(440) },
        ];
        slots.forEach((slot, i) => {
            const p = this.phones.players[slot];
            const pos = seatCoords[i % 4];
            const isTurn = u.turn === slot && u.winner === null;
            const cardCount = u.hands[slot].length;
            const bw = X(360), bh = Y(190);

            r.roundRect(pos.x, pos.y, bw, bh, X(16), withAlpha(p.color, isTurn ? 0.24 : 0.08));
            r.strokeRoundRect(pos.x, pos.y, bw, bh, X(16), isTurn ? 4 : 2, isTurn ? '#ffffff' : p.color);

            r.circle(pos.x + X(44), pos.y + Y(50), X(24), p.color);
            r.text('P' + (slot + 1), pos.x + X(44), pos.y + Y(58), Y(22), '#ffffff', { align: 'center', font: 'bold' });
            r.text(p.name, pos.x + X(82), pos.y + Y(56), Y(26), '#ffffff', { font: 'bold' });

            // Face-down card backs
            const shownBacks = Math.min(7, cardCount);
            for (let b = 0; b < shownBacks; b++) {
                const bx = pos.x + X(28) + b * X(26);
                const by = pos.y + Y(100);
                r.roundRect(bx, by, X(36), Y(54), X(5), '#18202c');
                r.strokeRoundRect(bx, by, X(36), Y(54), X(5), 1.5, '#ffffff');
            }
            r.text(cardCount + (cardCount === 1 ? ' CARTA!' : ' CARTE'), pos.x + bw - X(24), pos.y + Y(136), Y(24), cardCount === 1 ? '#e1001a' : '#ffffff', { align: 'right', font: 'bold' });
        });

        // Privacy Footer
        r.text('Le carte di ogni giocatore sono visibili SOLO sul proprio smartphone  |  iDrive: Ruota/Premi P1  |  BACK: Esci', X(960), Y(658), Y(20), t.dim, { align: 'center' });

        if (u.winner !== null) {
            const wp = this.phones.players[u.winner];
            r.fillRect(0, 0, rw, rh, withAlpha('#000000', 0.72));
            r.roundRect(X(460), Y(230), X(1000), Y(260), X(24), '#10241a');
            r.strokeRoundRect(X(460), Y(230), X(1000), Y(260), X(24), 5, wp.color);
            r.text('HA VINTO ' + String(wp.name).toUpperCase() + '!', X(960), Y(340), Y(54), '#ffffff', { align: 'center', font: 'bold' });
            r.text('UNO! BMW PARTY - torna alla lobby tra pochi secondi', X(960), Y(410), Y(24), t.dim, { align: 'center' });
        }
    }

    /* ---------------- 2. BMW Trivia Quiz ---------------- */
    resetQuiz() {
        this.quiz = {
            qIdx: 0,
            phase: 'QUESTION', // 'QUESTION' | 'REVEAL' | 'END'
            timer: 15,
            answers: [null, null, null, null],
            scores: [0, 0, 0, 0],
            botTimer: 0,
        };
    }

    quizSubmit(slot, choice) {
        const qz = this.quiz;
        if (qz.phase !== 'QUESTION' || qz.answers[slot] !== null) return;
        qz.answers[slot] = choice;
    }

    updateQuiz(dt) {
        const qz = this.quiz;
        if (qz.phase === 'END') return;

        if (qz.phase === 'QUESTION') {
            qz.timer -= dt;
            qz.botTimer += dt;
            const curQ = QUIZ_BANK[qz.qIdx % QUIZ_BANK.length];
            const slots = this.unoActiveSlots();
            if (qz.botTimer >= 2.5) {
                for (const s of slots) {
                    const p = this.phones.players[s];
                    if (p.source === 'bot' && qz.answers[s] === null) {
                        qz.answers[s] = Math.random() < 0.7 ? curQ.ans : Math.floor(Math.random() * 4);
                    }
                }
            }
            const allDone = slots.every((s) => qz.answers[s] !== null);
            if (qz.timer <= 0 || allDone) {
                for (const s of slots) {
                    if (qz.answers[s] === curQ.ans) qz.scores[s] += 100;
                }
                qz.phase = 'REVEAL';
                qz.timer = 4.0;
            }
        } else if (qz.phase === 'REVEAL') {
            qz.timer -= dt;
            if (qz.timer <= 0) {
                qz.qIdx++;
                if (qz.qIdx >= QUIZ_BANK.length) {
                    qz.phase = 'END';
                } else {
                    qz.phase = 'QUESTION';
                    qz.timer = 15;
                    qz.answers = [null, null, null, null];
                    qz.botTimer = 0;
                }
            }
        }
    }

    drawQuiz(r, rw, rh, t) {
        const sx = rw / 1920, sy = rh / 720;
        const X = (v) => v * sx, Y = (v) => v * sy;
        const qz = this.quiz;

        if (qz.phase === 'END') {
            r.fillRect(0, 0, rw, rh, '#090e18');
            r.roundRect(X(40), Y(36), X(1840), Y(648), X(30), '#0f1726');
            r.strokeRoundRect(X(40), Y(36), X(1840), Y(648), X(30), 3, withAlpha('#2fd27a', 0.5));
            r.text('CLASSIFICA FINALE', X(960), Y(130), Y(48), '#ffffff', { align: 'center', font: 'bold' });
            const rank = this.unoActiveSlots().slice().sort((a, b) => qz.scores[b] - qz.scores[a]);
            rank.forEach((slot, i) => {
                const p = this.phones.players[slot];
                const ry = Y(190 + i * 112);
                r.roundRect(X(360), ry, X(1200), Y(94), X(16), withAlpha(p.color, i === 0 ? 0.28 : 0.12));
                r.strokeRoundRect(X(360), ry, X(1200), Y(94), X(16), i === 0 ? 4 : 2, p.color);
                r.text((i + 1) + '.', X(410), ry + Y(62), Y(40), '#ffffff', { font: 'num' });
                r.text(p.name, X(490), ry + Y(60), Y(34), '#ffffff', { font: 'bold' });
                r.text(qz.scores[slot] + ' PT', X(1510), ry + Y(62), Y(38), i === 0 ? '#2fd27a' : t.accent2, { align: 'right', font: 'num' });
            });
            r.text('Si torna alla lobby tra pochi secondi...', X(960), Y(650), Y(20), t.dim, { align: 'center' });
            return;
        }
        const curQ = QUIZ_BANK[qz.qIdx % QUIZ_BANK.length];

        r.fillRect(0, 0, rw, rh, '#090e18');
        r.roundRect(X(40), Y(36), X(1840), Y(648), X(30), '#0f1726');
        r.strokeRoundRect(X(40), Y(36), X(1840), Y(648), X(30), 3, withAlpha('#2a8cff', 0.4));

        // Question header + timer bar
        r.text('BMW TRIVIA QUIZ  -  DOMANDA ' + (qz.qIdx + 1) + ' / ' + QUIZ_BANK.length, X(80), Y(92), Y(26), t.accent2, { font: 'bold' });
        const maxT = qz.phase === 'QUESTION' ? 15 : 4;
        const frac = Math.max(0, Math.min(1, qz.timer / maxT));
        r.roundRect(X(1440), Y(66), X(400), Y(28), X(14), withAlpha('#ffffff', 0.1));
        r.roundRect(X(1440), Y(66), X(400) * frac, Y(28), X(14), qz.phase === 'QUESTION' ? '#2a8cff' : '#2fd27a');

        // Question box
        r.roundRect(X(80), Y(126), X(1760), Y(130), X(18), withAlpha('#ffffff', 0.05));
        r.text(curQ.q, X(960), Y(204), Y(34), '#ffffff', { align: 'center', font: 'bold' });

        // 4 Option Cards (A, B, C, D)
        const optCols = ['#e1001a', '#2a8cff', '#f5a623', '#2fd27a'];
        const letters = ['A', 'B', 'C', 'D'];
        curQ.opts.forEach((opt, i) => {
            const col = i % 2, row = Math.floor(i / 2);
            const ox = X(80 + col * 890), oy = Y(284 + row * 124), ow = X(870), oh = Y(104);
            const isCorrect = qz.phase === 'REVEAL' && i === curQ.ans;
            const c = qz.phase === 'REVEAL' ? (isCorrect ? '#2fd27a' : '#232c3b') : optCols[i];

            r.roundRect(ox, oy, ow, oh, X(16), withAlpha(c, qz.phase === 'REVEAL' && !isCorrect ? 0.35 : 0.25));
            r.strokeRoundRect(ox, oy, ow, oh, X(16), isCorrect ? 4 : 2, c);
            r.circle(ox + X(52), oy + oh / 2, X(28), c);
            r.text(letters[i], ox + X(52), oy + oh / 2 + Y(10), Y(28), '#ffffff', { align: 'center', font: 'bold' });
            r.text(opt, ox + X(104), oy + oh / 2 + Y(10), Y(28), '#ffffff', { font: 'bold' });
        });

        // Player Scores + Answered indicator (hidden choice until REVEAL)
        const slots = this.unoActiveSlots();
        slots.forEach((slot, idx) => {
            const p = this.phones.players[slot];
            const px = X(80 + idx * 445), py = Y(554), pw = X(425), ph = Y(96);
            const answered = qz.answers[slot] !== null;
            r.roundRect(px, py, pw, ph, X(14), withAlpha(p.color, 0.14));
            r.strokeRoundRect(px, py, pw, ph, X(14), 2, p.color);
            r.text('P' + (slot + 1) + ' ' + p.name, px + X(24), py + Y(40), Y(22), '#ffffff', { font: 'bold' });
            r.text(qz.scores[slot] + ' PT', px + pw - X(24), py + Y(40), Y(24), t.accent2, { align: 'right', font: 'num' });
            const stTxt = qz.phase === 'REVEAL' && answered
                ? ('Scelto: ' + letters[qz.answers[slot]])
                : (answered ? 'RISPOSTA INVIATA' : 'In attesa dal telefono...');
            r.text(stTxt, px + X(24), py + Y(76), Y(18), answered ? '#2fd27a' : t.dim, { font: 'bold' });
        });
    }

    /* ---------------- 3. M-Drift Arena ---------------- */
    resetDrift() {
        this.drift = {
            cars: [
                { x: 420, y: 240, angle: 0, speed: 240, score: 0, boost: 100 },
                { x: 1500, y: 480, angle: Math.PI, speed: 240, score: 0, boost: 100 },
                { x: 420, y: 480, angle: 0, speed: 240, score: 0, boost: 100 },
                { x: 1500, y: 240, angle: Math.PI, speed: 240, score: 0, boost: 100 },
            ],
            orbs: [
                { x: 960, y: 180, pts: 10, color: '#41b6ff' },
                { x: 960, y: 540, pts: 10, color: '#e1001a' },
                { x: 640, y: 360, pts: 20, color: '#f5a623' },
                { x: 1280, y: 360, pts: 20, color: '#2fd27a' },
            ],
            t: 0,
        };
    }

    updateDrift(dt, aiEnabled) {
        const d = this.drift;
        d.t += dt;
        for (let i = 0; i < 4; i++) {
            const p = this.phones.players[i];
            const car = d.cars[i];
            const active = p.connected || (aiEnabled && i === 1);
            if (!active) continue;

            let turn = 0, boost = false;
            if (p.connected && p.source !== 'bot') {
                if (p.input.left) turn -= 1;
                if (p.input.right) turn += 1;
                if (p.input.a || p.input.up) boost = true;
            } else {
                const target = d.orbs[i % d.orbs.length];
                let diff = Math.atan2(target.y - car.y, target.x - car.x) - car.angle;
                while (diff > Math.PI) diff -= Math.PI * 2;
                while (diff < -Math.PI) diff += Math.PI * 2;
                turn = diff > 0.12 ? 1 : diff < -0.12 ? -1 : 0;
                boost = Math.abs(diff) < 0.35 && car.boost > 35;
            }

            car.angle += turn * 3.2 * dt;
            if (boost && car.boost > 5) {
                car.speed = 420;
                car.boost = Math.max(0, car.boost - 45 * dt);
            } else {
                car.speed = 250;
                car.boost = Math.min(100, car.boost + 24 * dt);
            }

            car.x += Math.cos(car.angle) * car.speed * dt;
            car.y += Math.sin(car.angle) * car.speed * dt;
            if (car.x < 80) { car.x = 80; car.angle = Math.PI - car.angle; }
            if (car.x > 1840) { car.x = 1840; car.angle = Math.PI - car.angle; }
            if (car.y < 120) { car.y = 120; car.angle = -car.angle; }
            if (car.y > 640) { car.y = 640; car.angle = -car.angle; }

            for (const orb of d.orbs) {
                const dx = car.x - orb.x, dy = car.y - orb.y;
                if (dx * dx + dy * dy < 38 * 38) {
                    car.score += orb.pts;
                    orb.x = 160 + ((orb.x * 7 + Math.round(d.t * 140) + i * 211) % 1600);
                    orb.y = 150 + ((orb.y * 5 + Math.round(d.t * 110) + i * 113) % 460);
                }
            }
        }
    }

    drawDrift(r, rw, rh, t, aiEnabled) {
        const sx = rw / 1920, sy = rh / 720;
        const X = (v) => v * sx, Y = (v) => v * sy;
        r.fillRect(0, 0, rw, rh, '#090e16');
        r.roundRect(X(40), Y(36), X(1840), Y(648), X(32), '#0d1420');
        r.strokeRoundRect(X(40), Y(36), X(1840), Y(648), X(32), 3, withAlpha('#2fd27a', 0.4));
        r.strokeRoundRect(X(180), Y(130), X(1560), Y(460), X(120), 4, withAlpha('#ffffff', 0.08));

        for (const orb of this.drift.orbs) {
            r.circle(X(orb.x), Y(orb.y), X(22), withAlpha(orb.color, 0.25));
            r.circle(X(orb.x), Y(orb.y), X(12), orb.color);
            r.circle(X(orb.x), Y(orb.y), X(5), '#ffffff');
        }

        for (let i = 0; i < 4; i++) {
            const p = this.phones.players[i];
            if (!(p.connected || (aiEnabled && i === 1))) continue;
            const car = this.drift.cars[i];
            const cos = Math.cos(car.angle), sin = Math.sin(car.angle);
            const px = -sin, py = cos, L = 28, W = 14;
            r.quad([
                [X(car.x + cos * L + px * W), Y(car.y + sin * L + py * W)],
                [X(car.x + cos * L - px * W), Y(car.y + sin * L - py * W)],
                [X(car.x - cos * L - px * W), Y(car.y - sin * L - py * W)],
                [X(car.x - cos * L + px * W), Y(car.y - sin * L + py * W)],
            ], p.color);
            r.circle(X(car.x + cos * (L - 4)), Y(car.y + sin * (L - 4)), X(6), '#ffffff');
            r.text('P' + (i + 1) + ': ' + car.score, X(car.x), Y(car.y - 30), Y(22), '#ffffff', { align: 'center', font: 'bold' });
        }

        let bx = X(70);
        for (let i = 0; i < 4; i++) {
            const p = this.phones.players[i];
            if (!(p.connected || (aiEnabled && i === 1))) continue;
            G.pill(r, t, bx, Y(54), X(270), Y(42), 'P' + (i + 1) + ' ' + (p.connected ? p.name.slice(0, 10) : 'CPU') + ': ' + this.drift.cars[i].score, {
                color: p.color, size: Y(18), spacing: 1, textColor: '#ffffff',
            });
            bx += X(288);
        }
    }

    /* ---------------- 4. Neon Pong Duel ---------------- */
    resetPong() {
        this.pong = { p1Y: 360, p2Y: 360, bx: 960, by: 360, vx: 520, vy: 280, s1: 0, s2: 0, trail: [] };
    }

    updatePong(dt, aiEnabled) {
        const g = this.pong;
        const p1 = this.phones.players[0], p2 = this.phones.players[1];
        const speed = 480, padH = 128;

        if (p1.input.up || p1.input.left) g.p1Y -= speed * dt;
        if (p1.input.down || p1.input.right) g.p1Y += speed * dt;

        if (p2.connected && p2.source !== 'bot') {
            if (p2.input.up || p2.input.left) g.p2Y -= speed * dt;
            if (p2.input.down || p2.input.right) g.p2Y += speed * dt;
        } else if (aiEnabled || p2.source === 'bot') {
            const diff = g.by - g.p2Y;
            if (Math.abs(diff) > 12) g.p2Y += Math.sign(diff) * 380 * dt;
        }

        g.p1Y = Math.max(110, Math.min(610, g.p1Y));
        g.p2Y = Math.max(110, Math.min(610, g.p2Y));

        g.trail.push([g.bx, g.by]);
        if (g.trail.length > 14) g.trail.shift();

        g.bx += g.vx * dt;
        g.by += g.vy * dt;
        if (g.by < 60) { g.by = 60; g.vy = Math.abs(g.vy); }
        if (g.by > 660) { g.by = 660; g.vy = -Math.abs(g.vy); }

        if (g.bx < 118 && g.bx > 82 && Math.abs(g.by - g.p1Y) < padH / 2 + 16) {
            g.bx = 118; g.vx = Math.min(860, Math.abs(g.vx) * 1.06); g.vy += (g.by - g.p1Y) * 3.0;
        }
        if (g.bx > 1802 && g.bx < 1838 && Math.abs(g.by - g.p2Y) < padH / 2 + 16) {
            g.bx = 1802; g.vx = -Math.min(860, Math.abs(g.vx) * 1.06); g.vy += (g.by - g.p2Y) * 3.0;
        }

        if (g.bx < 40) { g.s2++; g.bx = 960; g.by = 360; g.vx = 480; g.vy = 240; g.trail = []; }
        else if (g.bx > 1880) { g.s1++; g.bx = 960; g.by = 360; g.vx = -480; g.vy = -240; g.trail = []; }
        if (g.s1 >= 7 || g.s2 >= 7) { g.s1 = 0; g.s2 = 0; }
    }

    drawPong(r, rw, rh) {
        const sx = rw / 1920, sy = rh / 720;
        const X = (v) => v * sx, Y = (v) => v * sy;
        const g = this.pong;

        r.fillRect(0, 0, rw, rh, '#080c14');
        r.roundRect(X(40), Y(36), X(1840), Y(648), X(24), '#0c131e');
        r.strokeRoundRect(X(40), Y(36), X(1840), Y(648), X(24), 3, withAlpha('#f5a623', 0.4));

        for (let y = 60; y < 660; y += 36) r.fillRect(X(957), Y(y), X(6), Y(20), withAlpha('#ffffff', 0.2));

        r.text(String(g.s1), X(840), Y(150), Y(96), '#2a8cff', { align: 'center', font: 'num' });
        r.text(String(g.s2), X(1080), Y(150), Y(96), '#e1001a', { align: 'center', font: 'num' });

        r.roundRect(X(82), Y(g.p1Y - 64), X(22), Y(128), X(10), '#2a8cff');
        r.roundRect(X(1816), Y(g.p2Y - 64), X(22), Y(128), X(10), '#e1001a');

        g.trail.forEach((pt, i) => r.circle(X(pt[0]), Y(pt[1]), X(6 + i * 0.6), withAlpha('#f5a623', 0.04 + i * 0.03)));
        r.circle(X(g.bx), Y(g.by), X(16), '#f5a623');
        r.circle(X(g.bx), Y(g.by), X(8), '#ffffff');
    }

    /* ---------------- Client State Sync & Actions ---------------- */
    getPhoneState(playerId) {
        const p = this.phones.players.find((x) => x.id === playerId);
        const slot = p ? p.slot : 0;
        if (this.mode === 'lobby') {
            return {
                mode: 'lobby',
                selectedIdx: this.selectedIndex,
                catalog: CATALOG.map((g) => ({ id: g.id, title: g.title, genre: g.genre, tag: g.tag })),
            };
        }
        const g = CATALOG.find((x) => x.id === this.activeGameId) || CATALOG[0];
        const out = { mode: 'game', gameId: g.id, gameTitle: g.title };
        if (g.id === 'uno') {
            const u = this.uno;
            const myTurn = u.turn === slot && u.winner === null;
            out.uno = {
                myTurn,
                turnName: this.phones.players[u.turn].name || ('P' + (u.turn + 1)),
                activeColor: u.activeColor,
                winner: u.winner,
                winnerName: u.winner !== null ? (this.phones.players[u.winner].name || ('P' + (u.winner + 1))) : '',
                hand: (u.hands[slot] || []).map((c) => ({
                    color: c.color,
                    label: c.label,
                    playable: myTurn && this.unoCanPlay(c),
                })),
            };
        } else if (g.id === 'quiz') {
            const qz = this.quiz;
            const curQ = QUIZ_BANK[qz.qIdx % QUIZ_BANK.length];
            out.quiz = {
                qIdx: qz.qIdx,
                phase: qz.phase,
                finished: qz.phase === 'END',
                question: qz.phase === 'END' ? 'Quiz finito! Guarda la classifica sullo schermo BMW.' : curQ.q,
                options: qz.phase === 'END' ? [] : curQ.opts,
                answered: qz.answers[slot] !== null,
            };
        }
        return out;
    }

    handlePhoneAction(slot, action, aiEnabled) {
        if (!action || !action.type) return;
        if (action.type === 'selectGame' && typeof action.index === 'number') {
            this.selectedIndex = Math.max(0, Math.min(CATALOG.length - 1, action.index));
        } else if (action.type === 'startGame') {
            this.launchSelected(aiEnabled);
        } else if (action.type === 'toggleBot') {
            this.phones.toggleBotPlayer();
        } else if (action.type === 'toLobby') {
            this.toLobby();
        } else if (action.type === 'unoPlay') {
            this.unoPlayCard(slot, action.index, action.color);
        } else if (action.type === 'unoDraw') {
            this.unoPlayerDraw(slot);
        } else if (action.type === 'unoCall') {
            this.uno.unoCalled[slot] = true;
            this.uno.banner = (this.phones.players[slot].name || ('P' + (slot + 1))) + ' GRIDA UNO!';
        } else if (action.type === 'quizAnswer') {
            this.quizSubmit(slot, action.choice);
        }
    }

    tick(aiEnabled) {
        const now = Date.now();
        const dt = Math.min(0.05, (now - this.lastTick) / 1000);
        this.lastTick = now;
        if (this.mode !== 'game') return;

        // finished matches go back to the lobby by themselves
        if (this.activeGameId === 'uno' && this.uno.winner !== null) {
            if (!this.uno.endAt) this.uno.endAt = now;
            if (now - this.uno.endAt > 12000) { this.toLobby(); return; }
        }
        if (this.activeGameId === 'quiz' && this.quiz.phase === 'END') {
            if (!this.quiz.endAt) this.quiz.endAt = now;
            if (now - this.quiz.endAt > 15000) { this.toLobby(); return; }
        }

        if (this.activeGameId === 'uno') this.updateUno(dt);
        else if (this.activeGameId === 'quiz') this.updateQuiz(dt);
        else if (this.activeGameId === 'drift') this.updateDrift(dt, aiEnabled);
        else if (this.activeGameId === 'pong') this.updatePong(dt, aiEnabled);
    }

    drawActiveArena(r, rw, rh, t, aiEnabled) {
        if (this.activeGameId === 'uno') this.drawUno(r, rw, rh, t);
        else if (this.activeGameId === 'quiz') this.drawQuiz(r, rw, rh, t);
        else if (this.activeGameId === 'drift') this.drawDrift(r, rw, rh, t, aiEnabled);
        else this.drawPong(r, rw, rh);
    }
}

module.exports = { AirConsoleGames, CATALOG };
