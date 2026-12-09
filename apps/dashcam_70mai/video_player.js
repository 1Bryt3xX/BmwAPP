'use strict';
/**
 * video_player.js - Decoder Video Reale RTSP / MP4 per BMW MGU (Node 8 stretto, Pacchetto < 1 MB!).
 *
 * Per rispettare i limiti rigidi di MGU Store (pacchetto .tgz < 32 MiB, repo < 64 MB, build < 200 MB):
 *   1. L'app NON include binari pesanti nel repo Git ne' nel .tgz (il pacchetto resta ~450 KB!).
 *   2. Su BMW MGU (Linux x86_64) verifica prima se e' gia' presente:
 *      - il decoder statico salvato in `<dataDir>/bin/ffmpeg-linux-x64` (persistente tra riavvii e update)
 *      - `ffmpeg` di sistema (`/usr/bin/ffmpeg`, ecc.)
 *      - `gst-launch-1.0` (GStreamer nativo Linux automotive)
 *   3. Se sulla MGU manca il decoder, permette di scaricarlo 1 SOLA VOLTA in streaming (blocchi da 64 KB,
 *      < 3 MB di RAM!) direttamente in `<dataDir>/bin/ffmpeg-linux-x64` mentre MGU Store e' sull'hotspot telefono,
 *      verificando l'hash SHA-256 ufficiale.
 */

var fs = require('fs');
var path = require('path');
var https = require('https');
var urlMod = require('url');
var zlib = require('zlib');
var crypto = require('crypto');
var childProc = require('child_process');
var spawn = childProc.spawn;
var spawnSync = childProc.spawnSync;

var FFMPEG_STATIC_GZ_URL = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64.gz';
var FFMPEG_STATIC_RAW_SHA256 = 'ed652b2f32e0851d1946894fb8333f5b677c1b2ce6b9d187910a67f8b99da028';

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

function mkdirpSync(dirPath) {
    var resolved = path.resolve(dirPath);
    if (fs.existsSync(resolved)) return;
    var parent = path.dirname(resolved);
    if (parent && parent !== resolved && !fs.existsSync(parent)) {
        mkdirpSync(parent);
    }
    try {
        if (!fs.existsSync(resolved)) fs.mkdirSync(resolved);
    } catch (e) {}
}

function detectDecoder(dataBinPath) {
    var hasDownloaded = false;
    if (dataBinPath) {
        try {
            hasDownloaded = fs.existsSync(dataBinPath) && fs.statSync(dataBinPath).size > 10 * 1024 * 1024;
        } catch (e) {}
    }

    // 1. Decoder statico gia' installato in <dataDir>/bin/ffmpeg-linux-x64
    if (process.platform === 'linux' && hasDownloaded) {
        try { fs.chmodSync(dataBinPath, 493); } catch (e2) {} // 0o755
        return {
            kind: 'ffmpeg',
            bin: dataBinPath,
            installedInData: true,
            label: 'Attivo (ffmpeg-linux-x64 in memoria MGU)'
        };
    }

    // 2. Cerca ffmpeg di sistema (o ffmpeg.exe su PC Windows)
    for (var i = 0; i < SYSTEM_FFMPEG_CANDIDATES.length; i++) {
        var p = SYSTEM_FFMPEG_CANDIDATES[i];
        try {
            if (fs.existsSync(p)) {
                return { kind: 'ffmpeg', bin: p, installedInData: false, label: 'Sistema (' + p + ')' };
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
                    return { kind: 'ffmpeg', bin: found, installedInData: false, label: 'Attivo (' + path.basename(found) + ')' };
                }
            }
        }
    } catch (e4) {}

    // 3. GStreamer nativo della BMW MGU (0 MB richiesti se preinstallato!)
    if (process.platform === 'linux') {
        for (var g = 0; g < GST_CANDIDATES.length; g++) {
            try {
                if (fs.existsSync(GST_CANDIDATES[g])) {
                    return {
                        kind: 'gstreamer',
                        bin: GST_CANDIDATES[g],
                        installedInData: false,
                        label: 'GStreamer Nativo BMW (' + GST_CANDIDATES[g] + ')'
                    };
                }
            } catch (e5) {}
        }
    }

    if (process.platform !== 'linux' && hasDownloaded) {
        return {
            kind: 'none_pc',
            bin: null,
            installedInData: true,
            label: 'Decoder Linux MGU scaricato OK (su PC serve ffmpeg.exe)'
        };
    }

    return {
        kind: 'none',
        bin: null,
        installedInData: false,
        label: 'Non installato (premi "Installa Decoder MGU" con Hotspot attivo)'
    };
}

