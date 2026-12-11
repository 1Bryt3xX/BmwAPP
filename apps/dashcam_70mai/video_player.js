'use strict';
/**
 * video_player.js - Client IPC su base RideTube per lo strumento nativo `mgu-videodec` (Node 8 stretto).
 *
 * Come funziona in auto (BMW iDrive 7 / MGU Store):
 *   1. Si collega al socket Unix `/run/mgu-videodec/ctl.sock` esposto dallo strumento `mgu-videodec`
 *      (installato automaticamente come dipendenza `"requires": { "mgu-videodec": "1.0.0" }`).
 *   2. Il demone `mgu-videodec` decodifica i video in zero-copy direttamente nel Video Layer GPU di `mgu-render`:
 *      - File MP4 H.264: decodifica hardware GPU Intel HD 505 istantanea tramite `ytdec` di RideTube
 *        (`/dev/shm/mgu-video-ridetube`) senza scaricare nulla!
 *      - File MP4 4K H.265 (HEVC) e Live RTSP: decodifica nel buffer MGVF `/dev/shm/mgu-video-dashcam`
 *        usando il modulo HEVC/RTSP gestito dallo strumento root (con DNS `mgu-uplink` + TLS `mgu-python`).
 *   3. Su PC Windows (`emu.js`), se il socket Unix non esiste ma `ffmpeg.exe` e' installato, mantiene un
 *      fallback locale RGBA per testare l'interfaccia sul computer.
 */

var fs = require('fs');
var net = require('net');
var childProc = require('child_process');

var CTL_SOCK = process.env.MGU_VIDEODEC_SOCK || '/run/mgu-videodec/ctl.sock';

function detectPcFfmpeg() {
    if (process.platform !== 'win32') return null;
    try {
        var r = childProc.spawnSync('where', ['ffmpeg'], { encoding: 'utf8', timeout: 1000 });
        if (r && r.status === 0 && r.stdout) {
            var lines = r.stdout.split(/\r?\n/);
            for (var i = 0; i < lines.length; i++) {
                if (lines[i].trim()) return lines[i].trim();
            }
        }
    } catch (e) {}
    return null;
}

function VideoPlayer(log) {
    this.log = log;
    this.sock = null;
    this.connected = false;
    this.inbuf = '';
    this.retryTimer = null;
    this.closed = false;

    // Stato ricevuto dal demone mgu-videodec
    this.toolConnected = false;
    this.ytdecReady = false;
    this.hevcReady = false;
    this.installing = false;
    this.installProgress = 0;
    this.installError = null;

    this.state = 'STOPPED'; // 'STOPPED' | 'STARTING' | 'PLAYING' | 'PAUSED' | 'ERROR'
    this.backend = 'idle';
    this.codec = '';
    this.shmPath = '/dev/shm/mgu-video-ridetube';
    this.sourceUrl = '';
    this.sourceLabel = '';
    this.isLive = false;
    this.posMs = 0;
    this.durationMs = 0;
    this.fps = 0;
    this.w = 1280;
    this.h = 720;
    this.lastError = null;

    // Callback di cambio stato / frame fallback PC
    this.onState = null;
    this.onPcFrame = null;
    this.pcFfmpeg = detectPcFfmpeg();
    this.pcProc = null;

    if (process.platform !== 'win32') {
        this.connect();
    }
}

VideoPlayer.prototype.connect = function () {
    var self = this;
    if (self.closed || self.sock) return;

    var s = net.createConnection(CTL_SOCK);
    self.sock = s;

    s.on('connect', function () {
        self.connected = true;
        self.toolConnected = true;
        self.inbuf = '';
        if (self.log) self.log.info('mgu-videodec connected: ' + CTL_SOCK);
        self._send({ op: 'status' });
        if (self.onState) self.onState();
    });

    s.on('data', function (chunk) {
        self.inbuf += chunk.toString('utf8');
        var idx;
        while ((idx = self.inbuf.indexOf('\n')) >= 0) {
            var line = self.inbuf.slice(0, idx).trim();
            self.inbuf = self.inbuf.slice(idx + 1);
            if (!line) continue;
            try {
                var msg = JSON.parse(line);
                if (msg && msg.ev === 'state') {
                    self._applyDaemonState(msg);
                }
            } catch (e) {}
        }
    });

    s.on('error', function () {
        // gestito su close con retry silenzioso
    });

    s.on('close', function () {
        self.sock = null;
        self.connected = false;
        self.toolConnected = false;
        if (self.onState) self.onState();
        if (!self.closed) {
            self.retryTimer = setTimeout(function () {
                self.retryTimer = null;
                self.connect();
            }, 2500);
        }
    });
};

VideoPlayer.prototype._applyDaemonState = function (st) {
    this.toolConnected = true;
    this.ytdecReady = !!st.ytdecReady;
    this.hevcReady = !!st.hevcReady;
    this.installing = !!st.installing;
    this.installProgress = Number(st.installPct) || 0;
    this.installError = st.installError || null;

    this.backend = st.backend || 'idle';
    this.codec = st.codec || '';
    if (st.shmPath) this.shmPath = st.shmPath;
    this.posMs = Number(st.posMs) || 0;
    this.durationMs = Number(st.durationMs) || 0;
    this.fps = Number(st.fps) || 0;
    if (st.width > 0) this.w = st.width;
    if (st.height > 0) this.h = st.height;

    if (st.error) {
        this.state = 'ERROR';
        this.lastError = st.error;
    } else if (st.playing) {
        this.lastError = null;
        if (st.backend === 'probing') {
            this.state = 'STARTING';
        } else if (st.paused) {
            this.state = 'PAUSED';
        } else {
            this.state = 'PLAYING';
        }
    } else {
        this.state = 'STOPPED';
    }

    if (this.onState) this.onState();
};

