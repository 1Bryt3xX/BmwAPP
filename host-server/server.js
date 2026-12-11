#!/usr/bin/env node
'use strict';
/**
 * host-server/server.js - Remote Headless Browser Server for BMW iDrive 7 MGU.
 *
 * Runs on:
 *   - Windows / Linux / macOS PC (zero npm dependencies required if Chrome or Edge is installed)
 *   - Android Termux (`pkg install x11-repo && pkg install chromium nodejs`)
 *   - Optional Playwright backend (`--playwright` or `USE_PLAYWRIGHT=1`)
 *
 * Endpoints:
 *   GET  /             Diagnostic web dashboard + live preview
 *   GET  /health       JSON status { ok, url, title, fps, quality, width, height, clients, bytesPerSec }
 *   GET  /stream.mjpg  Multipart MJPEG stream (?fps=15&q=58&w=1200&h=390) with TCP backpressure control
 *   POST /input        Touch (down/move/up proportional 0..1), iDrive rotor keys/scroll/focus, Back & URL nav
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { spawn } = require('child_process');
const EventEmitter = require('events');
const CFG = require('./config');

const args = process.argv.slice(2);
function argVal(flag, dflt) {
    const i = args.indexOf(flag);
    return (i >= 0 && i + 1 < args.length) ? args[i + 1] : dflt;
}

const BIND_HOST = argVal('--host', CFG.BIND_HOST);
const PORT = Number(argVal('--port', CFG.PORT));
const START_URL = argVal('--url', CFG.START_URL);
const VP_W = CFG.VIEWPORT.width;
const VP_H = CFG.VIEWPORT.height;

/* ---------------- RFC 6455 Minimal WebSocket Client (for local CDP) ---------------- */
class LocalWsClient extends EventEmitter {
    constructor(wsUrl) {
        super();
        this.url = new URL(wsUrl);
        this.sock = null;
        this.buf = Buffer.alloc(0);
        this.fragOp = 0;
        this.frags = [];
        this._connect();
    }

    _connect() {
        const key = crypto.randomBytes(16).toString('base64');
        const port = Number(this.url.port) || 80;
        const host = this.url.hostname || '127.0.0.1';
        const reqPath = (this.url.pathname || '/') + (this.url.search || '');

        const sock = net.createConnection({ host, port }, () => {
            sock.setNoDelay(true);
            const handshake = [
                'GET ' + reqPath + ' HTTP/1.1',
                'Host: ' + host + ':' + port,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Key: ' + key,
                'Sec-WebSocket-Version: 13',
                '\r\n',
            ].join('\r\n');
            sock.write(handshake);
        });
        this.sock = sock;

        let upgraded = false;
        sock.on('data', (chunk) => {
            this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
            if (!upgraded) {
                const idx = this.buf.indexOf('\r\n\r\n');
                if (idx < 0) return;
                const head = this.buf.slice(0, idx).toString('utf8');
                if (head.indexOf(' 101 ') < 0) {
                    this.emit('error', new Error('WS upgrade failed: ' + head.split('\r\n')[0]));
                    sock.destroy();
                    return;
                }
                upgraded = true;
                this.buf = this.buf.slice(idx + 4);
                this.emit('open');
            }
            this._drainFrames();
        });
        sock.on('error', (e) => this.emit('error', e));
        sock.on('close', () => this.emit('close'));
    }

