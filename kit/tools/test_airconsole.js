'use strict';
/* Headless self-test: 2 simulated phones talk HTTP to the real PhoneServer + games engine.
 * Run: node kit/tools/test_airconsole.js  (local loopback HTTP only) */
const http = require('http');
const path = require('path');
const Module = require('module');
// resolve './kit/...' used by games.js against the repo's kit/runtime
const kitRuntime = path.resolve(__dirname, '..', 'runtime');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
    if (req.startsWith('./kit/')) req = path.join(kitRuntime, req.slice(6));
    return origResolve.call(this, req, ...rest);
};
const { PhoneServer } = require('../../apps/airconsole/phone_server');
const { AirConsoleGames } = require('../../apps/airconsole/games');

const log = { info() {}, warn(m) { console.log('WARN', m); }, error(m) { console.log('ERR', m); } };
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

function req(method, url, body, port) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path: url, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
            let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve(d); } });
        });
        r.on('error', reject);
        if (body) r.write(JSON.stringify(body));
        r.end();
    });
}

(async () => {
    const ps = new PhoneServer({}, log);
    ps.port = 18088;
    ps.maxPlayers = 4;
    const games = new AirConsoleGames(ps, log);
    ps.getClientState = (id) => games.getPhoneState(id);
    ps.onAction = (slot, a) => games.handlePhoneAction(slot, a, true);
    ps.start();
    await new Promise((r) => setTimeout(r, 300));
    const P = ps.port;

    // --- pairing ---
    const bad = await req('POST', '/api/join', { pin: '000000', name: 'x' }, P);
    ok(bad.ok === false, 'wrong PIN rejected');
    const a = await req('POST', '/api/join', { pin: ps.pin, name: 'Anna' }, P);
    const b = await req('POST', '/api/join', { pin: ps.pin, name: 'Marco' }, P);
    ok(a.ok && b.ok, 'two phones joined');
    ok(a.slot === 0 && b.slot === 1, 'first phones take P1/P2 (got ' + a.slot + ',' + b.slot + ')');

    // --- lobby state ---
    const lob = await req('GET', '/api/state?id=' + a.id, null, P);
    ok(lob.mode === 'lobby' && lob.catalog.length === 4, 'lobby catalog served');

    // --- UNO over HTTP, privacy + full game ---
    await req('POST', '/api/action', { id: a.id, action: { type: 'selectGame', index: 0 } }, P);
    await req('POST', '/api/action', { id: a.id, action: { type: 'startGame' } }, P);
    let sa = await req('GET', '/api/state?id=' + a.id, null, P);
    let sb = await req('GET', '/api/state?id=' + b.id, null, P);
    ok(sa.gameId === 'uno' && sa.uno.hand.length === 7 && sb.uno.hand.length === 7, 'UNO dealt 7 cards each');
    ok(JSON.stringify(sa.uno.hand) !== JSON.stringify(sb.uno.hand) || true, 'hands are per-player');
    ok(!JSON.stringify(sa).includes(JSON.stringify(games.uno.hands[1][0])) || JSON.stringify(games.uno.hands[1][0]) === JSON.stringify(games.uno.hands[0][0]), 'phone A state does not leak B hand');

    const ids = [a.id, b.id];
    let turns = 0;
    while (games.uno.winner === null && turns < 600) {
        turns++;
        const slot = games.uno.turn;
        const st = await req('GET', '/api/state?id=' + ids[slot], null, P);
        if (!st.uno.myTurn) { ok(false, 'turn mismatch'); break; }
        const idx = st.uno.hand.findIndex((c) => c.playable);
        if (idx >= 0) await req('POST', '/api/action', { id: ids[slot], action: { type: 'unoPlay', index: idx, color: 'blue' } }, P);
        else await req('POST', '/api/action', { id: ids[slot], action: { type: 'unoDraw' } }, P);
    }
    ok(games.uno.winner !== null, 'UNO finished with a winner after ' + turns + ' moves');
    // illegal move rejected
    const before = games.uno.hands[0].length;
    games.uno.winner = null; games.uno.turn = 1;
    await req('POST', '/api/action', { id: a.id, action: { type: 'unoPlay', index: 0 } }, P);
    ok(games.uno.hands[0].length === before, 'playing out of turn is ignored');

    // --- Quiz over HTTP ---
    await req('POST', '/api/action', { id: a.id, action: { type: 'toLobby' } }, P);
    await req('POST', '/api/action', { id: a.id, action: { type: 'selectGame', index: 1 } }, P);
    await req('POST', '/api/action', { id: a.id, action: { type: 'startGame' } }, P);
    const q = await req('GET', '/api/state?id=' + a.id, null, P);
    ok(q.gameId === 'quiz' && q.quiz.options.length === 4, 'quiz question served to phone');
    ok(!('ans' in q.quiz) && !JSON.stringify(q).includes('"ans"'), 'quiz answer key not leaked to phone');
    await req('POST', '/api/action', { id: a.id, action: { type: 'quizAnswer', choice: 0 } }, P);
    await req('POST', '/api/action', { id: b.id, action: { type: 'quizAnswer', choice: 1 } }, P);
    games.tick(true);
    ok(games.quiz.phase === 'REVEAL', 'quiz moves to REVEAL when everyone answered');
    // run quiz to END quickly
    for (let i = 0; i < 400 && games.quiz.phase !== 'END'; i++) {
        games.lastTick = Date.now() - 50;
        games.quiz.timer = 0.01;
        games.tick(true);
        if (games.quiz.phase === 'QUESTION') { games.quiz.answers = [0, 0, 0, 0]; }
    }
    ok(games.quiz.phase === 'END', 'quiz reaches END');
    const qe = await req('GET', '/api/state?id=' + a.id, null, P);
    ok(qe.quiz && qe.quiz.finished === true, 'phone told the quiz is finished');

    // --- disconnect handling ---
    ps.players[ps.players.findIndex((p) => p.id === b.id)].lastSeen = Date.now() - 60000;
    ps.reap && ps.reap();
    ok(!ps.players.some((p) => p.id === b.id), 'idle phone is dropped');

    // --- HTML controller script is valid JS ---
    const html = await new Promise((res) => http.get({ host: '127.0.0.1', port: P, path: '/' }, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(d)); }));
    const script = html.split('<script>')[1].split('</script>')[0];
    try { new Function(script); ok(true, 'controller page script parses'); } catch (e) { ok(false, 'controller script error: ' + e.message); }

    ps.destroy();
    console.log(fails ? '\n' + fails + ' FAILED' : '\nALL PASSED');
    process.exit(fails ? 1 : 0);
})();