VideoPlayer.prototype._send = function (obj) {
    if (!this.sock || !this.connected) return false;
    try {
        this.sock.write(JSON.stringify(obj) + '\n');
        return true;
    } catch (e) {
        return false;
    }
};

VideoPlayer.prototype.isZeroCopyActive = function () {
    return this.toolConnected && (this.state === 'PLAYING' || this.state === 'PAUSED' || this.state === 'STARTING');
};

VideoPlayer.prototype.play = function (sourceUrl, isLive, label) {
    this.sourceUrl = sourceUrl;
    this.sourceLabel = label || sourceUrl;
    this.isLive = !!isLive;
    this.lastError = null;

    if (process.platform === 'win32') {
        return this._playPcFallback(sourceUrl, isLive);
    }

    if (!this.toolConnected) {
        this.state = 'ERROR';
        this.lastError = 'Strumento mgu-videodec non attivo: installalo da MGU Store -> Strumenti e riavvia l\'unita\' (1 volta).';
        if (this.onState) this.onState();
        return false;
    }

    this.state = 'STARTING';
    this._send({ op: 'play', source: sourceUrl, isLive: !!isLive });
    if (this.onState) this.onState();
    return true;
};

VideoPlayer.prototype.stop = function () {
    if (this.pcProc) {
        try { this.pcProc.kill('SIGTERM'); } catch (e) {}
        this.pcProc = null;
    }
    if (this.toolConnected) {
        this._send({ op: 'stop' });
    }
    this.state = 'STOPPED';
    this.fps = 0;
    if (this.onState) this.onState();
};

VideoPlayer.prototype.togglePause = function () {
    if (this.toolConnected && !this.isLive) {
        this._send({ op: 'toggle_pause' });
    }
};

VideoPlayer.prototype.seekDelta = function (deltaMs) {
    if (!this.toolConnected || this.isLive) return;
    var next = Math.max(0, this.posMs + deltaMs);
    if (this.durationMs > 0) next = Math.min(this.durationMs, next);
    this._send({ op: 'seek', ms: next });
};

VideoPlayer.prototype.installHevcAddon = function () {
    if (!this.toolConnected) {
        this.lastError = 'Installa prima lo strumento mgu-videodec da MGU Store!';
        if (this.onState) this.onState();
        return;
    }
    this._send({ op: 'install_hevc' });
};

VideoPlayer.prototype.getDecoderSummary = function () {
    if (process.platform === 'win32') {
        return this.pcFfmpeg ? ('Emulatore PC (' + this.pcFfmpeg + ')') : 'Emulatore PC (nessun ffmpeg.exe)';
    }
    if (!this.toolConnected) {
        return 'Strumento mgu-videodec in attesa di avvio (installalo da MGU Store / riavvia MGU)';
    }
    if (this.installing) {
        return 'ytdec GPU H.264 ATTIVO  |  Download modulo 4K HEVC/RTSP: ' + this.installProgress + '%';
    }
    var parts = [];
    parts.push(this.ytdecReady ? 'ytdec GPU H.264 PRONTO' : 'ytdec assente');
    parts.push(this.hevcReady ? '4K HEVC & RTSP PRONTO' : '4K HEVC/RTSP (scaricabile via Hotspot)');
    return parts.join('  +  ');
};

VideoPlayer.prototype._playPcFallback = function (sourceUrl, isLive) {
    var self = this;
    if (!self.pcFfmpeg) {
        self.state = 'ERROR';
        self.lastError = 'Su PC Windows installa ffmpeg.exe per il preview locale.';
        if (self.onState) self.onState();
        return false;
    }
    var pw = 640, ph = 360;
    self.w = pw; self.h = ph;
    var frameBytes = pw * ph * 4;
    var frameBuf = new Uint8Array(frameBytes);
    var carry = Buffer.alloc(0);
    var args = isLive
        ? ['-rtsp_transport', 'tcp', '-i', sourceUrl, '-an', '-vf', 'scale=640:360', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-r', '20', 'pipe:1']
        : ['-re', '-i', sourceUrl, '-an', '-vf', 'scale=640:360', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-r', '24', 'pipe:1'];
    try {
        var proc = childProc.spawn(self.pcFfmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'] });
        self.pcProc = proc;
        self.state = 'STARTING';
        proc.stdout.on('data', function (chunk) {
            if (self.pcProc !== proc) return;
            carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
            while (carry.length >= frameBytes) {
                carry.copy(Buffer.from(frameBuf.buffer), 0, 0, frameBytes);
                carry = carry.slice(frameBytes);
                self.state = 'PLAYING';
                self.fps = 24;
                if (self.onPcFrame) self.onPcFrame(frameBuf, pw, ph);
            }
        });
        proc.on('close', function () {
            if (self.pcProc === proc) {
                self.pcProc = null;
                self.state = 'STOPPED';
                if (self.onState) self.onState();
            }
        });
        return true;
    } catch (e) {
        self.state = 'ERROR';
        self.lastError = e.message;
        return false;
    }
};

VideoPlayer.prototype.close = function () {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.stop();
    if (this.sock) {
        try { this.sock.destroy(); } catch (e) {}
        this.sock = null;
    }
};

module.exports = VideoPlayer;
