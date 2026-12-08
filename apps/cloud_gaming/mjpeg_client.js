'use strict';
/**
 * mjpeg_client.js - Lightweight Auto-Reconnecting MJPEG & Input Client (Strict Node 8).
 *
 * Connects to host-server/server.js over HTTP:
 *   - GET  /stream.mjpg?fps=&q=&w=&h=  (multipart/x-mixed-replace with Content-Length)
 *   - POST /input                      (keep-alive HTTP agent for low-latency touch & rotor events)
 *   - GET  /health                     (periodic status sync: page title, URL, server FPS)
 */

var http = require('http');
var EventEmitter = require('events');
var util = require('util');
var CFG = require('./config');

var CRLF2 = Buffer.from('\r\n\r\n');
var MAX_BUF_BYTES = 1572864; // 1.5 MB safety cap so a malformed stream can never bloat MGU RAM

function MjpegClient(opts, log) {
    EventEmitter.call(this);
    opts = opts || {};
    this.log = log;
    this.host = opts.host || CFG.SERVER_HOST;
    this.port = Number(opts.port) || CFG.SERVER_PORT;
    this.fps = Number(opts.fps) || 15;
    this.quality = Number(opts.quality) || 58;
    this.width = Number(opts.width) || 1200;
    this.height = Number(opts.height) || 390;

    this.running = false;
    this.paused = false;
    this.state = 'DISCONNECTED'; // 'DISCONNECTED' | 'CONNECTING' | 'STREAMING' | 'PAUSED'
    this.lastError = null;
    this.reconnects = 0;
    this.backoffMs = CFG.RECONNECT_MIN_MS;

    this.req = null;
    this.retryTimer = null;
    this.watchdogTimer = null;
    this.healthTimer = null;

    // Stream parsing state
    this.acc = Buffer.alloc(0);
    this.expectBytes = -1;

    // Latest unconsumed JPEG frame (mailbox of size 1: drops stale frames automatically!)
    this.latestJpeg = null;
    this.latestSeq = 0;

    // Live metrics
    this.lastDataAt = 0;
    this.rxBytesWin = 0;
    this.rxFpsWin = 0;
    this.kbps = 0;
    this.rxFps = 0;
    this.framesReceived = 0;
    this.remoteUrl = '';
    this.remoteTitle = '';
    this.pingMs = null;

    // Keep-alive agent for low-latency input POSTs
    this.inputAgent = new http.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 10000 });
    this.lastMoveSentAt = 0;
    this.pendingMove = null;
    this.moveTimer = null;

    var self = this;
    this.statsTimer = setInterval(function () {
        self.kbps = Math.round((self.rxBytesWin * 8) / 1000);
        self.rxFps = self.rxFpsWin;
        self.rxBytesWin = 0;
        self.rxFpsWin = 0;
    }, 1000);
    if (this.statsTimer.unref) this.statsTimer.unref();
}
util.inherits(MjpegClient, EventEmitter);

MjpegClient.prototype.configure = function (cfg) {
    cfg = cfg || {};
    var changed = false;
    if (cfg.host && cfg.host !== this.host) { this.host = cfg.host; changed = true; }
    if (cfg.port && Number(cfg.port) !== this.port) { this.port = Number(cfg.port); changed = true; }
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
        if (self.state === 'STREAMING' && Date.now() - self.lastDataAt > CFG.STREAM_STALL_MS) {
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

MjpegClient.prototype._connect = function () {
    if (!this.running || this.paused || this.req) return;
    this.state = 'CONNECTING';
    this.emit('status', this.state);

    var streamPath = '/stream.mjpg?fps=' + this.fps + '&q=' + this.quality + '&w=' + this.width + '&h=' + this.height;
    var self = this;

    var req = http.get({
        host: this.host,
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
        if (self.req === req) self._scheduleRetry('Timeout connessione ' + self.host + ':' + self.port);
    });
    req.on('error', function (err) {
        if (self.req === req) self._scheduleRetry(err.code || err.message);
    });

    this.req = req;
};

MjpegClient.prototype._onChunk = function (chunk) {
    if (this.acc.length + chunk.length > MAX_BUF_BYTES) {
        // Reset accumulator if corrupted boundary occurs so RAM stays bounded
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

/** Takes and clears the newest JPEG frame (returns null if no new frame arrived since last consume). */
MjpegClient.prototype.consumeJpeg = function () {
    var f = this.latestJpeg;
    this.latestJpeg = null;
    return f;
};

MjpegClient.prototype.pollHealth = function () {
    var t0 = Date.now();
    var self = this;
    var req = http.get({
        host: this.host,
        port: this.port,
        path: '/health',
        agent: this.inputAgent,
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

    // Rate-limit continuous touch drag (phase 2) to ~25 Hz so Tailscale / Wi-Fi never floods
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
    var body = Buffer.from(JSON.stringify(payload), 'utf8');
    var req = http.request({
        host: this.host,
        port: this.port,
        path: '/input',
        method: 'POST',
        agent: this.inputAgent,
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
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.moveTimer) clearTimeout(this.moveTimer);
    if (this.inputAgent && this.inputAgent.destroy) this.inputAgent.destroy();
};

module.exports = { MjpegClient: MjpegClient };
