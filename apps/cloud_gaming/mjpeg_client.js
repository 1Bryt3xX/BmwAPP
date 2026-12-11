'use strict';
/**
 * mjpeg_client.js - Client Auto-Riconnessione per Browser Remoto (Strict Node 8).
 *
 * Modalita' 1 (BMW con strumento mgu-videodec attivo su /run/mgu-videodec/ctl.sock):
 *   - Delego lo stream video (HTTP o HTTPS es. GitHub Codespaces *.app.github.dev) a mgu-videodec,
 *     che usa il DNS di mgu-uplink + cacert.pem + ffmpeg -> /dev/shm/mgu-video-dashcam (MGVF zero-copy GPU!).
 *   - Delego /input e /health al relay HTTP/HTTPS keep-alive di mgu-videodec.
 *
 * Modalita' 2 (Fallback PC emu.js o senza mgu-videodec):
 *   - Stream diretto HTTP/HTTPS MJPEG decodificato in JS.
 */

var fs = require('fs');
var http = require('http');
var https = require('https');
var net = require('net');
var urlMod = require('url');
var EventEmitter = require('events');
var util = require('util');
var CFG = require('./config');

var CTL_SOCK = process.env.MGU_VIDEODEC_SOCK || '/run/mgu-videodec/ctl.sock';
var CRLF2 = Buffer.from('\r\n\r\n');
var MAX_BUF_BYTES = 1572864;

function normalizeBaseUrl(target) {
    var s = String(target || '').trim().replace(/\/+$/, '');
    if (!s) return 'http://127.0.0.1:8765';
    if (s.indexOf('http://') === 0 || s.indexOf('https://') === 0) return s;
    if (s.indexOf(':') >= 0) return 'http://' + s;
    return 'http://' + s + ':' + CFG.SERVER_PORT;
}

function MjpegClient(opts, log) {
    EventEmitter.call(this);
    opts = opts || {};
    this.log = log;
    this.baseUrl = normalizeBaseUrl(opts.baseUrl || (opts.host ? (opts.host + ':' + (opts.port || CFG.SERVER_PORT)) : CFG.SERVER_HOST));
    this.parsedBase = urlMod.parse(this.baseUrl);
    this.host = this.parsedBase.hostname || CFG.SERVER_HOST;
    this.port = Number(this.parsedBase.port) || (this.parsedBase.protocol === 'https:' ? 443 : 80);

    this.fps = Number(opts.fps) || 15;
    this.quality = Number(opts.quality) || 58;
    this.width = Number(opts.width) || 1200;
    this.height = Number(opts.height) || 390;

    this.running = false;
    this.paused = false;
    this.state = 'DISCONNECTED';
    this.lastError = null;
    this.reconnects = 0;
    this.backoffMs = CFG.RECONNECT_MIN_MS;

    // Stato strumento mgu-videodec (GPU zero-copy)
    this.ctlSock = null;
    this.ctlConnected = false;
    this.ctlBuf = '';
    this.ctlRetry = null;
    this.zeroCopyActive = false;
    this.shmPath = '/dev/shm/mgu-video-dashcam';
    this.hevcReady = false;
    this.httpSeq = 1;
    this.httpPending = {};

    // Fallback MJPEG diretto (PC / senza tool)
    this.req = null;
    this.retryTimer = null;
    this.watchdogTimer = null;
    this.healthTimer = null;
    this.acc = Buffer.alloc(0);
    this.expectBytes = -1;
    this.latestJpeg = null;
    this.latestSeq = 0;

    this.lastDataAt = 0;
    this.rxBytesWin = 0;
    this.rxFpsWin = 0;
    this.kbps = 0;
    this.rxFps = 0;
    this.framesReceived = 0;
    this.remoteUrl = '';
    this.remoteTitle = '';
    this.pingMs = null;

    this.inputAgent = new http.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 10000 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 10000 });
    this.lastMoveSentAt = 0;
    this.pendingMove = null;
    this.moveTimer = null;

    var self = this;
    this.statsTimer = setInterval(function () {
        self.kbps = Math.round((self.rxBytesWin * 8) / 1000);
        if (!self.zeroCopyActive) {
            self.rxFps = self.rxFpsWin;
        }
        self.rxBytesWin = 0;
        self.rxFpsWin = 0;
    }, 1000);
    if (this.statsTimer.unref) this.statsTimer.unref();

    if (process.platform !== 'win32') {
        this._connectCtl();
    }
}
util.inherits(MjpegClient, EventEmitter);

