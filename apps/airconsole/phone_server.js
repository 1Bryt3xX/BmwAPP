'use strict';
/**
 * phone_server.js - Official-style AirConsole Smartphone Server.
 *
 * - Generates a real scannable ISO/IEC 18004 QR code (via ./qr.js) for http://<MGU-IP>:8088/?pin=<PIN>
 * - Serves a dynamic mobile web controller that adapts to the active game:
 *     * Lobby: pick games & start match from your phone
 *     * UNO! BMW Party: shows ONLY that player's private hand of cards (never shared on car screen!)
 *     * BMW Trivia Quiz: shows private A/B/C/D answer buttons
 *     * Arcade (M-Drift / Pong): shows low-latency touch D-Pad + A/B buttons
 */
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { generateQR } = require('./qr');

const IDLE_DROP_MS = 12000;      // a phone that stopped polling this long has left

const PLAYER_COLORS = ['#2a8cff', '#e1001a', '#2fd27a', '#f5a623'];

const CONTROLLER_HTML = `<!DOCTYPE html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>BMW AirConsole Controller</title>
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; touch-action: manipulation; }
  body { margin: 0; background: #090d14; color: #fff; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: flex; flex-direction: column; min-height: 100vh; }
  header { padding: 12px 16px; background: #121924; border-bottom: 2px solid #2a8cff; display: flex; justify-content: space-between; align-items: center; }
  .badge { padding: 4px 12px; border-radius: 999px; font-weight: 800; font-size: 13px; background: #2a8cff; }
  .screen { flex: 1; display: none; flex-direction: column; padding: 16px; gap: 12px; }
  .center { justify-content: center; align-items: center; }
  input { width: 100%; max-width: 280px; padding: 13px; border-radius: 12px; border: 1px solid #334155; background: #161f2c; color: #fff; font-size: 18px; text-align: center; }
  button.primary { width: 100%; max-width: 280px; padding: 14px; border-radius: 12px; border: none; background: #2a8cff; color: #fff; font-size: 17px; font-weight: 800; cursor: pointer; }
  .cardGrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); gap: 10px; padding: 6px 0; }
  .unoCard { height: 118px; border-radius: 12px; border: 3px solid rgba(255,255,255,0.28); display: flex; flex-direction: column; align-items: center; justify-content: center; font-weight: 900; font-size: 26px; box-shadow: 0 4px 12px rgba(0,0,0,0.45); transition: transform .1s, opacity .15s; }
  .unoCard.dim { opacity: 0.42; }
  .unoCard.playable { border-color: #fff; box-shadow: 0 0 14px rgba(255,255,255,0.55); }
  .unoCard:active { transform: scale(0.94); }
  .c-red { background: #c9182b; } .c-blue { background: #1665d8; } .c-green { background: #1c9c53; } .c-yellow { background: #d69309; color: #111; } .c-wild { background: linear-gradient(135deg,#c9182b,#1665d8,#1c9c53,#d69309); }
  .rowBtns { display: flex; gap: 10px; }
  .rowBtns button { flex: 1; padding: 14px; border-radius: 12px; border: none; font-weight: 800; font-size: 16px; color: #fff; background: #1f2a3c; }
  .quizGrid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; flex: 1; }
  .qBtn { border-radius: 16px; border: 2px solid rgba(255,255,255,0.25); font-size: 22px; font-weight: 900; color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; padding: 12px; }
  .padRow { flex: 1; display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  .dpad { display: grid; grid-template-columns: repeat(3, 60px); grid-template-rows: repeat(3, 60px); gap: 8px; }
  .pbtn { background: #1d2636; border: 2px solid #38465c; border-radius: 14px; color: #fff; font-weight: 800; font-size: 20px; display: flex; align-items: center; justify-content: center; }
  .pbtn.active { background: #2a8cff; border-color: #fff; }
  .round { width: 82px; height: 82px; border-radius: 50%; font-size: 24px; }
  .gameItem { background: #161f2d; border: 2px solid #29364a; border-radius: 12px; padding: 12px 14px; display: flex; justify-content: space-between; align-items: center; }
  .gameItem.sel { border-color: #2a8cff; background: #17273f; }
  #wildModal { position: fixed; inset: 0; background: rgba(0,0,0,0.85); display: none; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 24px; z-index: 20; }
  .wildColors { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; width: 100%; max-width: 300px; }
  .wildColors button { height: 88px; border-radius: 14px; border: 3px solid #fff; font-size: 18px; font-weight: 900; color: #fff; }
</style>
</head>
<body>
<header>
  <div><strong>BMW AirConsole</strong> <span id="subTitle" style="opacity:.7;font-size:12px"></span></div>
  <div id="slotBadge" class="badge">NON CONNESSO</div>
</header>

<div id="scrJoin" class="screen center" style="display:flex">
  <div style="font-size:16px;opacity:.85;text-align:center">Inserisci il codice sessione mostrato sullo schermo BMW</div>
  <input id="pin" type="tel" maxlength="6" placeholder="Codice PIN (6 cifre)">
  <input id="pname" type="text" maxlength="14" placeholder="Il tuo nome (es. Marco)">
  <button class="primary" onclick="joinSession()">ENTRA IN PARTITA</button>
  <div id="err" style="color:#ff5252;font-size:14px"></div>
</div>

<div id="scrLobby" class="screen">
  <div id="lobbyStatus" style="font-size:15px;opacity:.85">Scegli un gioco dalla lista:</div>
  <div id="gameList" style="display:flex;flex-direction:column;gap:8px"></div>
  <div class="rowBtns" style="margin-top:auto">
    <button style="background:#2fd27a;color:#08120c" onclick="sendAction({type:'startGame'})">AVVIA GIOCO</button>
    <button onclick="sendAction({type:'toggleBot'})">+/- BOT</button>
  </div>
</div>

<div id="scrUno" class="screen">
  <div id="unoBanner" style="padding:10px 14px;border-radius:10px;background:#162030;font-weight:800;text-align:center">Attendi il tuo turno...</div>
  <div id="unoHand" class="cardGrid"></div>
  <div class="rowBtns" style="margin-top:auto">
    <button style="background:#2a8cff" onclick="sendAction({type:'unoDraw'})">PESCA CARTA</button>
    <button style="background:#e1001a" onclick="sendAction({type:'unoCall'})">GRIDA UNO!</button>
    <button onclick="sendAction({type:'toLobby'})">LOBBY</button>
  </div>
</div>

<div id="scrQuiz" class="screen">
  <div id="quizPrompt" style="font-size:16px;font-weight:700;text-align:center;padding:8px;background:#141d2b;border-radius:10px"></div>
  <div id="quizBtns" class="quizGrid"></div>
  <button style="padding:12px;border-radius:10px;border:none;background:#1f2a3c;color:#fff;font-weight:700" onclick="sendAction({type:'toLobby'})">TORNA ALLA LOBBY</button>
</div>

<div id="scrPad" class="screen">
  <div class="padRow">
    <div class="dpad">
      <div></div><div class="pbtn" data-k="up">▲</div><div></div>
      <div class="pbtn" data-k="left">◀</div><div></div><div class="pbtn" data-k="right">▶</div>
      <div></div><div class="pbtn" data-k="down">▼</div><div></div>
    </div>
    <div style="display:flex;gap:14px">
      <div class="pbtn round" style="border-color:#e1001a;background:rgba(225,0,26,.2)" data-k="b">B</div>
      <div class="pbtn round" style="border-color:#2fd27a;background:rgba(47,210,122,.2)" data-k="a">A</div>
    </div>
  </div>
  <button style="padding:12px;border-radius:10px;border:none;background:#1f2a3c;color:#fff;font-weight:700" onclick="sendAction({type:'toLobby'})">TORNA ALLA LOBBY</button>
</div>

<div id="wildModal">
  <div style="font-size:20px;font-weight:800">Scegli il nuovo colore</div>
  <div class="wildColors">
    <button class="c-red" onclick="pickWild('red')">ROSSO</button>
    <button class="c-blue" onclick="pickWild('blue')">BLU</button>
    <button class="c-green" onclick="pickWild('green')">VERDE</button>
    <button class="c-yellow" onclick="pickWild('yellow')">GIALLO</button>
  </div>
</div>

<script>
const params = new URLSearchParams(location.search);
if (params.get('pin')) document.getElementById('pin').value = params.get('pin');
let playerId = null, mySlot = -1, pendingWildIdx = -1, lastKey = '';
const padState = { up: false, down: false, left: false, right: false, a: false, b: false };

async function joinSession() {
  const pin = document.getElementById('pin').value.trim();
  const name = document.getElementById('pname').value.trim() || 'Smartphone';
  const r = await fetch('/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin, name }) });
  const d = await r.json();
  if (!d.ok) { document.getElementById('err').textContent = d.error || 'Errore'; return; }
  playerId = d.id; mySlot = d.slot;
  const b = document.getElementById('slotBadge');
  b.textContent = 'P' + (d.slot + 1) + ' · ' + d.name;
  b.style.background = d.color;
  pollState();
  setInterval(pollState, 320);
}

async function sendAction(action) {
  if (!playerId) return;
  await fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: playerId, action }) });
  pollState();
}

function showScreen(id) {
  ['scrJoin','scrLobby','scrUno','scrQuiz','scrPad'].forEach((s) => {
    document.getElementById(s).style.display = (s === id) ? 'flex' : 'none';
  });
}

function pickWild(color) {
  document.getElementById('wildModal').style.display = 'none';
  if (pendingWildIdx >= 0) sendAction({ type: 'unoPlay', index: pendingWildIdx, color });
  pendingWildIdx = -1;
}

async function pollState() {
  if (!playerId) return;
  try {
    const r = await fetch('/api/state?id=' + encodeURIComponent(playerId));
    const st = await r.json();
    document.getElementById('subTitle').textContent = st.mode === 'lobby' ? 'Lobby' : st.gameTitle;

    if (st.mode === 'lobby') {
      showScreen('scrLobby');
      const key = JSON.stringify(st.catalog) + st.selectedIdx;
      if (key !== lastKey) {
        lastKey = key;
        const list = document.getElementById('gameList');
        list.innerHTML = '';
        st.catalog.forEach((g, idx) => {
          const el = document.createElement('div');
          el.className = 'gameItem' + (idx === st.selectedIdx ? ' sel' : '');
          el.innerHTML = '<div><strong>' + g.title + '</strong><div style="font-size:12px;opacity:.7">' + g.genre + '</div></div><span style="font-size:12px;font-weight:700;color:#41b6ff">' + g.tag + '</span>';
          el.onclick = () => sendAction({ type: 'selectGame', index: idx });
          list.appendChild(el);
        });
      }
      return;
    }

    if (st.gameId === 'uno' && st.uno) {
      showScreen('scrUno');
      const u = st.uno;
      const b = document.getElementById('unoBanner');
      if (u.winner !== null) {
        b.textContent = u.winner === mySlot ? 'HAI VINTO!' : 'Ha vinto ' + u.winnerName + '!';
        b.style.background = u.winner === mySlot ? '#1c9c53' : '#2a3548';
      } else if (u.myTurn) {
        b.textContent = 'È IL TUO TURNO! Tocca una carta da giocare';
        b.style.background = '#2a8cff';
      } else {
        b.textContent = 'Turno di ' + u.turnName + ' · Colore: ' + u.activeColor.toUpperCase();
        b.style.background = '#162030';
      }
      const handKey = JSON.stringify(u.hand) + '|' + u.myTurn + '|' + u.activeColor;
      if (handKey !== lastKey) {
        lastKey = handKey;
        const grid = document.getElementById('unoHand');
        grid.innerHTML = '';
        u.hand.forEach((card, idx) => {
          const el = document.createElement('div');
          const cls = card.color === 'wild' ? 'c-wild' : 'c-' + card.color;
          el.className = 'unoCard ' + cls + (u.myTurn && card.playable ? ' playable' : ' dim');
          el.innerHTML = '<div>' + card.label + '</div><div style="font-size:11px;opacity:.8">' + (card.color === 'wild' ? 'JOLLY' : card.color.toUpperCase()) + '</div>';
          el.onclick = () => {
            if (!u.myTurn || !card.playable) return;
            if (card.color === 'wild') {
              pendingWildIdx = idx;
              document.getElementById('wildModal').style.display = 'flex';
            } else {
              sendAction({ type: 'unoPlay', index: idx });
            }
          };
          grid.appendChild(el);
        });
      }
      return;
    }

    if (st.gameId === 'quiz' && st.quiz) {
      showScreen('scrQuiz');
      const q = st.quiz;
      document.getElementById('quizPrompt').textContent = q.answered ? 'Risposta inviata! Guarda lo schermo BMW...' : q.question;
      const qKey = q.qIdx + '|' + q.answered + '|' + q.phase;
      if (qKey !== lastKey) {
        lastKey = qKey;
        const box = document.getElementById('quizBtns');
        box.innerHTML = '';
        const cols = ['#e1001a', '#2a8cff', '#f5a623', '#2fd27a'];
        const letters = ['A', 'B', 'C', 'D'];
        q.options.forEach((opt, i) => {
          const btn = document.createElement('button');
          btn.className = 'qBtn';
          btn.style.background = q.answered ? '#1b2433' : cols[i];
          btn.style.opacity = q.answered ? '0.45' : '1';
          btn.innerHTML = '<span>' + letters[i] + '</span><span style="font-size:14px;font-weight:600">' + opt + '</span>';
          btn.onclick = () => { if (!q.answered) sendAction({ type: 'quizAnswer', choice: i }); };
          box.appendChild(btn);
        });
      }
      return;
    }

    showScreen('scrPad');
  } catch (e) {}
}

function sendPad() {
  if (!playerId) return;
  fetch('/api/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: playerId, state: padState }) }).catch(() => {});
}
document.querySelectorAll('.pbtn[data-k]').forEach((el) => {
  const k = el.dataset.k;
  const set = (v, e) => { e.preventDefault(); padState[k] = v; el.classList.toggle('active', v); sendPad(); };
  el.addEventListener('touchstart', (e) => set(true, e));
  el.addEventListener('touchend', (e) => set(false, e));
  el.addEventListener('mousedown', (e) => set(true, e));
  el.addEventListener('mouseup', (e) => set(false, e));
});
</script>
</body>
</html>`;