    _drainFrames() {
        while (this.buf.length >= 2) {
            const b0 = this.buf[0];
            const b1 = this.buf[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let off = 2;

            if (len === 126) {
                if (this.buf.length < 4) return;
                len = this.buf.readUInt16BE(2);
                off = 4;
            } else if (len === 127) {
                if (this.buf.length < 10) return;
                const hi = this.buf.readUInt32BE(2);
                const lo = this.buf.readUInt32BE(6);
                len = hi * 4294967296 + lo;
                off = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (this.buf.length < off + maskLen + len) return;

            let payload = this.buf.slice(off + maskLen, off + maskLen + len);
            if (masked) {
                const mk = this.buf.slice(off, off + 4);
                payload = Buffer.from(payload);
                for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i & 3];
            }
            this.buf = this.buf.slice(off + maskLen + len);

            if (opcode === 0x8) { // Close
                this.close();
                return;
            } else if (opcode === 0x9) { // Ping -> Pong
                this._sendFrame(0xA, payload);
            } else if (opcode === 0xA) {
                // Pong
            } else if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
                if (opcode !== 0x0) {
                    this.fragOp = opcode;
                    this.frags = [payload];
                } else {
                    this.frags.push(payload);
                }
                if (fin) {
                    const full = this.frags.length === 1 ? this.frags[0] : Buffer.concat(this.frags);
                    this.frags = [];
                    if (this.fragOp === 0x1) this.emit('message', full.toString('utf8'));
                    else this.emit('message', full);
                }
            }
        }
    }

    _sendFrame(opcode, data) {
        if (!this.sock || this.sock.destroyed) return;
        const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
        const len = payload.length;
        let headLen = 2;
        if (len >= 65536) headLen = 10;
        else if (len >= 126) headLen = 4;

        const frame = Buffer.allocUnsafe(headLen + 4 + len);
        frame[0] = 0x80 | opcode;
        if (len >= 65536) {
            frame[1] = 0x80 | 127;
            frame.writeUInt32BE(Math.floor(len / 4294967296), 2);
            frame.writeUInt32BE(len >>> 0, 6);
        } else if (len >= 126) {
            frame[1] = 0x80 | 126;
            frame.writeUInt16BE(len, 2);
        } else {
            frame[1] = 0x80 | len;
        }
        const mask = crypto.randomBytes(4);
        mask.copy(frame, headLen);
        for (let i = 0; i < len; i++) {
            frame[headLen + 4 + i] = payload[i] ^ mask[i & 3];
        }
        this.sock.write(frame);
    }

    send(text) { this._sendFrame(0x1, text); }
    close() { if (this.sock && !this.sock.destroyed) this.sock.destroy(); }
}

/* ---------------- Chromium Binary Discovery ---------------- */
function findChromeBinary() {
    if (CFG.CHROME_BIN && fs.existsSync(CFG.CHROME_BIN)) return CFG.CHROME_BIN;
    const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr';
    const candidates = [
        // Android Termux (x11-repo / tur-repo)
        path.join(prefix, 'bin', 'chromium-browser'),
        path.join(prefix, 'bin', 'chromium'),
        '/data/data/com.termux/files/usr/bin/chromium-browser',
        '/data/data/com.termux/files/usr/bin/chromium',
        // Linux
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/snap/bin/chromium',
        // Windows
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
        // macOS
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
    for (const p of candidates) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: 1500 }, (res) => {
            let d = '';
            res.on('data', (c) => (d += c));
            res.on('end', () => {
                try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
            });
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.on('error', reject);
    });
}

/* ---------------- Headless Browser Controller (CDP or Playwright) ---------------- */
class BrowserHost extends EventEmitter {
    constructor() {
        super();
        this.cdp = null; // { send(method, params): Promise }
        this.proc = null;
        this.pwContext = null;
        this.ready = false;
        this.currentUrl = START_URL;
        this.currentTitle = 'Avvio browser...';
        this.streamCfg = Object.assign({}, CFG.STREAM_DEFAULTS);
        this.lastJpeg = null;
        this.lastFrameAt = 0;
        this.framesTotal = 0;
        this.bytesWindow = 0;
        this.bytesPerSec = 0;
        this.capturing = false;
        this.profileDir = path.join(__dirname, '.browser-profile');
        fs.mkdirSync(this.profileDir, { recursive: true });

        setInterval(() => {
            this.bytesPerSec = this.bytesWindow;
            this.bytesWindow = 0;
        }, 1000).unref();
    }

    async start() {
        if (CFG.USE_PLAYWRIGHT) {
            await this._startPlaywright();
        } else {
            await this._startRawChromium();
        }
        await this._initSession();
    }