MjpegClient.prototype._connectCtl = function () {
    var self = this;
    if (!fs.existsSync(CTL_SOCK)) {
        self.ctlRetry = setTimeout(function () { self._connectCtl(); }, 3000);
        return;
    }
    var s = net.createConnection(CTL_SOCK);
    self.ctlSock = s;
    s.on('connect', function () {
        self.ctlConnected = true;
        self.ctlBuf = '';
        if (self.log) self.log.info('cloud_gaming: mgu-videodec connected');
        self._sendCtl({ op: 'status' });
        if (self.running && !self.paused) {
            self._abortReq();
            self._startZeroCopyStream();
        }
    });
    s.on('data', function (chunk) {
        self.ctlBuf += chunk.toString('utf8');
        var idx;
        while ((idx = self.ctlBuf.indexOf('\n')) >= 0) {
            var line = self.ctlBuf.slice(0, idx).trim();
            self.ctlBuf = self.ctlBuf.slice(idx + 1);
            if (!line) continue;
            try {
                var msg = JSON.parse(line);
                if (msg.ev === 'state') {
                    self._onCtlState(msg);
                } else if (msg.ev === 'http_res') {
                    var cb = self.httpPending[msg.id];
                    if (cb) {
                        delete self.httpPending[msg.id];
                        cb(msg);
                    }
                }
            } catch (e) {}
        }
    });
    s.on('error', function () {});
    s.on('close', function () {
        self.ctlSock = null;
        self.ctlConnected = false;
        self.zeroCopyActive = false;
        self.ctlRetry = setTimeout(function () { self._connectCtl(); }, 3000);
    });
};

MjpegClient.prototype._sendCtl = function (obj) {
    if (!this.ctlSock || !this.ctlConnected) return false;
    try {
        this.ctlSock.write(JSON.stringify(obj) + '\n');
        return true;
    } catch (e) {
        return false;
    }
};

MjpegClient.prototype._onCtlState = function (st) {
    this.hevcReady = !!st.hevcReady;
    if (st.shmPath) this.shmPath = st.shmPath;
    if (!this.running || this.paused) return;

    if (st.playing && st.backend === 'ffmpeg-mgvf') {
        this.zeroCopyActive = true;
        this.state = 'STREAMING';
        this.lastError = null;
        this.lastDataAt = Date.now();
        this.rxFps = Number(st.fps) || this.rxFps || 24;
        this.framesReceived++;
        this.emit('status', this.state);
    } else if (st.error) {
        this.zeroCopyActive = false;
        this.state = 'DISCONNECTED';
        this.lastError = st.error;
        this.emit('status', this.state);
    }
};

MjpegClient.prototype.configure = function (cfg) {
    cfg = cfg || {};
    var changed = false;
    var nextBase = cfg.baseUrl ? normalizeBaseUrl(cfg.baseUrl) : (cfg.host ? normalizeBaseUrl(cfg.host + ':' + (cfg.port || CFG.SERVER_PORT)) : null);
    if (nextBase && nextBase !== this.baseUrl) {
        this.baseUrl = nextBase;
        this.parsedBase = urlMod.parse(this.baseUrl);
        this.host = this.parsedBase.hostname || CFG.SERVER_HOST;
        this.port = Number(this.parsedBase.port) || (this.parsedBase.protocol === 'https:' ? 443 : 80);
        changed = true;
    }
    if (cfg.fps && Number(cfg.fps) !== this.fps) { this.fps = Number(cfg.fps); changed = true; }
    if (cfg.quality && Number(cfg.quality) !== this.quality) { this.quality = Number(cfg.quality); changed = true; }
    if (cfg.width && Number(cfg.width) !== this.width) { this.width = Number(cfg.width); changed = true; }
    if (cfg.height && Number(cfg.height) !== this.height) { this.height = Number(cfg.height); changed = true; }

    if (changed && this.running && !this.paused) {
        this.backoffMs = CFG.RECONNECT_MIN_MS;
        this.reconnectNow();
    }
};

MjpegClient.prototype.start = function () {
    if (this.running) return;
    this.running = true;
    this.paused = false;
    var self = this;

    this.watchdogTimer = setInterval(function () {
        if (!self.running || self.paused) return;
        if (!self.zeroCopyActive && self.state === 'STREAMING' && Date.now() - self.lastDataAt > CFG.STREAM_STALL_MS) {
            self.lastError = 'Segnale in stallo (>6s), riconnessione...';
            self.reconnectNow();
        }
    }, 2000);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();

    this.healthTimer = setInterval(function () {
        if (self.running && !self.paused) self.pollHealth();
    }, 2500);
    if (this.healthTimer.unref) this.healthTimer.unref();

    this._connect();
    this.pollHealth();
};

MjpegClient.prototype.setPaused = function (on) {
    on = !!on;
    if (this.paused === on) return;
    this.paused = on;
    if (on) {
        this._abortReq();
        if (this.ctlConnected) this._sendCtl({ op: 'stop' });
        this.zeroCopyActive = false;
        if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
        this.state = 'PAUSED';
        this.emit('status', this.state);
    } else if (this.running) {
        this.backoffMs = CFG.RECONNECT_MIN_MS;
        this._connect();
    }
};