function VideoPlayer(log, dataDir) {
    this.log = log;
    this.binDir = path.join(dataDir || process.cwd(), 'bin');
    this.dataBinPath = path.join(this.binDir, 'ffmpeg-linux-x64');

    this.decoder = detectDecoder(this.dataBinPath);
    this.ffmpegPath = this.decoder.bin;
    this.proc = null;
    this.state = 'STOPPED'; // 'STOPPED' | 'STARTING' | 'PLAYING' | 'ERROR'
    this.lastError = null;
    this.sourceUrl = null;
    this.sourceLabel = null;
    this.isLive = false;

    this.installing = false;
    this.installProgress = 0;
    this.installMsg = null;

    this.w = 960;
    this.h = 540;
    this.frameBuf = null;
    this.framesDecoded = 0;
    this.fps = 0;
    this._fpsCount = 0;
    this._fpsTime = Date.now();
    this.onFrame = null;
}

VideoPlayer.prototype.refreshDecoder = function () {
    this.decoder = detectDecoder(this.dataBinPath);
    this.ffmpegPath = this.decoder.bin;
    return this.decoder;
};

VideoPlayer.prototype.needsDecoderInstall = function () {
    this.refreshDecoder();
    return !this.decoder.bin && !this.decoder.installedInData;
};

VideoPlayer.prototype.getDecoderSummary = function () {
    if (this.installing) {
        return 'Download in corso: ' + this.installProgress + '% (27 MB compressi)...';
    }
    this.refreshDecoder();
    return this.decoder.label;
};

/**
 * Scarica e decomprime in streaming (< 3 MB RAM!) ffmpeg-linux-x64.gz direttamente in <dataDir>/bin/
 * verificando l'hash SHA-256 prima di attivarlo.
 */