class PhoneServer {
    constructor(ctx, log) {
        this.ctx = ctx;
        this.log = log;
        this.port = 8088;
        this.pin = this.generatePin();
        this.ips = this.detectIps();
        this.ipIdx = 0;
        this.server = null;
        this.listening = false;
        this.serverError = null;
        this.maxPlayers = 4;
        this.onAction = null;
        this.getClientState = null;

        this.players = [
            this.makeSlot(0, 'BMW iDrive CCU', 'idrive', true),
            this.makeSlot(1, 'Slot Libero', 'empty', false),
            this.makeSlot(2, 'Slot Libero', 'empty', false),
            this.makeSlot(3, 'Slot Libero', 'empty', false),
        ];

        this.qrMatrix = generateQR(this.getJoinUrl());
    }

    makeSlot(slot, name, source, connected) {
        return {
            id: 'p_' + slot,
            slot,
            name,
            source, // 'idrive' | 'wifi' | 'bot' | 'empty'
            color: PLAYER_COLORS[slot],
            connected,
            latencyMs: source === 'idrive' ? 1 : source === 'bot' ? 0 : 12,
            lastSeen: Date.now(),
            input: { up: false, down: false, left: false, right: false, a: false, b: false },
        };
    }

    generatePin() {
        return String(Math.floor(100000 + Math.random() * 900000));
    }