    async _startPlaywright() {
        console.log('[host] Avvio tramite Playwright Chromium...');
        const { chromium } = require('playwright');
        const ctx = await chromium.launchPersistentContext(this.profileDir, {
            headless: true,
            viewport: { width: VP_W, height: VP_H },
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
        });
        this.pwContext = ctx;
        const page = ctx.pages()[0] || await ctx.newPage();
        const session = await ctx.newCDPSession(page);
        session.on('Page.screencastFrame', (ev) => this._onScreencastFrame(ev));
        session.on('Page.frameNavigated', (ev) => {
            if (ev.frame && !ev.frame.parentId && ev.frame.url) this.currentUrl = ev.frame.url;
        });
        this.cdp = {
            send: (method, params) => session.send(method, params || {}),
        };
    }

    async _startRawChromium() {
        const bin = findChromeBinary();
        if (!bin) {
            throw new Error('Nessun browser Chromium/Chrome/Edge trovato! Imposta CHROME_BIN oppure installa chromium.');
        }
        const cdpPort = 9222 + Math.floor(Math.random() * 400);
        const isTermux = process.platform === 'android' || bin.indexOf('com.termux') >= 0;
        console.log('[host] Browser rilevato: ' + bin + (isTermux ? ' (Termux Android)' : ''));

        const chromeArgs = [
            '--headless=new',
            '--remote-debugging-port=' + cdpPort,
            '--remote-debugging-address=127.0.0.1',
            '--user-data-dir=' + this.profileDir,
            '--window-size=' + VP_W + ',' + VP_H,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
            '--autoplay-policy=no-user-gesture-required',
            '--no-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu-sandbox',
            '--hide-scrollbars',
            '--force-color-profile=srgb',
            'about:blank',
        ];

        this.proc = spawn(bin, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderrLog = '';
        this.proc.stderr.on('data', (d) => {
            stderrLog = (stderrLog + d.toString('utf8')).slice(-800);
        });
        this.proc.on('exit', (code) => {
            if (!this.ready) console.error('[host] Chromium terminato prematuramente (' + code + '): ' + stderrLog);
        });

        // Wait for /json/list to expose the page target
        let target = null;
        for (let attempt = 0; attempt < 50; attempt++) {
            await new Promise((r) => setTimeout(r, 200));
            try {
                const list = await httpGetJson('http://127.0.0.1:' + cdpPort + '/json/list');
                target = Array.isArray(list) && list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
                if (target) break;
            } catch (e) {}
        }
        if (!target) {
            throw new Error('Impossibile collegarsi a Chromium CDP sulla porta ' + cdpPort + '. Log: ' + stderrLog);
        }

        const ws = new LocalWsClient(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });

        let seq = 1;
        const pending = new Map();
        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(raw); } catch (e) { return; }
            if (msg.id) {
                const p = pending.get(msg.id);
                if (p) {
                    pending.delete(msg.id);
                    if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
                    else p.resolve(msg.result || {});
                }
            } else if (msg.method === 'Page.screencastFrame') {
                this._onScreencastFrame(msg.params);
            } else if (msg.method === 'Page.frameNavigated') {
                const f = msg.params && msg.params.frame;
                if (f && !f.parentId && f.url) this.currentUrl = f.url;
            }
        });

        this.cdp = {
            send: (method, params) => new Promise((resolve, reject) => {
                const id = seq++;
                const timer = setTimeout(() => {
                    if (pending.has(id)) {
                        pending.delete(id);
                        reject(new Error('CDP timeout: ' + method));
                    }
                }, 8000);
                pending.set(id, {
                    resolve: (v) => { clearTimeout(timer); resolve(v); },
                    reject: (e) => { clearTimeout(timer); reject(e); },
                });
                ws.send(JSON.stringify({ id, method, params: params || {} }));
            }),
        };
    }

    async _initSession() {
        await this.cdp.send('Page.enable');
        await this.cdp.send('Runtime.enable');
        await this.cdp.send('Emulation.setDeviceMetricsOverride', {
            width: VP_W,
            height: VP_H,
            deviceScaleFactor: 1,
            mobile: false,
        });
        await this.cdp.send('Page.navigate', { url: START_URL });
        this.ready = true;
        await this.applyStreamConfig(this.streamCfg);
        // Periodic keyframe refresh when static & title sync
        setInterval(() => {
            if (!this.ready) return;
            this._syncTitle();
            if (this.listenerCount('frame') > 0 && Date.now() - this.lastFrameAt > 1200) {
                this.captureKeyframe();
            }
        }, 1200).unref();
        setTimeout(() => this.captureKeyframe(), 600);
        console.log('[host] Browser pronto (' + VP_W + 'x' + VP_H + ') -> ' + START_URL);
    }

    async _syncTitle() {
        try {
            const r = await this.cdp.send('Runtime.evaluate', {
                expression: 'JSON.stringify({ t: document.title || "", u: location.href || "" })',
                returnByValue: true,
            });
            if (r && r.result && r.result.value) {
                const info = JSON.parse(r.result.value);
                if (info.t) this.currentTitle = info.t;
                if (info.u) this.currentUrl = info.u;
            }
        } catch (e) {}
    }

    async applyStreamConfig(partial) {
        const next = {
            fps: Math.max(2, Math.min(30, Number(partial.fps) || this.streamCfg.fps)),
            quality: Math.max(20, Math.min(90, Number(partial.quality) || this.streamCfg.quality)),
            width: Math.max(320, Math.min(1600, Number(partial.width) || this.streamCfg.width)),
            height: Math.max(104, Math.min(520, Number(partial.height) || this.streamCfg.height)),
        };
        const changed = next.quality !== this.streamCfg.quality ||
            next.width !== this.streamCfg.width ||
            next.height !== this.streamCfg.height ||
            next.fps !== this.streamCfg.fps;
        this.streamCfg = next;
        if (!this.ready) return;
        if (changed || !this._screencastOn) {
            this._screencastOn = true;
            try { await this.cdp.send('Page.stopScreencast'); } catch (e) {}
            try {
                await this.cdp.send('Page.startScreencast', {
                    format: 'jpeg',
                    quality: next.quality,
                    maxWidth: next.width,
                    maxHeight: next.height,
                    everyNthFrame: 1,
                });
            } catch (e) {}
            this.captureKeyframe();
        }
    }

    _onScreencastFrame(ev) {
        if (!ev || !ev.data) return;
        this.cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
        const buf = Buffer.from(ev.data, 'base64');
        this._publishFrame(buf);
    }

    async captureKeyframe() {
        if (!this.ready || this.capturing) return;
        this.capturing = true;
        try {
            const scale = this.streamCfg.width / VP_W;
            const res = await this.cdp.send('Page.captureScreenshot', {
                format: 'jpeg',
                quality: this.streamCfg.quality,
                clip: { x: 0, y: 0, width: VP_W, height: VP_H, scale },
            });
            if (res && res.data) {
                this._publishFrame(Buffer.from(res.data, 'base64'));
            }
        } catch (e) {
            // ignore transient navigation screenshot error
        } finally {
            this.capturing = false;
        }
    }

    _publishFrame(jpegBuf) {
        if (!jpegBuf || jpegBuf.length < 64) return;
        this.lastJpeg = jpegBuf;
        this.lastFrameAt = Date.now();
        this.framesTotal++;
        this.bytesWindow += jpegBuf.length;
        this.emit('frame', jpegBuf);
    }

    /* ---------------- Input Dispatch (Touch + iDrive Rotor) ---------------- */
    async handleInput(ev) {
        if (!this.ready || !ev || !ev.type) return;

        if (ev.type === 'touch') {
            const nx = ev.nx != null ? Number(ev.nx) : (Number(ev.x) || 0) / VP_W;
            const ny = ev.ny != null ? Number(ev.ny) : (Number(ev.y) || 0) / VP_H;
            const x = Math.round(Math.max(0, Math.min(1, nx)) * VP_W);
            const y = Math.round(Math.max(0, Math.min(1, ny)) * VP_H);
            const ph = Number(ev.phase);
            if (ph === 1) {
                await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
                await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
            } else if (ph === 2) {
                await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
            } else if (ph === 3) {
                await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
                setTimeout(() => this.captureKeyframe(), 80);
            }
            return;
        }

        if (ev.type === 'scroll') {
            const dx = Number(ev.dx) || 0;
            const dy = Number(ev.dy) || 0;
            await this.cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x: Math.round(VP_W / 2),
                y: Math.round(VP_H / 2),
                deltaX: dx,
                deltaY: dy,
            });
            setTimeout(() => this.captureKeyframe(), 80);
            return;
        }

        if (ev.type === 'focus') {
            // Spatial / sequential focus helper for navigating standard websites with the BMW iDrive rotary knob
            const step = Number(ev.delta) >= 0 ? 1 : -1;
            await this.cdp.send('Runtime.evaluate', {
                expression: `(function(step){
                    var list = Array.prototype.slice.call(document.querySelectorAll('a[href],button,input,select,textarea,[role="button"],[tabindex]:not([tabindex="-1"])'))
                        .filter(function(el){ var r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < window.innerHeight; });
                    if (!list.length) return;
                    var idx = list.indexOf(document.activeElement);
                    var next = idx < 0 ? 0 : (idx + step + list.length) % list.length;
                    var target = list[next];
                    if (window.__mguPrevFocus && window.__mguPrevFocus.style) window.__mguPrevFocus.style.outline = '';
                    window.__mguPrevFocus = target;
                    target.focus();
                    target.style.outline = '3px solid #2a8cff';
                    target.style.outlineOffset = '2px';
                })(${step})`,
            });
            setTimeout(() => this.captureKeyframe(), 60);
            return;
        }

        if (ev.type === 'key') {
            const KEY_MAP = {
                ArrowUp:    { key: 'ArrowUp',    code: 'ArrowUp',    vk: 38 },
                ArrowDown:  { key: 'ArrowDown',  code: 'ArrowDown',  vk: 40 },
                ArrowLeft:  { key: 'ArrowLeft',  code: 'ArrowLeft',  vk: 37 },
                ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
                Enter:      { key: 'Enter',      code: 'Enter',      vk: 13, text: '\r' },
                Escape:     { key: 'Escape',     code: 'Escape',     vk: 27 },
                Backspace:  { key: 'Backspace',  code: 'Backspace',  vk: 8 },
                Tab:        { key: 'Tab',        code: 'Tab',        vk: 9 },
            };
            const k = KEY_MAP[ev.key];
            if (!k) return;
            await this.cdp.send('Input.dispatchKeyEvent', {
                type: k.text ? 'rawKeyDown' : 'keyDown',
                key: k.key,
                code: k.code,
                windowsVirtualKeyCode: k.vk,
                nativeVirtualKeyCode: k.vk,
            });
            if (k.text) {
                await this.cdp.send('Input.dispatchKeyEvent', { type: 'char', text: k.text, key: k.key });
            }
            await this.cdp.send('Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: k.key,
                code: k.code,
                windowsVirtualKeyCode: k.vk,
                nativeVirtualKeyCode: k.vk,
            });
            if (ev.key === 'Enter') {
                // Also trigger .click() if an anchor/button is focused via rotor focus mode
                await this.cdp.send('Runtime.evaluate', {
                    expression: `(function(){
                        var el = document.activeElement;
                        if (el && el !== document.body && typeof el.click === 'function' && /^(A|BUTTON|SUMMARY)$/i.test(el.tagName)) el.click();
                    })()`,
                }).catch(() => {});
            }
            setTimeout(() => this.captureKeyframe(), 90);
            return;
        }

        if (ev.type === 'back') {
            await this.handleInput({ type: 'key', key: 'Escape' });
            try {
                const hist = await this.cdp.send('Page.getNavigationHistory');
                if (hist && hist.currentIndex > 0 && hist.entries && hist.entries[hist.currentIndex - 1]) {
                    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: hist.entries[hist.currentIndex - 1].id });
                }
            } catch (e) {}
            setTimeout(() => this.captureKeyframe(), 150);
            return;
        }

        if (ev.type === 'nav') {
            if (ev.action === 'reload') {
                await this.cdp.send('Page.reload', {});
            } else if (ev.action === 'home') {
                await this.cdp.send('Page.navigate', { url: START_URL });
            } else if (ev.action === 'goto' && ev.url) {
                let u = String(ev.url).trim();
                if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
                await this.cdp.send('Page.navigate', { url: u });
            } else if (ev.action === 'bookmark') {
                const bm = CFG.BOOKMARKS.find((b) => b.id === ev.id) || CFG.BOOKMARKS[Number(ev.index) || 0];
                if (bm) await this.cdp.send('Page.navigate', { url: bm.url });
            }
            setTimeout(() => this.captureKeyframe(), 300);
        }
    }

    async stop() {
        this.ready = false;
        if (this.pwContext) {
            try { await this.pwContext.close(); } catch (e) {}
            this.pwContext = null;
        }
        if (this.proc) {
            try { this.proc.kill('SIGTERM'); } catch (e) {}
            this.proc = null;
        }
    }
}