MjpegClient.prototype.reconnectNow = function () {
    if (!this.running || this.paused) return;
    this._abortReq();
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this._connect();
};

MjpegClient.prototype._abortReq = function () {
    if (this.req) {
        var r = this.req;
        this.req = null;
        try { r.abort(); } catch (e) {}
    }
    this.acc = Buffer.alloc(0);
    this.expectBytes = -1;
};

MjpegClient.prototype._scheduleRetry = function (why) {
    if (!this.running || this.paused) return;
    this._abortReq();
    this.state = 'DISCONNECTED';
    if (why) this.lastError = why;
    this.emit('status', this.state);
    if (this.retryTimer) return;

    var delay = this.backoffMs;
    this.backoffMs = Math.min(CFG.RECONNECT_MAX_MS, Math.round(this.backoffMs * 1.6));
    var self = this;
    this.retryTimer = setTimeout(function () {
        self.retryTimer = null;
        self.reconnects++;
        self._connect();
    }, delay);
};

MjpegClient.prototype._streamUrl = function () {
    return this.baseUrl + '/stream.mjpg?fps=' + this.fps + '&q=' + this.quality + '&w=' + this.width + '&h=' + this.height;
};

MjpegClient.prototype._startZeroCopyStream = function () {
    this.state = 'CONNECTING';
    this.lastError = null;
    this._sendCtl({ op: 'play', source: this._streamUrl(), isLive: true });
    this.emit('status', this.state);
};

MjpegClient.prototype._connect = function () {
    if (!this.running || this.paused) return;
    if (this.ctlConnected && this.hevcReady) {
        this._startZeroCopyStream();
        return;
    }
    if (this.req) return;

    this.state = 'CONNECTING';
    this.emit('status', this.state);

    var streamPath = '/stream.mjpg?fps=' + this.fps + '&q=' + this.quality + '&w=' + this.width + '&h=' + this.height;
    var self = this;
    var isHttps = this.parsedBase.protocol === 'https:';
    var mod = isHttps ? https : http;

    var req = mod.get({
        hostname: this.host,
        port: this.port,
        path: streamPath,
        timeout: 5000
    }, function (res) {
        if (self.req !== req) return;
        if (res.statusCode !== 200) {
            res.resume();
            self._scheduleRetry('HTTP ' + res.statusCode);
            return;
        }
        self.state = 'STREAMING';
        self.lastError = null;
        self.backoffMs = CFG.RECONNECT_MIN_MS;
        self.lastDataAt = Date.now();
        self.emit('status', self.state);

        res.on('data', function (chunk) {
            if (self.req !== req) return;
            self.lastDataAt = Date.now();
            self.rxBytesWin += chunk.length;
            self._onChunk(chunk);
        });
        res.on('end', function () {
            if (self.req === req) self._scheduleRetry('Stream chiuso dal server');
        });
        res.on('error', function (err) {
            if (self.req === req) self._scheduleRetry(err.code || err.message);
        });
    });

    req.on('socket', function (sock) {
        if (sock && sock.setNoDelay) sock.setNoDelay(true);
    });
    req.on('timeout', function () {
        if (self.req === req) self._scheduleRetry('Timeout connessione ' + self.baseUrl);
    });
    req.on('error', function (err) {
        if (self.req === req) self._scheduleRetry(err.code || err.message);
    });

    this.req = req;
};

MjpegClient.prototype._onChunk = function (chunk) {
    if (this.acc.length + chunk.length > MAX_BUF_BYTES) {
        this.acc = Buffer.alloc(0);
        this.expectBytes = -1;
    }
    this.acc = this.acc.length ? Buffer.concat([this.acc, chunk]) : chunk;

    while (this.acc.length > 0) {
        if (this.expectBytes < 0) {
            var hEnd = this.acc.indexOf(CRLF2);
            if (hEnd < 0) {
                if (this.acc.length > 4096) this.acc = this.acc.slice(-512);
                return;
            }
            var headerText = this.acc.slice(0, hEnd).toString('ascii');
            this.acc = this.acc.slice(hEnd + 4);
            var m = /Content-Length:\s*(\d+)/i.exec(headerText);
            if (!m) continue;
            var len = parseInt(m[1], 10);
            if (!(len > 0 && len < MAX_BUF_BYTES)) continue;
            this.expectBytes = len;
        }

        if (this.acc.length < this.expectBytes) return;

        var jpeg = this.acc.slice(0, this.expectBytes);
        var skip = this.expectBytes;
        if (this.acc.length >= skip + 2 && this.acc[skip] === 13 && this.acc[skip + 1] === 10) {
            skip += 2;
        }
        this.acc = this.acc.slice(skip);
        this.expectBytes = -1;

        if (jpeg.length > 64 && jpeg[0] === 0xFF && jpeg[1] === 0xD8) {
            this.latestJpeg = jpeg;
            this.latestSeq = (this.latestSeq + 1) >>> 0;
            this.framesReceived++;
            this.rxFpsWin++;
            this.emit('jpeg');
        }
    }
};

