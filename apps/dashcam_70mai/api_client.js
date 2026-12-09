'use strict';
/**
 * api_client.js - Client Reale 70mai A810 Wi-Fi HTTP & USB Mass Storage (Compatibile Node 8 stretto).
 *
 * Nessuna API Node 10+ (usa url.parse, req.setTimeout, fs.readdirSync + fs.statSync, mkdirpSync):
 *   - Interroga il web server 70mai A810 su http://<ip>/ (CGI + directory SD anche annidate)
 *   - Scansiona le porte USB Linux della MGU (/media, /mnt, /tmp/mnt, /run/media) per schede MicroSD
 *   - Rileva gli IP di rete attuali della centralina BMW per diagnostica immediata in auto
 */

var fs = require('fs');
var path = require('path');
var http = require('http');
var urlMod = require('url');
var os = require('os');

var SD_PATHS = ['/sd/', '/SD/', '/DCIM/', '/sdcard/', '/Normal/', '/Event/', '/Parking/'];
var USB_ROOTS = ['/media', '/mnt', '/tmp/mnt', '/run/media'];

function mkdirpSync(dirPath) {
    var resolved = path.resolve(dirPath);
    if (fs.existsSync(resolved)) return;
    var parent = path.dirname(resolved);
    if (parent && parent !== resolved && !fs.existsSync(parent)) {
        mkdirpSync(parent);
    }
    try {
        if (!fs.existsSync(resolved)) fs.mkdirSync(resolved);
    } catch (e) { /* ignore read-only */ }
}

function httpGet(targetUrl, timeoutMs) {
    return new Promise(function (resolve, reject) {
        var parsed = urlMod.parse(targetUrl);
        var done = false;
        var opts = {
            hostname: parsed.hostname,
            port: parsed.port ? Number(parsed.port) : 80,
            path: parsed.path || '/',
            method: 'GET',
            headers: { 'User-Agent': 'BMW-MGU-70mai/2.1', 'Connection': 'close' }
        };

        var req = http.get(opts, function (res) {
            var body = '';
            res.on('data', function (chunk) {
                if (body.length < 512 * 1024) body += chunk.toString('utf8');
            });
            res.on('end', function () {
                if (done) return;
                done = true;
                resolve({ status: res.statusCode || 0, headers: res.headers || {}, body: body });
            });
        });

        req.setTimeout(timeoutMs || 1600, function () {
            if (done) return;
            done = true;
            req.abort();
            reject(new Error('TIMEOUT'));
        });

        req.on('error', function (err) {
            if (done) return;
            done = true;
            reject(err);
        });
    });
}

function classifyFile(fullPath) {
    var up = String(fullPath || '').toUpperCase();
    if (up.indexOf('EVENT') >= 0 || up.indexOf('EMR') >= 0 || up.indexOf('EV_') >= 0 || up.indexOf('LOCK') >= 0) return 'event';
    if (up.indexOf('PARK') >= 0 || up.indexOf('PK_') >= 0 || up.indexOf('LAPSE') >= 0) return 'parking';
    return 'normal';
}

function resolveHref(href, pageUrl) {
    if (href.indexOf('http://') === 0 || href.indexOf('https://') === 0) return href;
    var parsed = urlMod.parse(pageUrl);
    var origin = 'http://' + parsed.host;
    if (href.charAt(0) === '/') return origin + href;
    var baseDir = pageUrl.replace(/\/[^\/]*$/, '/');
    return baseDir + href;
}

function parseDirectoryHtml(html, pageUrl) {
    var files = [];
    var subdirs = [];
    var re = /href\s*=\s*["']([^"']+)["']/gi;
    var m;
    while ((m = re.exec(html)) !== null) {
        var href = m[1];
        if (!href || href === '../' || href === './' || href === '/' || href.charAt(0) === '?' || href.charAt(0) === '#') continue;
        var clean = href.split('?')[0];
        var fullUrl = resolveHref(clean, pageUrl);
        if (/\.(mp4|ts|mov)$/i.test(clean)) {
            var name = path.basename(clean);
            files.push({
                id: 'wifi_' + name,
                filename: name,
                source: 'wifi',
                url: fullUrl,
                type: classifyFile(clean),
                sizeMb: null
            });
        } else if (/\/$/.test(clean) && clean.indexOf('..') === -1 && subdirs.length < 8) {
            if ( /(normal|event|park|front|rear|back|dcim|media|video|emr|202)/i.test(clean) ) {
                subdirs.push(fullUrl);
            }
        }
    }
    return { files: files, subdirs: subdirs };
}