/* ---------------- HTTP + MJPEG Server ---------------- */
const host = new BrowserHost();
const clients = new Set();

function listLocalIps() {
    const out = ['127.0.0.1'];
    try {
        const nets = os.networkInterfaces();
        Object.keys(nets).forEach((name) => {
            (nets[name] || []).forEach((n) => {
                if (n.family === 'IPv4' && !n.internal) out.push(n.address + ' (' + name + ')');
            });
        });
    } catch (e) {}
    return out;
}

const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1:' + PORT);
    const pathname = parsed.pathname;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    if (req.method === 'GET' && pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
            ok: host.ready,
            url: host.currentUrl,
            title: host.currentTitle,
            viewport: CFG.VIEWPORT,
            stream: host.streamCfg,
            bookmarks: CFG.BOOKMARKS,
            clients: clients.size,
            framesTotal: host.framesTotal,
            bytesPerSec: host.bytesPerSec,
        }));
        return;
    }

    if (req.method === 'GET' && pathname === '/frame.jpg') {
        if (!host.lastJpeg) {
            host.captureKeyframe();
            res.writeHead(503, { 'Content-Type': 'text/plain' });
            res.end('Warming up');
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': host.lastJpeg.length,
            'Cache-Control': 'no-store',
        });
        res.end(host.lastJpeg);
        return;
    }

    if (req.method === 'GET' && pathname === '/stream.mjpg') {
        const qFps = Number(parsed.searchParams.get('fps')) || host.streamCfg.fps;
        const qQual = Number(parsed.searchParams.get('q')) || host.streamCfg.quality;
        const qW = Number(parsed.searchParams.get('w')) || host.streamCfg.width;
        const qH = Number(parsed.searchParams.get('h')) || Math.round(qW * (VP_H / VP_W));

        host.applyStreamConfig({ fps: qFps, quality: qQual, width: qW, height: qH }).catch(() => {});

        res.writeHead(200, {
            'Content-Type': 'multipart/x-mixed-replace; boundary=mguframe',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'Pragma': 'no-cache',
            'Connection': 'keep-alive',
        });
        if (req.socket) req.socket.setNoDelay(true);

        const minGapMs = Math.max(33, Math.round(1000 / Math.max(2, Math.min(30, qFps))));
        let lastSentAt = 0;

        const sendJpeg = (buf) => {
            if (res.writableEnded || res.destroyed) return;
            const now = Date.now();
            if (now - lastSentAt < minGapMs) return;
            // Drop frame if TCP send buffer is backed up (prevents latency build-up over Wi-Fi / Tailscale)
            if (res.socket && res.socket.bufferSize > 65536) return;
            lastSentAt = now;
            const head = '--mguframe\r\nContent-Type: image/jpeg\r\nContent-Length: ' + buf.length + '\r\n\r\n';
            res.write(head);
            res.write(buf);
            res.write('\r\n');
        };

        clients.add(sendJpeg);
        host.on('frame', sendJpeg);
        if (host.lastJpeg) sendJpeg(host.lastJpeg);
        else host.captureKeyframe();

        const cleanup = () => {
            clients.delete(sendJpeg);
            host.removeListener('frame', sendJpeg);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
        return;
    }

    if (req.method === 'POST' && pathname === '/input') {
        let body = '';
        req.on('data', (c) => { if (body.length < 16384) body += c; });
        req.on('end', async () => {
            try {
                const ev = JSON.parse(body || '{}');
                await host.handleInput(ev);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end('{"ok":true}');
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: e.message }));
            }
        });
        return;
    }

    if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>BMW MGU Remote Browser Host</title>
