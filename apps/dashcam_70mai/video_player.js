'use strict';
/**
 * video_player.js - Decoder Video Reale RTSP / MP4 via ffmpeg -> Buffer RGBA (Node 8 stretto).
 *
 * Prealloca un singolo buffer RGBA per dimensione evitando pressione sul Garbage Collector di Node 8.
 */

var fs = require('fs');
var childProc = require('child_process');
var spawn = childProc.spawn;
var spawnSync = childProc.spawnSync;

var FFMPEG_CANDIDATES = [
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/var/opt/mgu-store/bin/ffmpeg',
    '/var/opt/mgu-renderd/ffmpeg',
    '/var/opt/public/bin/ffmpeg',
    '/opt/bin/ffmpeg'
];

function findFfmpeg() {
    for (var i = 0; i < FFMPEG_CANDIDATES.length; i++) {
        var p = FFMPEG_CANDIDATES[i];
        try {
            if (fs.existsSync(p)) return p;
        } catch (e) {}
    }
    try {
        var cmd = process.platform === 'win32' ? 'where' : 'which';
        var r = spawnSync(cmd, ['ffmpeg'], { encoding: 'utf8', timeout: 1000 });
        if (r && r.status === 0 && r.stdout) {
            var lines = r.stdout.split(/\r?\n/);
            for (var j = 0; j < lines.length; j++) {
                if (lines[j].trim()) return lines[j].trim();
            }
        }
    } catch (e2) {}
    return null;
}

function VideoPlayer(log) {
    this.log = log;
    this.ffmpegPath = findFfmpeg();
    this.proc = null;
    this.state = 'STOPPED'; // 'STOPPED' | 'STARTING' | 'PLAYING' | 'ERROR'
    this.lastError = this.ffmpegPath ? null : 'Decoder ffmpeg non rilevato sulla MGU.';
    this.sourceUrl = null;
    this.sourceLabel = null;
    this.isLive = false;

    this.w = 960;
    this.h = 540;
    this.frameBuf = null;
    this.framesDecoded = 0;
    this.fps = 0;
    this._fpsCount = 0;
    this._fpsTime = Date.now();
    this.startedAt = 0;
    this.onFrame = null;
}

VideoPlayer.prototype.setResolution = function (resStr) {
    var parts = String(resStr || '960x540').split('x');
    var nw = parseInt(parts[0], 10);
    var nh = parseInt(parts[1], 10);
    if (nw > 0 && nh > 0 && (nw !== this.w || nh !== this.h)) {
        this.w = nw;
        this.h = nh;
        this.frameBuf = null;
    }
};

VideoPlayer.prototype.play = function (sourceUrl, isLive, label) {
    var self = this;
    self.stop();
    self.ffmpegPath = self.ffmpegPath || findFfmpeg();
    self.sourceUrl = sourceUrl;
    self.sourceLabel = label || sourceUrl;
    self.isLive = !!isLive;
    self.framesDecoded = 0;

    if (!self.ffmpegPath) {
        self.state = 'ERROR';
        self.lastError = 'Binario ffmpeg mancante sulla MGU: installa ffmpeg x86_64 per decodificare H.264/H.265.';
        if (self.log) self.log.warn(self.lastError);
        return false;
    }

    self.state = 'STARTING';
    self.lastError = null;
    self.startedAt = Date.now();

    var frameBytes = self.w * self.h * 4;
    if (!self.frameBuf || self.frameBuf.length !== frameBytes) {
        self.frameBuf = new Uint8Array(frameBytes);
    }

    var args = isLive
        ? [
            '-rtsp_transport', 'tcp',
            '-fflags', 'nobuffer',
            '-flags', 'low_delay',
            '-stimeout', '4000000',
            '-i', sourceUrl,
            '-an',
            '-vf', 'scale=' + self.w + ':' + self.h,
            '-f', 'rawvideo',
            '-pix_fmt', 'rgba',
            '-r', '25',
            'pipe:1'
        ]
        : [
            '-re',
            '-i', sourceUrl,
            '-an',
            '-vf', 'scale=' + self.w + ':' + self.h,
            '-f', 'rawvideo',
            '-pix_fmt', 'rgba',
            '-r', '25',
            'pipe:1'
        ];

    var carry = Buffer.alloc(0);

    try {
        var proc = spawn(self.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        self.proc = proc;

        proc.stdout.on('data', function (chunk) {
            if (self.proc !== proc) return;
            carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
            while (carry.length >= frameBytes) {
                // Copia nel buffer RGBA fisso preallocato (zero crescita heap su Node 8)
                carry.copy(Buffer.from(self.frameBuf.buffer), 0, 0, frameBytes);
                carry = carry.slice(frameBytes);

                self.state = 'PLAYING';
                self.framesDecoded++;
                self._fpsCount++;
                var now = Date.now();
                if (now - self._fpsTime >= 1000) {
                    self.fps = Math.round((self._fpsCount * 1000) / (now - self._fpsTime));
                    self._fpsCount = 0;
                    self._fpsTime = now;
                }
                if (self.onFrame) self.onFrame(self.frameBuf, self.w, self.h);
            }
        });

        var errTail = '';
        proc.stderr.on('data', function (d) {
            errTail = (errTail + d.toString('utf8')).slice(-320);
        });

        proc.on('error', function (err) {
            if (self.proc !== proc) return;
            self.state = 'ERROR';
            self.lastError = err.message;
            self.proc = null;
        });

        proc.on('close', function (code) {
            if (self.proc !== proc) return;
            self.proc = null;
            if (code !== 0 && self.framesDecoded === 0) {
                self.state = 'ERROR';
                var lines = errTail.trim().split(/\r?\n/);
                self.lastError = lines[lines.length - 1] || ('Errore stream (codice ' + code + ')');
            } else {
                self.state = 'STOPPED';
            }
        });

        if (self.log) self.log.info('70mai ffmpeg started: ' + sourceUrl);
        return true;
    } catch (e) {
        self.state = 'ERROR';
        self.lastError = e.message;
        self.proc = null;
        return false;
    }
};

VideoPlayer.prototype.stop = function () {
    if (this.proc) {
        try { this.proc.kill('SIGTERM'); } catch (e) {}
        this.proc = null;
    }
    this.state = 'STOPPED';
    this.fps = 0;
};

module.exports = VideoPlayer;