VideoPlayer.prototype.installDecoder = function (onProgress) {
    var self = this;
    if (self.installing) return Promise.resolve(false);
    self.installing = true;
    self.installProgress = 0;
    self.installMsg = 'Connessione a GitHub Releases...';
    self.lastError = null;
    if (onProgress) onProgress(0, self.installMsg);

    mkdirpSync(self.binDir);
    var tmpFile = self.dataBinPath + '.tmp';
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e) {}

    return new Promise(function (resolve, reject) {
        function fetchUrl(currentUrl, redirectsLeft) {
            var parsed = urlMod.parse(currentUrl);
            var req = https.get({
                hostname: parsed.hostname,
                port: parsed.port ? Number(parsed.port) : 443,
                path: parsed.path || '/',
                headers: { 'User-Agent': 'BMW-MGU-70mai/2.3' }
            }, function (res) {
                var code = res.statusCode || 0;
                if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && res.headers && res.headers.location) {
                    res.resume();
                    if (redirectsLeft <= 0) return fail(new Error('Troppi redirect HTTP'));
                    var nextUrl = res.headers.location.indexOf('http') === 0
                        ? res.headers.location
                        : ('https://' + parsed.host + res.headers.location);
                    return fetchUrl(nextUrl, redirectsLeft - 1);
                }

                if (code !== 200) {
                    res.resume();
                    return fail(new Error('Download fallito (HTTP ' + code + '): collega MGU Store all\'hotspot telefono!'));
                }

                var totalCompressed = parseInt(res.headers['content-length'], 10) || 28928723;
                var receivedCompressed = 0;
                var lastReportTs = 0;

                var gunzip = zlib.createGunzip();
                var hash = crypto.createHash('sha256');
                var out = fs.createWriteStream(tmpFile);
                var finished = false;

                function streamFail(err) {
                    if (finished) return;
                    finished = true;
                    try { res.destroy(); } catch (e1) {}
                    try { out.close(); } catch (e2) {}
                    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e3) {}
                    fail(err);
                }

                res.on('data', function (chunk) {
                    receivedCompressed += chunk.length;
                    var pct = Math.min(99, Math.round((receivedCompressed * 100) / totalCompressed));
                    var now = Date.now();
                    if (pct !== self.installProgress && now - lastReportTs >= 220) {
                        lastReportTs = now;
                        self.installProgress = pct;
                        self.installMsg = 'Scaricamento decoder MGU: ' + pct + '%';
                        if (onProgress) onProgress(pct, self.installMsg);
                    }
                });

                gunzip.on('data', function (decompressedChunk) {
                    hash.update(decompressedChunk);
                });

                res.on('error', streamFail);
                gunzip.on('error', streamFail);
                out.on('error', streamFail);

                out.on('finish', function () {
                    if (finished) return;
                    finished = true;
                    out.close(function () {
                        var actualSha = hash.digest('hex');
                        if (actualSha !== FFMPEG_STATIC_RAW_SHA256) {
                            try { fs.unlinkSync(tmpFile); } catch (e4) {}
                            return fail(new Error('Checksum SHA-256 non valido'));
                        }
                        try {
                            if (fs.existsSync(self.dataBinPath)) fs.unlinkSync(self.dataBinPath);
                            fs.renameSync(tmpFile, self.dataBinPath);
                            fs.chmodSync(self.dataBinPath, 493); // 0o755
                        } catch (e5) {
                            return fail(e5);
                        }
                        self.installing = false;
                        self.installProgress = 100;
                        self.installMsg = 'Decoder installato con successo sulla MGU!';
                        self.refreshDecoder();
                        if (onProgress) onProgress(100, self.installMsg);
                        resolve(true);
                    });
                });

                res.pipe(gunzip).pipe(out);
            });

            req.setTimeout(25000, function () {
                req.abort();
                fail(new Error('Timeout connessione Internet: verifica l\'hotspot di MGU Store.'));
            });

            req.on('error', function (err) {
                fail(new Error('Nessuna connessione Internet su MGU Store (' + (err.code || err.message) + ')'));
            });
        }

        function fail(err) {
            self.installing = false;
            self.lastError = err.message || String(err);
            self.installMsg = null;
            if (self.log) self.log.warn('Decoder install error: ' + self.lastError);
            reject(err);
        }

        fetchUrl(FFMPEG_STATIC_GZ_URL, 5);
    });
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
    self.decoder = forceDecoder || self.refreshDecoder();
    self.sourceUrl = sourceUrl;
    self.sourceLabel = label || sourceUrl;
    self.isLive = !!isLive;
    self.framesDecoded = 0;

    if (!self.decoder.bin) {
        self.state = 'ERROR';
        self.lastError = 'Premi prima "INSTALLA DECODER MGU" mentre MGU Store e\' collegato all\'hotspot del telefono!';
        if (self.log) self.log.warn(self.lastError);
        return false;
    }

    if (self.decoder.installedInData) {
        try { fs.chmodSync(self.decoder.bin, 493); } catch (e0) {}
    }

    self.state = 'STARTING';
    self.lastError = null;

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
                        var gstDec = { kind: 'gstreamer', bin: GST_CANDIDATES[gi], installedInData: false, label: 'GStreamer MGU' };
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