<style>body{background:#0b0f17;color:#e2e8f0;font-family:system-ui,sans-serif;margin:24px}
img{max-width:100%;border:2px solid #2a8cff;border-radius:10px;background:#000}
.bar{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
button,input{padding:8px 12px;border-radius:8px;border:1px solid #334155;background:#162032;color:#fff}</style></head>
<body><h2>BMW iDrive 7 Remote Browser Host (${VP_W}x${VP_H})</h2>
<div class="bar">
  <input id="u" style="min-width:320px" value="${START_URL}">
  <button onclick="nav('goto',document.getElementById('u').value)">Vai</button>
  <button onclick="post({type:'back'})">Back</button>
  <button onclick="nav('reload')">Ricarica</button>
  <button onclick="nav('home')">AirConsole Home</button>
</div>
<img id="v" src="/stream.mjpg">
<script>
function post(b){fetch('/input',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});}
function nav(a,u){post({type:'nav',action:a,url:u});}
const v=document.getElementById('v');
v.addEventListener('mousedown',e=>{const r=v.getBoundingClientRect();post({type:'touch',phase:1,nx:(e.clientX-r.left)/r.width,ny:(e.clientY-r.top)/r.height});});
v.addEventListener('mouseup',e=>{const r=v.getBoundingClientRect();post({type:'touch',phase:3,nx:(e.clientX-r.left)/r.width,ny:(e.clientY-r.top)/r.height});});
</script></body></html>`);
        return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
});

(async () => {
    try {
        // Bind the HTTP port FIRST so we fail fast on EADDRINUSE without spawning an orphan Chromium
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(PORT, BIND_HOST, () => {
                server.removeListener('error', reject);
                resolve();
            });
        });
        server.on('error', (e) => console.error('[host] HTTP server error:', e.message));

        await host.start();
        console.log('==========================================================');
        console.log(' BMW MGU Remote Browser Host ATTIVO su ' + BIND_HOST + ':' + PORT);
        console.log(' Indirizzi raggiungibili: ' + listLocalIps().join(' , '));
        console.log(' Stream MJPEG : http://127.0.0.1:' + PORT + '/stream.mjpg');
        console.log(' Health JSON  : http://127.0.0.1:' + PORT + '/health');
        console.log('==========================================================');
    } catch (e) {
        if (e && e.code === 'EADDRINUSE') {
            console.error('[host] ERRORE: La porta ' + PORT + ' e\' gia\' occupata da un altro programma.');
            console.error('       Avvia con un\'altra porta: node host-server/server.js --port 8766');
        } else {
            console.error('[host] ERRORE AVVIO:', e.message);
        }
        await host.stop();
        process.exit(1);
    }
})();

process.on('SIGINT', async () => { await host.stop(); process.exit(0); });
process.on('SIGTERM', async () => { await host.stop(); process.exit(0); });

