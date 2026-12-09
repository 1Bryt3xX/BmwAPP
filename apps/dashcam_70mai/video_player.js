'use strict';
/**
 * video_player.js - Decoder Video Reale RTSP / MP4 per BMW MGU (Node 8 stretto).
 *
 * Strategia di decodifica su centralina BMW iDrive 7 (Linux x86_64 senza /lib64):
 *   1. Usa prioritariamente il binario statico integrato `./ffmpeg-linux-x64`
 *      (scaricato e verificato via SHA-256 durante la build MGU Store, zero dipendenze glibc/.so).
 *   2. Cerca eventuali binari di sistema (`/usr/bin/ffmpeg`, ecc.) o `ffmpeg.exe` se in test su PC Windows.
 *   3. Fallback automatico su `/usr/bin/gst-launch-1.0` (GStreamer nativo Linux automotive) se presente.
 */

var fs = require('fs');
var path = require('path');
var childProc = require('child_process');
var spawn = childProc.spawn;
var spawnSync = childProc.spawnSync;

var BUNDLED_LINUX_FFMPEG = path.join(__dirname, 'ffmpeg-linux-x64');

var SYSTEM_FFMPEG_CANDIDATES = [
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/var/opt/mgu-store/bin/ffmpeg',
    '/var/opt/mgu-renderd/ffmpeg',
    '/var/opt/public/bin/ffmpeg',
    '/opt/bin/ffmpeg'
];

var GST_CANDIDATES = [
    '/usr/bin/gst-launch-1.0',
    '/usr/local/bin/gst-launch-1.0'
];

function detectDecoder() {
    var hasBundledLinux = false;
    try {
        hasBundledLinux = fs.existsSync(BUNDLED_LINUX_FFMPEG);
    } catch (e) {}

    // 1. Su Linux (la vera centralina BMW MGU x86_64!), usa subito il binario statico integrato
    if (process.platform === 'linux' && hasBundledLinux) {
        try { fs.chmodSync(BUNDLED_LINUX_FFMPEG, 493); } catch (e2) {} // 0o755 = 493
        return {
            kind: 'ffmpeg',
            bin: BUNDLED_LINUX_FFMPEG,
            readyOnMgu: true,
            label: 'Integrato nell\'app (ffmpeg-linux-x64 statico)'
        };
    }

    // 2. Cerca ffmpeg di sistema (Linux o Windows PC con ffmpeg nel PATH)
    for (var i = 0; i < SYSTEM_FFMPEG_CANDIDATES.length; i++) {
        var p = SYSTEM_FFMPEG_CANDIDATES[i];
        try {
            if (fs.existsSync(p)) {
                return { kind: 'ffmpeg', bin: p, readyOnMgu: true, label: 'Sistema (' + p + ')' };
            }
        } catch (e3) {}
    }

    try {
        var cmd = process.platform === 'win32' ? 'where' : 'which';
        var r = spawnSync(cmd, ['ffmpeg'], { encoding: 'utf8', timeout: 1000 });
        if (r && r.status === 0 && r.stdout) {
            var lines = r.stdout.split(/\r?\n/);
            for (var j = 0; j < lines.length; j++) {
                if (lines[j].trim()) {
                    var found = lines[j].trim();
                    return { kind: 'ffmpeg', bin: found, readyOnMgu: true, label: 'Host (' + path.basename(found) + ')' };
                }
            }
        }
    } catch (e4) {}

    // 3. Fallback GStreamer su Linux MGU se presente
    if (process.platform === 'linux') {
        for (var g = 0; g < GST_CANDIDATES.length; g++) {
            try {
                if (fs.existsSync(GST_CANDIDATES[g])) {
                    return {
                        kind: 'gstreamer',
                        bin: GST_CANDIDATES[g],
                        readyOnMgu: true,
                        label: 'GStreamer MGU (' + GST_CANDIDATES[g] + ')'
                    };
                }
            } catch (e5) {}
        }
    }

    // 4. Se siamo su emulatore PC Windows senza ffmpeg.exe, ma il binario Linux per l'auto e' pronto!
    if (process.platform !== 'linux' && hasBundledLinux) {
        return {
            kind: 'none_pc',
            bin: null,
            readyOnMgu: true,
            label: 'PRONTO PER BMW MGU (ffmpeg-linux-x64 incluso nel pacchetto!)'
        };
    }

    return {
        kind: 'none',
        bin: null,
        readyOnMgu: false,
        label: 'Assente (verra\' scaricato da MGU Store durante la build)'
    };
}