    /** Private IPv4 addresses of this unit, Wi-Fi / hotspot interfaces first (phones join those). */
    detectIps() {
        const out = [];
        try {
            const nets = os.networkInterfaces();
            for (const name of Object.keys(nets)) {
                for (const net of nets[name] || []) {
                    if (net.family !== 'IPv4' || net.internal) continue;
                    if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(net.address)) {
                        out.push({ name, address: net.address, wifi: /^(wl|wlan|ap|wifi)/i.test(name) });
                    }
                }
            }
        } catch (e) { /* sandbox fallback */ }
        out.sort((a, b) => (b.wifi ? 1 : 0) - (a.wifi ? 1 : 0));
        if (!out.length) out.push({ name: 'default', address: '192.168.143.1', wifi: false });
        return out;
    }

    get hostIp() { return this.ips[this.ipIdx % this.ips.length].address; }
    get hostIface() { return this.ips[this.ipIdx % this.ips.length].name; }

    /** Next network (when the unit has several: Wi-Fi hotspot, ENET ...); the QR follows. */
    nextNetwork() {
        this.ips = this.detectIps();
        this.ipIdx = (this.ipIdx + 1) % this.ips.length;
        this.qrMatrix = generateQR(this.getJoinUrl());
    }

    detectLocalIp() {
        try {
            const nets = os.networkInterfaces();
            for (const name of Object.keys(nets)) {
                for (const net of nets[name] || []) {
                    if (net.family === 'IPv4' && !net.internal) {
                        if (net.address.startsWith('192.168.') || net.address.startsWith('10.') || net.address.startsWith('172.')) {
                            return net.address;
                        }
                    }
                }
            }
        } catch (e) { /* sandbox fallback */ }
        return '192.168.143.1';
    }

    getJoinUrl() {
        return 'http://' + this.hostIp + ':' + this.port + '/?pin=' + this.pin;
    }

    /** Drops phones that stopped talking (closed the page, left the Wi-Fi); seat 0 goes back to the iDrive knob. */
    reap() {
        const now = Date.now();
        for (let i = 0; i < this.players.length; i++) {
            const p = this.players[i];
            if (p.source === 'wifi' && now - p.lastSeen > IDLE_DROP_MS) {
                if (this.log) this.log.info('AirConsole: P' + (i + 1) + ' (' + p.name + ') left');
                this.players[i] = i === 0 ? this.makeSlot(0, 'BMW iDrive CCU', 'idrive', true) : this.makeSlot(i, 'Slot Libero', 'empty', false);
            }
        }
    }

    start() {
        if (this.server) return;
        if (!this.reaper) { this.reaper = setInterval(() => this.reap(), 3000); if (this.reaper.unref) this.reaper.unref(); }
        try {
            this.server = http.createServer((req, res) => this.handleHttp(req, res));
            this.server.on('error', (err) => {
                this.listening = false;
                this.serverError = err.code || err.message;
                if (this.log) this.log.warn('AirConsole Wi-Fi server notice: ' + this.serverError);
            });
            this.server.listen(this.port, '0.0.0.0', () => {
                this.listening = true;
                this.serverError = null;
                if (this.log) this.log.info('AirConsole controller server ready at ' + this.getJoinUrl());
            });
        } catch (e) {
            this.listening = false;
            this.serverError = e.message;
        }
    }

    handleHttp(req, res) {
        if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(CONTROLLER_HTML);
            return;
        }
        if (req.method === 'GET' && req.url.startsWith('/api/state')) {
            const qIdx = req.url.indexOf('id=');
            const playerId = qIdx >= 0 ? decodeURIComponent(req.url.slice(qIdx + 3).split('&')[0]) : '';
            const who = this.players.find((x) => x.id === playerId && x.connected);
            if (who) who.lastSeen = Date.now();           // polling = still here
            const payload = this.getClientState ? this.getClientState(playerId) : { mode: 'lobby' };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
            return;
        }
        if (req.method === 'POST' && (req.url === '/api/join' || req.url === '/api/input' || req.url === '/api/action')) {
            let body = '';
            req.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
            req.on('end', () => {
                try {
                    const data = JSON.parse(body || '{}');
                    if (req.url === '/api/join') {
                        const result = this.joinPhonePlayer(data.pin, data.name);
                        res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    } else if (req.url === '/api/action') {
                        const p = this.players.find((x) => x.id === data.id && x.connected);
                        if (p && this.onAction) this.onAction(p.slot, data.action || {});
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end('{"ok":true}');
                    } else {
                        this.applyInput(data.id, data.state || {});
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end('{"ok":true}');
                    }
                } catch (e) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end('{"ok":false}');
                }
            });
            return;
        }
        res.writeHead(404);
        res.end('Not found');
    }

    joinPhonePlayer(pin, name) {
        if (String(pin || '').replace(/\s+/g, '') !== this.pin) {
            return { ok: false, error: 'PIN errato. Controlla lo schermo BMW.' };
        }
        const cleanName = String(name || 'Smartphone').trim().slice(0, 14) || 'Smartphone';
        // First free seat in order. A seat held by a bot or by the local iDrive placeholder is given up to a real phone,
        // so the first phone is P1 (otherwise games wait forever for the placeholder).
        const slotIdx = this.players.slice(0, this.maxPlayers).findIndex((p) => !p.connected || p.source === 'bot' || p.source === 'idrive');
        if (slotIdx < 0) {
            return { ok: false, error: 'Lobby piena (' + this.maxPlayers + ' giocatori).' };
        }
        const id = 'w' + slotIdx + '_' + crypto.randomBytes(8).toString('hex');
        const p = this.makeSlot(slotIdx, cleanName, 'wifi', true);
        p.id = id;
        this.players[slotIdx] = p;
        if (this.log) this.log.info('AirConsole smartphone paired on P' + (slotIdx + 1) + ': ' + cleanName);
        return { ok: true, id, slot: slotIdx, name: cleanName, color: p.color };
    }

    applyInput(playerId, st) {
        const p = this.players.find((x) => x.id === playerId && x.connected);
        if (!p) return;
        const now = Date.now();
        p.latencyMs = Math.max(4, Math.min(45, Math.round((now - p.lastSeen) * 0.2)));
        p.lastSeen = now;
        p.input.up = !!st.up;
        p.input.down = !!st.down;
        p.input.left = !!st.left;
        p.input.right = !!st.right;
        p.input.a = !!st.a;
        p.input.b = !!st.b;
    }

    pulseIdriveInput(key) {
        const p1 = this.players[0];
        if (!p1 || !p1.connected) return;
        p1.lastSeen = Date.now();
        p1.input[key] = true;
        setTimeout(() => { p1.input[key] = false; }, 160);
    }

    toggleBotPlayer() {
        const emptyIdx = this.players.slice(0, this.maxPlayers).findIndex((p) => !p.connected);
        if (emptyIdx >= 0) {
            const names = ['iPhone', 'Galaxy', 'Pixel', 'Ospite'];
            this.players[emptyIdx] = this.makeSlot(emptyIdx, names[emptyIdx] + ' Bot', 'bot', true);
            return true;
        }
        for (let i = this.maxPlayers - 1; i >= 1; i--) {
            if (this.players[i].source === 'bot') {
                this.players[i] = this.makeSlot(i, 'Slot Libero', 'empty', false);
                return false;
            }
        }
        return false;
    }

    refreshPin() {
        this.pin = this.generatePin();
        this.qrMatrix = generateQR(this.getJoinUrl());
    }

    getConnectedCount() {
        return this.players.slice(0, this.maxPlayers).filter((p) => p.connected).length;
    }

    destroy() {
        if (this.reaper) { clearInterval(this.reaper); this.reaper = null; }
        if (this.server) {
            try { this.server.close(); } catch (e) {}
            this.server = null;
        }
    }
}

module.exports = { PhoneServer, PLAYER_COLORS };