function detectMguIps() {
    var out = [];
    try {
        var ifaces = os.networkInterfaces();
        var names = Object.keys(ifaces);
        for (var i = 0; i < names.length; i++) {
            var list = ifaces[names[i]] || [];
            for (var j = 0; j < list.length; j++) {
                var info = list[j];
                var isV4 = info.family === 'IPv4' || info.family === 4;
                if (isV4 && !info.internal && info.address) {
                    out.push(names[i] + ': ' + info.address);
                }
            }
        }
    } catch (e) {}
    return out.length ? out.join('  |  ') : 'Nessuna interfaccia Wi-Fi attiva';
}

function MaiA810Client(ctx, log) {
    this.ctx = ctx;
    this.log = log;
    this.ip = '192.168.0.1';
    this.rtspPath = '/livestream/12';

    this.status = 'DISCONNECTED';
    this.lastError = 'In attesa di scansione...';
    this.devInfo = null;
    this.mguNetInfo = detectMguIps();
    this.clips = [];
    this.selectedIndex = 0;
    this.lastScanTime = null;
    this.scanning = false;

    this.savedDir = path.join((ctx && ctx.dataDir) || process.cwd(), 'clips');
    mkdirpSync(this.savedDir);
}

MaiA810Client.prototype.setConfig = function (ip, rtspPath) {
    if (ip) this.ip = ip;
    if (rtspPath) this.rtspPath = rtspPath;
};

MaiA810Client.prototype.getLiveRtspUrl = function () {
    var p = this.rtspPath.charAt(0) === '/' ? this.rtspPath : '/' + this.rtspPath;
    return 'rtsp://' + this.ip + ':554' + p;
};

MaiA810Client.prototype.scan = function () {
    var self = this;
    if (self.scanning) return Promise.resolve();
    self.scanning = true;
    self.status = 'PROBING';
    self.lastError = null;
    self.mguNetInfo = detectMguIps();

    var foundClips = [];
    var base = 'http://' + self.ip;
    var wifiReached = false;
    var authBlocked = false;
    var netErr = null;

    function addUniqueClip(clip) {
        for (var i = 0; i < foundClips.length; i++) {
            if (foundClips[i].filename === clip.filename) return;
        }
        foundClips.push(clip);
    }

    return httpGet(base + '/cgi-bin/getdevinfo.cgi', 1400).then(function (info) {
        if (info.status === 200) {
            wifiReached = true;
            self.devInfo = info.body.replace(/\s+/g, ' ').trim().slice(0, 140);
        } else if (info.status === 401 || info.status === 403) {
            authBlocked = true;
        }
    }).catch(function (e) {
        netErr = e.code || e.message;
    }).then(function () {
        if (authBlocked) return;
        var subQueue = [];
        var chain = Promise.resolve();

        SD_PATHS.forEach(function (sub) {
            chain = chain.then(function () {
                if (authBlocked) return;
                var pageUrl = base + sub;
                return httpGet(pageUrl, 1300).then(function (res) {
                    if (res.status === 200) {
                        wifiReached = true;
                        var parsed = parseDirectoryHtml(res.body, pageUrl);
                        parsed.files.forEach(addUniqueClip);
                        parsed.subdirs.forEach(function (sd) {
                            if (subQueue.indexOf(sd) === -1 && subQueue.length < 10) subQueue.push(sd);
                        });
                    } else if (res.status === 401 || res.status === 403) {
                        authBlocked = true;
                    }
                }).catch(function (e) {
                    if (!netErr) netErr = e.code || e.message;
                });
            });
        });

        return chain.then(function () {
            var subChain = Promise.resolve();
            subQueue.forEach(function (subUrl) {
                subChain = subChain.then(function () {
                    return httpGet(subUrl, 1300).then(function (res) {
                        if (res.status === 200) {
                            var parsed = parseDirectoryHtml(res.body, subUrl);
                            parsed.files.forEach(addUniqueClip);
                        }
                    }).catch(function () {});
                });
            });
            return subChain;
        });
    }).then(function () {
        // 2. Scansione porte USB Mass Storage (compatibile Node 8 fs.readdirSync + statSync)
        var usbFound = false;
        for (var r = 0; r < USB_ROOTS.length; r++) {
            var root = USB_ROOTS[r];
            if (!fs.existsSync(root)) continue;
            var usbFiles = self._walkMp4(root, 4, 80);
            if (usbFiles.length > 0) {
                usbFound = true;
                for (var u = 0; u < usbFiles.length; u++) {
                    var f = usbFiles[u];
                    var sizeMb = 0;
                    try { sizeMb = Math.round(fs.statSync(f).size / (1024 * 1024)); } catch (e) {}
                    addUniqueClip({
                        id: 'usb_' + path.basename(f),
                        filename: path.basename(f),
                        source: 'usb',
                        url: f,
                        type: classifyFile(f),
                        sizeMb: sizeMb
                    });
                }
            }
        }

        // 3. Clip gia' salvate sulla memoria interna MGU
        var savedFiles = self._walkMp4(self.savedDir, 1, 40);
        for (var s = 0; s < savedFiles.length; s++) {
            var sf = savedFiles[s];
            var sMb = 0;
            try { sMb = Math.round(fs.statSync(sf).size / (1024 * 1024)); } catch (e2) {}
            addUniqueClip({
                id: 'mgu_' + path.basename(sf),
                filename: path.basename(sf),
                source: 'mgu',
                url: sf,
                type: classifyFile(sf),
                sizeMb: sMb
            });
        }

        foundClips.sort(function (a, b) {
            return b.filename.localeCompare(a.filename);
        });
        self.clips = foundClips;
        if (self.selectedIndex >= self.clips.length) self.selectedIndex = 0;

        if (authBlocked) {
            self.status = 'AUTH_REQUIRED';
            self.lastError = 'A810 richiede conferma sul tasto fisico della dashcam (HTTP 401/403).';
        } else if (wifiReached) {
            self.status = 'CONNECTED_WIFI';
            self.lastError = foundClips.length ? null : 'Connesso a ' + self.ip + ' (nessun MP4 esposto via HTTP, prova Live RTSP).';
        } else if (usbFound) {
            self.status = 'CONNECTED_USB';
            self.lastError = null;
        } else {
            self.status = 'DISCONNECTED';
            self.lastError = '70mai non raggiungibile su ' + self.ip + ' (' + (netErr || 'nessuna risposta') + ')';
        }

        self.lastScanTime = new Date().toTimeString().slice(0, 8);
        self.scanning = false;
        if (self.log) self.log.info('70mai A810 scan: ' + self.status + ' (' + self.clips.length + ' clips)');
    }).catch(function (err) {
        self.scanning = false;
        self.status = 'DISCONNECTED';
        self.lastError = err ? err.message : 'Errore scansione';
    });
};