function VideoPlayer(log) {
    this.log = log;
    this.decoder = detectDecoder();
    this.ffmpegPath = this.decoder.bin || (this.decoder.readyOnMgu ? 'ffmpeg-linux-x64 (MGU)' : null);
    this.proc = null;
    this.state = 'STOPPED'; // 'STOPPED' | 'STARTING' | 'PLAYING' | 'ERROR'
    this.lastError = null;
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

VideoPlayer.prototype.getDecoderSummary = function () {
    this.decoder = detectDecoder();
    this.ffmpegPath = this.decoder.bin || (this.decoder.readyOnMgu ? 'ffmpeg-linux-x64 (MGU)' : null);
    return this.decoder.label;
};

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

VideoPlayer.prototype._buildSpawnArgs = function (dec, sourceUrl, isLive) {
    if (dec.kind === 'gstreamer') {
        if (isLive) {
            return [
                '-q',
                'rtspsrc', 'location=' + sourceUrl, 'protocols=tcp', 'latency=100',
                '!', 'decodebin',
                '!', 'videoconvert',
                '!', 'videoscale',
                '!', 'video/x-raw,format=RGBA,width=' + this.w + ',height=' + this.h,
                '!', 'fdsink', 'fd=1'
            ];
        }
        var srcElem = sourceUrl.indexOf('http') === 0
            ? ['souphttpsrc', 'location=' + sourceUrl]
            : ['filesrc', 'location=' + sourceUrl];
        return ['-q'].concat(srcElem, [
            '!', 'decodebin',
            '!', 'videoconvert',
            '!', 'videoscale',
            '!', 'video/x-raw,format=RGBA,width=' + this.w + ',height=' + this.h,
            '!', 'fdsink', 'fd=1'
        ]);
    }

    // Default: ffmpeg statico
    if (isLive) {
        return [
            '-rtsp_transport', 'tcp',
            '-fflags', 'nobuffer',
            '-flags', 'low_delay',
            '-stimeout', '4000000',
            '-i', sourceUrl,
            '-an',
            '-vf', 'scale=' + this.w + ':' + this.h,
            '-f', 'rawvideo',
            '-pix_fmt', 'rgba',
            '-r', '25',
            'pipe:1'
        ];
    }
    return [
        '-re',
        '-i', sourceUrl,
        '-an',
        '-vf', 'scale=' + this.w + ':' + this.h,
        '-f', 'rawvideo',
        '-pix_fmt', 'rgba',
        '-r', '25',
        'pipe:1'
    ];
};

VideoPlayer.prototype.play = function (sourceUrl, isLive, label, forceDecoder) {
    var self = this;
    self.stop();
    self.decoder = forceDecoder || detectDecoder();
    self.ffmpegPath = self.decoder.bin || (self.decoder.readyOnMgu ? 'ffmpeg-linux-x64 (MGU)' : null);
    self.sourceUrl = sourceUrl;
    self.sourceLabel = label || sourceUrl;
    self.isLive = !!isLive;
    self.framesDecoded = 0;

    if (!self.decoder.bin) {
        self.state = 'ERROR';
        if (self.decoder.kind === 'none_pc') {
            self.lastError = 'Sei su emulatore PC Windows senza ffmpeg.exe: in auto usera\' automaticamente ffmpeg-linux-x64 gia\' incluso!';
        } else {
            self.lastError = 'Decoder video non presente: reinstalla/aggiorna l\'app da MGU Store con Internet attivo.';
        }
        if (self.log) self.log.warn(self.lastError);
        return false;
    }

    if (self.decoder.bin === BUNDLED_LINUX_FFMPEG) {
        try { fs.chmodSync(BUNDLED_LINUX_FFMPEG, 493); } catch (e0) {}
    }

    self.state = 'STARTING';
    self.lastError = null;
    self.startedAt = Date.now();

    var frameBytes = self.w * self.h * 4;
    if (!self.frameBuf || self.frameBuf.length !== frameBytes) {
        self.frameBuf = new Uint8Array(frameBytes);
    }

    var args = self._buildSpawnArgs(self.decoder, sourceUrl, isLive);
    var carry = Buffer.alloc(0);

    try {
        var proc = spawn(self.decoder.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        self.proc = proc;

        proc.stdout.on('data', function (chunk) {
            if (self.proc !== proc) return;
            carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
            while (carry.length >= frameBytes) {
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
            self.proc = null;
            if (err && err.code === 'EACCES' && self.decoder.kind === 'ffmpeg') {
                for (var gi = 0; gi < GST_CANDIDATES.length; gi++) {
                    if (fs.existsSync(GST_CANDIDATES[gi])) {
                        var gstDec = { kind: 'gstreamer', bin: GST_CANDIDATES[gi], readyOnMgu: true, label: 'GStreamer MGU' };
                        self.play(sourceUrl, isLive, label, gstDec);
                        return;
                    }
                }
            }
            self.state = 'ERROR';
            self.lastError = 'Errore decoder (' + err.code + '): ' + err.message;
        });

        proc.on('close', function (code) {
            if (self.proc !== proc) return;
            self.proc = null;
            if (code !== 0 && self.framesDecoded === 0) {
                self.state = 'ERROR';
                var lines = errTail.trim().split(/\r?\n/);
                self.lastError = lines[lines.length - 1] || ('Stream terminato (codice ' + code + ')');
            } else {
                self.state = 'STOPPED';
            }
        });

        if (self.log) self.log.info('70mai decoder started (' + self.decoder.bin + '): ' + sourceUrl);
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
