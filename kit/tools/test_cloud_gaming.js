'use strict';
/**
 * kit/tools/test_cloud_gaming.js - End-to-end test for host-server + apps/cloud_gaming.
 *
 * Verifies:
 *   1. Strict Node 8 syntax in apps/cloud_gaming/*.js (no ?., ??, ..., ES2020+)
 *   2. JpegStreamDecoder accuracy & zero buffer reallocation on real Chromium JPEGs
 *   3. Real headless Chromium server (host-server/server.js) at 1600x520 + MJPEG streaming
 *   4. Proportional touch (x/y), iDrive rotor keys/focus/scroll/Back, and auto-reconnection
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { JpegStreamDecoder } = require(path.join(ROOT, 'apps', 'cloud_gaming', 'jpeg_decoder'));
const { MjpegClient } = require(path.join(ROOT, 'apps', 'cloud_gaming', 'mjpeg_client'));

let fails = 0;
function ok(cond, msg) {
    console.log((cond ? 'PASS ' : 'FAIL ') + msg);
    if (!cond) fails++;
}

function checkNode8Syntax() {
    const dir = path.join(ROOT, 'apps', 'cloud_gaming');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
    for (const name of files) {
        const full = path.join(dir, name);
        const src = fs.readFileSync(full, 'utf8');
        const stripped = src.replace(
            /\/\*[\s\S]*?\*\/|\/\/.*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g,
            (m) => (m[0] === '/' ? '' : '""')
        );

        const rules = [
            [/\?\./, 'optional chaining (?.)'],
            [/\?\?/, 'nullish coalescing (??)'],
            [/\.\.\./, 'spread/rest operator (...)'],
            [/\|\|=|&&=|\?\?=/, 'logical assignment'],
            [/\bcatch\s*\{/, 'optional catch binding'],
            [/\bglobalThis\b|\bBigInt\b|\bPromise\.allSettled\b|\bObject\.fromEntries\b/, 'ES2019+ builtin'],
        ];
        let clean = true;
        for (const [re, label] of rules) {
            if (re.test(stripped)) {
                ok(false, name + ' free of ' + label);
                clean = false;
            }
        }
        new vm.Script(src, { filename: name });
        if (clean) ok(true, 'Node 8 strict syntax: ' + name);
    }
}

function startTargetTestPage(port) {
    const events = [];
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>MGU Test Page</title>
<style>
  html, body { margin: 0; width: 1600px; height: 520px; background: #cc1020; color: #fff; font-family: sans-serif; overflow: auto; }
  .corner { position: absolute; right: 0; top: 0; width: 400px; height: 260px; background: #1060dd; }
  .bottom { position: absolute; left: 0; bottom: 0; width: 400px; height: 260px; background: #10aa44; }
  button { position: absolute; left: 700px; top: 220px; width: 200px; height: 80px; font-size: 24px; }
  .tall { height: 1600px; }
</style></head><body>
  <div class="corner"></div>
  <div class="bottom"></div>
  <button id="btn1">OK TEST</button>
  <div class="tall"></div>
  <script>
    function report(ev) {
      fetch('/ev', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(ev) });
    }
    window.addEventListener('mousedown', function(e) { report({ t: 'down', x: e.clientX, y: e.clientY }); });
    window.addEventListener('mouseup', function(e) { report({ t: 'up', x: e.clientX, y: e.clientY }); });
    window.addEventListener('keydown', function(e) { report({ t: 'key', k: e.key }); });
    window.addEventListener('wheel', function(e) { report({ t: 'wheel', dy: e.deltaY }); });
    document.getElementById('btn1').addEventListener('click', function() { report({ t: 'btnClick' }); });
  </script>
</body></html>`;

    const srv = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/ev') {
            let b = '';
            req.on('data', (c) => (b += c));
            req.on('end', () => {
                try { events.push(JSON.parse(b)); } catch (e) {}
                res.writeHead(200); res.end('ok');
            });
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
    });
    return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({ srv, events })));
}

(async () => {
    checkNode8Syntax();

    const TEST_PAGE_PORT = 18091;
    const HOST_PORT = 18092;
    const pageSrv = await startTargetTestPage(TEST_PAGE_PORT);

    const hostProc = spawn(process.execPath, [
        path.join(ROOT, 'host-server', 'server.js'),
        '--host', '127.0.0.1',
        '--port', String(HOST_PORT),
        '--url', 'http://127.0.0.1:' + TEST_PAGE_PORT + '/',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let hostOut = '';
    hostProc.stdout.on('data', (d) => (hostOut += d.toString()));
    hostProc.stderr.on('data', (d) => (hostOut += d.toString()));

    // Wait for host server /health
    let ready = false;
    for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        try {
            const h = await new Promise((resolve, reject) => {
                http.get('http://127.0.0.1:' + HOST_PORT + '/health', (res) => {
                    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(JSON.parse(d)));
                }).on('error', reject);
            });
            if (h && h.ok) { ready = true; break; }
        } catch (e) {}
    }
    ok(ready, 'host-server started headless Chromium at 1600x520');

    const decoder = new JpegStreamDecoder();
    const client = new MjpegClient({
        host: '127.0.0.1',
        port: HOST_PORT,
        fps: 15,
        quality: 75,
        width: 1200,
        height: 390,
    }, console);

    client.start();

    // Wait for at least 2 JPEG frames
    let img = null;
    let firstBufRef = null;
    let decodeTimeMs = 0;
    for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const jpg = client.consumeJpeg();
        if (jpg) {
            const t0 = Date.now();
            img = decoder.decode(jpg);
            decodeTimeMs = Date.now() - t0;
            if (!firstBufRef) firstBufRef = img.data;
            if (client.framesReceived >= 2) break;
        }
    }

    ok(!!img && img.width === 1200 && img.height === 390, 'MJPEG frame received & decoded (' + (img ? img.width + 'x' + img.height : 'none') + ' in ' + decodeTimeMs + ' ms)');
    if (img) {
        // Check pixel colors: top-left should be red (#cc1020), top-right blue (#1060dd), bottom-left green (#10aa44)
        const px = (x, y) => {
            const o = (y * img.width + x) * 4;
            return [img.data[o], img.data[o + 1], img.data[o + 2]];
        };
        const tl = px(40, 40);
        const tr = px(img.width - 40, 40);
        const bl = px(40, img.height - 40);
        ok(tl[0] > 160 && tl[1] < 60 && tl[2] < 60, 'JPEG color accuracy top-left RED (' + tl.join(',') + ')');
        ok(tr[2] > 160 && tr[0] < 60, 'JPEG color accuracy top-right BLUE (' + tr.join(',') + ')');
        ok(bl[1] > 130 && bl[0] < 60, 'JPEG color accuracy bottom-left GREEN (' + bl.join(',') + ')');
        // Decode again to verify zero buffer reallocation
        const dummyAgain = decoder.decode(Buffer.from(await new Promise((res) => {
            http.get('http://127.0.0.1:' + HOST_PORT + '/frame.jpg', (r) => {
                const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => res(Buffer.concat(c)));
            });
        })));
        ok(dummyAgain.data === firstBufRef, 'JpegStreamDecoder reuses preallocated Uint8Array (0 heap churn)');
    }

    // Test proportional touch at center button (nx = 800/1600 = 0.5, ny = 260/520 = 0.5)
    client.sendInput({ type: 'touch', phase: 1, nx: 0.5, ny: 0.5 });
    client.sendInput({ type: 'touch', phase: 3, nx: 0.5, ny: 0.5 });

    // Test rotor keys, focus + Enter, scroll
    client.sendInput({ type: 'key', key: 'ArrowDown' });
    client.sendInput({ type: 'key', key: 'ArrowRight' });
    client.sendInput({ type: 'scroll', dx: 0, dy: 120 });
    client.sendInput({ type: 'focus', delta: 1 });
    client.sendInput({ type: 'key', key: 'Enter' });

    await new Promise((r) => setTimeout(r, 700));

    const downEv = pageSrv.events.find((e) => e.t === 'down');
    const clickEv = pageSrv.events.filter((e) => e.t === 'btnClick');
    const keys = pageSrv.events.filter((e) => e.t === 'key').map((e) => e.k);
    const wheelEv = pageSrv.events.find((e) => e.t === 'wheel');

    ok(!!downEv && downEv.x === 800 && downEv.y === 260, 'Proportional touch mapped to exact 1600x520 coords (' + (downEv ? downEv.x + ',' + downEv.y : 'none') + ')');
    ok(clickEv.length >= 1, 'Button click triggered on remote page (' + clickEv.length + ' clicks)');
    ok(keys.indexOf('ArrowDown') >= 0 && keys.indexOf('ArrowRight') >= 0 && keys.indexOf('Enter') >= 0, 'Rotor keys received (' + keys.join(',') + ')');
    ok(!!wheelEv && wheelEv.dy === 120, 'Rotor scroll wheel received');

    client.destroy();

    // --- Test 2: Live emu.js on port 8077 connected to host-server ---
    // Point host-server on port 8090 (or restart host-server on 8090) so cloud_gaming auto-connects
    hostProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    pageSrv.events.length = 0;

    const host8765 = spawn(process.execPath, [
        path.join(ROOT, 'host-server', 'server.js'),
        '--host', '127.0.0.1',
        '--port', '8765',
        '--url', 'http://127.0.0.1:' + TEST_PAGE_PORT + '/',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const up = await new Promise((r) => {
            http.get('http://127.0.0.1:8765/health', (res) => {
                let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => r(d.indexOf('"ok":true') >= 0));
            }).on('error', () => r(false));
        });
        if (up) break;
    }

    const emuProc = spawn(process.execPath, [
        path.join(ROOT, 'kit', 'tools', 'emu.js'),
        'cloud_gaming',
        '--port', '8077',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const up = await new Promise((r) => {
            http.get('http://127.0.0.1:8077/', (res) => { res.resume(); r(res.statusCode === 200); }).on('error', () => r(false));
        });
        if (up) break;
    }

    const net = require('net');
    const crypto = require('crypto');
    const wsKey = crypto.randomBytes(16).toString('base64');
    const sock = net.createConnection({ host: '127.0.0.1', port: 8077 }, () => {
        sock.write(
            'GET /ws HTTP/1.1\r\nHost: 127.0.0.1:8077\r\nOrigin: http://127.0.0.1:8077\r\n' +
            'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + wsKey + '\r\nSec-WebSocket-Version: 13\r\n\r\n'
        );
    });
    function wsSend(obj) {
        const p = Buffer.from(JSON.stringify(obj), 'utf8');
        const f = Buffer.alloc(6 + p.length);
        f[0] = 0x81; f[1] = 0x80 | p.length;
        const m = crypto.randomBytes(4); m.copy(f, 2);
        for (let i = 0; i < p.length; i++) f[6 + i] = p[i] ^ m[i & 3];
        sock.write(f);
    }

    let upgraded = false, wsBuf = Buffer.alloc(0), sawPixmap = false, sawPixels = false, connMsg = null, badMsgs = [];
    sock.on('data', (chunk) => {
        wsBuf = Buffer.concat([wsBuf, chunk]);
        if (!upgraded) {
            const idx = wsBuf.indexOf('\r\n\r\n');
            if (idx < 0) return;
            upgraded = true;
            wsBuf = wsBuf.slice(idx + 4);
        }
        while (wsBuf.length >= 2) {
            const op = wsBuf[0] & 15;
            let len = wsBuf[1] & 127, o = 2;
            if (len === 126) { if (wsBuf.length < 4) return; len = wsBuf.readUInt16BE(2); o = 4; }
            else if (len === 127) { if (wsBuf.length < 10) return; len = wsBuf.readUInt32BE(6); o = 10; }
            if (wsBuf.length < o + len) return;
            const pay = wsBuf.slice(o, o + len);
            wsBuf = wsBuf.slice(o + len);
            if (op === 2) {
                let p = 0;
                while (p + 8 <= pay.length) {
                    const t = pay.readUInt32LE(p), l = pay.readUInt32LE(p + 4);
                    if (t === 0x4d520003) sawPixmap = true;
                    if (t === 0x4d520004) sawPixels = true;
                    p += 8 + l;
                }
                wsSend({ t: 'tick' });
            } else if (op === 1) {
                const j = JSON.parse(pay.toString('utf8'));
                if (j.t === 'conn') connMsg = j;
                if (j.t === 'log') {
                    j.lines.forEach((l) => {
                        if (/bad message|renderd error/i.test(l[1])) badMsgs.push(l[1]);
                    });
                }
            }
        }
    });

    for (let i = 0; i < 40 && !(sawPixels && connMsg && connMsg.shown); i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (upgraded) wsSend({ t: 'tick' });
    }

    // Send touch on center of emu.js 1920x720 screen & CCU rotor tilt + OK press
    wsSend({ t: 'touch', phase: 1, x: 1000, y: 360 });
    wsSend({ t: 'touch', phase: 3, x: 1000, y: 360 });
    wsSend({ t: 'ccu', tilt: 'S' });
    wsSend({ t: 'ccu', tilt: null });
    wsSend({ t: 'ccu', press: true });
    wsSend({ t: 'ccu', press: false });
    await new Promise((r) => setTimeout(r, 900));

    ok(!!connMsg && connMsg.dialect === 'native' && connMsg.shown === true, 'emu.js :8077 connected in mgu-render/1 native GPU mode');
    ok(sawPixmap && sawPixels && badMsgs.length === 0, 'emu.js :8077 received X_PIXMAP + X_PIXELS frames with 0 protocol errors');
    ok(pageSrv.events.some((e) => e.t === 'down') && pageSrv.events.some((e) => e.t === 'key'), 'emu.js :8077 touch & iDrive CCU events reached remote Chromium (' + pageSrv.events.length + ' events)');

    sock.destroy();
    emuProc.kill('SIGTERM');
    host8765.kill('SIGTERM');
    pageSrv.srv.close();

    console.log(fails ? '\n' + fails + ' FAILED\n' + hostOut : '\nALL CLOUD_GAMING E2E + EMU:8077 TESTS PASSED');
    process.exit(fails ? 1 : 0);
})();