MaiA810Client.prototype._walkMp4 = function (dir, maxDepth, limit) {
    var res = [];
    function walk(d, lv) {
        if (lv > maxDepth || res.length >= limit) return;
        var names;
        try { names = fs.readdirSync(d); } catch (e) { return; }
        for (var i = 0; i < names.length; i++) {
            if (res.length >= limit) break;
            var name = String(names[i]);
            if (!name || name.charAt(0) === '.') continue;
            var full = path.join(d, name);
            var st;
            try { st = fs.statSync(full); } catch (e2) { continue; }
            if (st.isDirectory()) {
                walk(full, lv + 1);
            } else if (st.isFile() && /\.(mp4|ts|mov)$/i.test(name)) {
                res.push(full);
            }
        }
    }
    walk(dir, 0);
    return res;
};

MaiA810Client.prototype.saveClipToMgu = function (clip) {
    var self = this;
    if (!clip) return Promise.reject(new Error('Nessun file selezionato'));
    mkdirpSync(self.savedDir);
    var dest = path.join(self.savedDir, clip.filename);

    if (clip.source === 'usb' || clip.source === 'mgu') {
        return new Promise(function (resolve, reject) {
            if (clip.url === dest) return resolve(dest);
            var rd = fs.createReadStream(clip.url);
            var wr = fs.createWriteStream(dest);
            rd.on('error', reject);
            wr.on('error', reject);
            wr.on('finish', function () { resolve(dest); });
            rd.pipe(wr);
        });
    }

    return new Promise(function (resolve, reject) {
        var parsed = urlMod.parse(clip.url);
        var out = fs.createWriteStream(dest);
        var req = http.get({
            hostname: parsed.hostname,
            port: parsed.port ? Number(parsed.port) : 80,
            path: parsed.path || '/'
        }, function (res) {
            if (res.statusCode !== 200) {
                out.close();
                return reject(new Error('HTTP ' + res.statusCode));
            }
            res.pipe(out);
            out.on('finish', function () {
                out.close(function () { resolve(dest); });
            });
        });
        req.on('error', function (err) {
            out.close();
            reject(err);
        });
    });
};

module.exports = MaiA810Client;