MjpegClient.prototype.consumeJpeg = function () {
    var f = this.latestJpeg;
    this.latestJpeg = null;
    return f;
};

MjpegClient.prototype._httpViaCtl = function (method, pathStr, bodyStr, cb) {
    var self = this;
    var id = self.httpSeq++;
    var timer = setTimeout(function () {
        delete self.httpPending[id];
        if (cb) cb({ status: 0, body: '', error: 'timeout' });
    }, 6000);
    self.httpPending[id] = function (res) {
        clearTimeout(timer);
        if (cb) cb(res);
    };
    self._sendCtl({
        op: 'http',
        id: id,
        method: method,
        url: self.baseUrl + pathStr,
        body: bodyStr
    });
};

MjpegClient.prototype.pollHealth = function () {
    var t0 = Date.now();
    var self = this;

    if (self.ctlConnected) {
        self._httpViaCtl('GET', '/health', null, function (res) {
            if (res && res.status === 200) {
                self.pingMs = Date.now() - t0;
                try {
                    var j = JSON.parse(res.body);
                    if (j && j.url) self.remoteUrl = j.url;
                    if (j && j.title) self.remoteTitle = j.title;
                } catch (e) {}
            }
        });
        return;
    }

    var isHttps = self.parsedBase.protocol === 'https:';
    var mod = isHttps ? https : http;
    var req = mod.get({
        hostname: self.host,
        port: self.port,
        path: '/health',
        agent: isHttps ? self.httpsAgent : self.inputAgent,
        timeout: 2000
    }, function (res) {
        var d = '';
        res.on('data', function (c) { if (d.length < 16384) d += c; });
        res.on('end', function () {
            self.pingMs = Date.now() - t0;
            try {
                var j = JSON.parse(d);
                if (j && j.url) self.remoteUrl = j.url;
                if (j && j.title) self.remoteTitle = j.title;
            } catch (e) {}
        });
    });
    req.on('timeout', function () { try { req.abort(); } catch (e) {} });
    req.on('error', function () {});
};

MjpegClient.prototype.sendInput = function (payload) {
    if (!this.running || this.paused) return;

    if (payload && payload.type === 'touch' && payload.phase === 2) {
        var now = Date.now();
        if (now - this.lastMoveSentAt < 40) {
            this.pendingMove = payload;
            if (!this.moveTimer) {
                var self = this;
                this.moveTimer = setTimeout(function () {
                    self.moveTimer = null;
                    if (self.pendingMove) {
                        var pm = self.pendingMove;
                        self.pendingMove = null;
                        self._postInput(pm);
                    }
                }, 40);
            }
            return;
        }
        this.lastMoveSentAt = now;
    } else if (payload && payload.type === 'touch' && payload.phase === 3) {
        if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = null; }
        this.pendingMove = null;
    }

    this._postInput(payload);
};

MjpegClient.prototype._postInput = function (payload) {
    var bodyStr = JSON.stringify(payload);
    if (this.ctlConnected) {
        this._httpViaCtl('POST', '/input', bodyStr);
        return;
    }

    var body = Buffer.from(bodyStr, 'utf8');
    var isHttps = this.parsedBase.protocol === 'https:';
    var mod = isHttps ? https : http;
    var req = mod.request({
        hostname: this.host,
        port: this.port,
        path: '/input',
        method: 'POST',
        agent: isHttps ? this.httpsAgent : this.inputAgent,
        timeout: 2500,
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': body.length
        }
    }, function (res) {
        res.resume();
    });
    req.on('timeout', function () { try { req.abort(); } catch (e) {} });
    req.on('error', function () {});
    req.write(body);
    req.end();
};

MjpegClient.prototype.destroy = function () {
    this.running = false;
    this._abortReq();
    if (this.ctlConnected) this._sendCtl({ op: 'stop' });
    if (this.ctlSock) { try { this.ctlSock.destroy(); } catch (e) {} this.ctlSock = null; }
    if (this.ctlRetry) clearTimeout(this.ctlRetry);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.moveTimer) clearTimeout(this.moveTimer);
    if (this.inputAgent && this.inputAgent.destroy) this.inputAgent.destroy();
    if (this.httpsAgent && this.httpsAgent.destroy) this.httpsAgent.destroy();
};

module.exports = { MjpegClient: MjpegClient };
