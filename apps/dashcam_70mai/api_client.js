'use strict';
/**
 * api_client.js - Client Reale 70mai A810 tramite MGU Store Uplink (mgu-uplink) & USB (Node 8 stretto).
 *
 * Architettura di rete specifica per BMW iDrive 7 + MGU Store:
 *   1. Richiede "mguInternet": true in package.json (abilitato in build.py) affinche' il firewall UID
 *      di MGU Store consenta all'app di inviare pacchetti sull'interfaccia gestita da mgu-uplink.
 *   2. Legge /proc/net/route e os.networkInterfaces() per individuare l'interfaccia Wi-Fi/USB di
 *      MGU Store (wlan0, wlan1, mlan0, usb0, ecc., ignorando le VLAN interne BMW 169.254.x.x / 160.48.x.x).
 *   3. Forza localAddress sull'interfaccia mgu-uplink quando la subnet coincide, cosi' il traffico verso
 *      la dashcam funziona ANCHE quando il Wi-Fi della 70mai non ha accesso a Internet (assenza di default route).
 *   4. In modalita' "auto", testa automaticamente il gateway rilevato da MGU Store + 192.168.0.1 + 192.72.1.1
 *      sia su porta HTTP 80 sia su porta RTSP 554.
 */

var fs = require('fs');
var path = require('path');
var http = require('http');
var net = require('net');
var urlMod = require('url');
var os = require('os');

var SD_PATHS = ['/sd/', '/SD/', '/DCIM/', '/sdcard/', '/Normal/', '/Event/', '/Parking/'];
var USB_ROOTS = ['/media', '/mnt', '/tmp/mnt', '/run/media'];
var KNOWN_70MAI_IPS = ['192.168.0.1', '192.72.1.1', '192.168.1.1'];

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

function sameSubnet24(ipA, ipB) {
    if (!ipA || !ipB) return false;
    var a = String(ipA).split('.');
    var b = String(ipB).split('.');
    return a.length === 4 && b.length === 4 && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function guessGateway24(ip) {
    var p = String(ip || '').split('.');
    if (p.length !== 4) return null;
    return p[0] + '.' + p[1] + '.' + p[2] + '.1';
}

function isInternalBmwInterface(ifaceName, ip) {
    if (!ip) return true;
    // Link-local & subnet diagnostiche interne BMW (SOME/IP, Ethernet interna OABR/ZGW)
    if (ip.indexOf('169.254.') === 0 || ip.indexOf('160.48.') === 0 || ip.indexOf('127.') === 0) return true;
    var low = String(ifaceName || '').toLowerCase();
    if (low.indexOf('vlan') === 0 || low.indexOf('can') === 0 || low.indexOf('lo') === 0 || low.indexOf('eth0.') === 0) return true;
    return false;
}

function isPreferredUplinkName(ifaceName) {
    var low = String(ifaceName || '').toLowerCase();
    return low.indexOf('wlan') === 0 || low.indexOf('wl') === 0 || low.indexOf('mlan') === 0 ||
           low.indexOf('usb') === 0 || low.indexOf('enx') === 0 || low.indexOf('rndis') === 0 ||
           low.indexOf('wwan') === 0;
}

/** Legge /proc/net/route su Linux MGU per trovare il vero gateway DHCP assegnato a wlan0/usb0 */
function readLinuxGateways() {
    var map = {};
    if (process.platform !== 'linux') return map;
    try {
        var txt = fs.readFileSync('/proc/net/route', 'utf8');
        var lines = txt.split(/\r?\n/);
        for (var i = 1; i < lines.length; i++) {
            var cols = lines[i].trim().split(/\s+/);
            if (cols.length < 3) continue;
            var iface = cols[0];
            var gwHex = cols[2];
            if (gwHex && gwHex !== '00000000' && gwHex.length === 8) {
                var b0 = parseInt(gwHex.slice(6, 8), 16);
                var b1 = parseInt(gwHex.slice(4, 6), 16);
                var b2 = parseInt(gwHex.slice(2, 4), 16);
                var b3 = parseInt(gwHex.slice(0, 2), 16);
                if (!isNaN(b0) && !map[iface]) {
                    map[iface] = b0 + '.' + b1 + '.' + b2 + '.' + b3;
                }
            }
        }
    } catch (e) {}
    return map;
}

function readJsonSafe(p) {
    try {
        if (!fs.existsSync(p)) return null;
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
        return null;
    }
}

/**
 * Rileva lo stato dell'uplink Wi-Fi/USB gestito da MGU Store (mgu-uplink).
 * Legge prima il lease ufficiale di mgu-uplink (<dataDir>/uplink.json o /run/mgu-uplink/lease.json)
 * perche' mgu-uplink mette il gateway nella routing table 110 (non in /proc/net/route!).
 */
function detectMguUplink(dataDir) {
    var lease = (dataDir && readJsonSafe(path.join(dataDir, 'uplink.json'))) ||
                readJsonSafe('/run/mgu-uplink/lease.json');
    var routeGws = readLinuxGateways();
    var candidates = [];
    var allList = [];

    if (lease && lease.ip) {
        var leaseGw = lease.router || guessGateway24(lease.ip);
        candidates.push({
            iface: lease.interface || 'mgu-uplink',
            localIp: lease.ip,
            gateway: leaseGw,
            dns: Array.isArray(lease.dns) ? lease.dns : [],
            preferred: true,
            fromLease: true
        });
    }

    try {
        var ifaces = os.networkInterfaces();
        var names = Object.keys(ifaces);
        for (var i = 0; i < names.length; i++) {
            var name = names[i];
            var addrs = ifaces[name] || [];
            for (var j = 0; j < addrs.length; j++) {
                var info = addrs[j];
                var isV4 = info.family === 'IPv4' || info.family === 4;
                if (!isV4 || info.internal || !info.address) continue;
                allList.push(name + ':' + info.address);

                if (isInternalBmwInterface(name, info.address)) continue;
                if (lease && lease.ip === info.address) continue;
                var gw = routeGws[name] || guessGateway24(info.address);
                candidates.push({
                    iface: name,
                    localIp: info.address,
                    gateway: gw,
                    preferred: isPreferredUplinkName(name),
                    fromLease: false
                });
            }
        }
    } catch (e) {}

    candidates.sort(function (a, b) {
        if (a.fromLease !== b.fromLease) return a.fromLease ? -1 : 1;
        if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
        return 0;
    });

    var best = candidates[0] || null;
    if (!best) {
        return {
            found: false,
            iface: null,
            localIp: null,
            gateway: null,
            candidates: [],
            summary: allList.length ? ('Solo rete interna BMW (' + allList.join(', ') + ')') : 'Wi-Fi MGU Store disconnesso'
        };
    }

    return {
        found: true,
        iface: best.iface,
        localIp: best.localIp,
        gateway: best.gateway,
        fromLease: !!best.fromLease,
        candidates: candidates,
        summary: best.iface + ' (' + best.localIp + ' -> GW ' + best.gateway + (best.fromLease ? ' [lease]' : '') + ')'
    };
}

function findLocalBindForTarget(targetIp, uplink) {
    if (!uplink || !uplink.candidates) return null;
    for (var i = 0; i < uplink.candidates.length; i++) {
        var c = uplink.candidates[i];
        if (sameSubnet24(c.localIp, targetIp)) return c.localIp;
    }
    return null;
}

function probeTcpPort(host, port, localAddr, timeoutMs) {
    return new Promise(function (resolve) {
        var done = false;
        var sock = new net.Socket();
        var opts = { host: host, port: port };
        if (localAddr) opts.localAddress = localAddr;

        function finish(ok) {
            if (done) return;
            done = true;
            try { sock.destroy(); } catch (e) {}
            resolve(ok);
        }

        sock.setTimeout(timeoutMs || 1100);
        sock.on('connect', function () { finish(true); });
        sock.on('timeout', function () { finish(false); });
        sock.on('error', function () { finish(false); });
        try {
            sock.connect(opts);
        } catch (e) {
            finish(false);
        }
    });
}

function httpGet(targetUrl, timeoutMs, localAddr) {
    return new Promise(function (resolve, reject) {
        var parsed = urlMod.parse(targetUrl);
        var done = false;
        var opts = {
            hostname: parsed.hostname,
            port: parsed.port ? Number(parsed.port) : 80,
            path: parsed.path || '/',
            method: 'GET',
            headers: { 'User-Agent': 'BMW-MGU-70mai/2.2', 'Connection': 'close' }
        };
        if (localAddr) opts.localAddress = localAddr;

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

        req.setTimeout(timeoutMs || 1500, function () {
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
            if (/(normal|event|park|front|rear|back|dcim|media|video|emr|202)/i.test(clean)) {
                subdirs.push(fullUrl);
            }
        }
    }
    return { files: files, subdirs: subdirs };
}

function MaiA810Client(ctx, log) {
    this.ctx = ctx;
    this.log = log;
    this.ipSetting = 'auto';
    this.ip = '192.168.0.1';
    this.rtspPath = '/livestream/12';

    this.dataDir = (ctx && ctx.dataDir) || process.cwd();
    this.uplink = detectMguUplink(this.dataDir);
    this.status = 'DISCONNECTED';
    this.lastError = 'In attesa di scansione uplink MGU Store...';
    this.devInfo = null;
    this.portsInfo = 'HTTP 80: --  |  RTSP 554: --';
    this.clips = [];
    this.selectedIndex = 0;
    this.lastScanTime = null;
    this.scanning = false;

    this.savedDir = path.join((ctx && ctx.dataDir) || process.cwd(), 'clips');
    mkdirpSync(this.savedDir);
}

MaiA810Client.prototype.setConfig = function (ipSetting, rtspPath) {
    if (ipSetting) {
        this.ipSetting = ipSetting;
        if (ipSetting !== 'auto') {
            this.ip = ipSetting;
        } else if (this.uplink && this.uplink.gateway) {
            this.ip = this.uplink.gateway;
        }
    }
    if (rtspPath) this.rtspPath = rtspPath;
};

MaiA810Client.prototype.getLiveRtspUrl = function () {
    // Se la camera risponde su 192.72.1.1 e l'utente ha lasciato il default /livestream/12, suggerisce /liveRTSP/av4
    var p = this.rtspPath.charAt(0) === '/' ? this.rtspPath : '/' + this.rtspPath;
    return 'rtsp://' + this.ip + ':554' + p;
};

MaiA810Client.prototype._buildCandidateIps = function () {
    if (this.ipSetting && this.ipSetting !== 'auto') {
        return [this.ipSetting];
    }
    var list = [];
    if (this.uplink && this.uplink.gateway) {
        list.push(this.uplink.gateway);
    }
    for (var i = 0; i < KNOWN_70MAI_IPS.length; i++) {
        if (list.indexOf(KNOWN_70MAI_IPS[i]) === -1) list.push(KNOWN_70MAI_IPS[i]);
    }
    return list;
};

MaiA810Client.prototype.scan = function () {
    var self = this;
    if (self.scanning) return Promise.resolve();
    self.scanning = true;
    self.status = 'PROBING';
    self.lastError = null;
    self.uplink = detectMguUplink(self.dataDir);

    var candidates = self._buildCandidateIps();
    var foundClips = [];
    var wifiReached = false;
    var rtspOpen = false;
    var httpOpen = false;
    var authBlocked = false;
    var netErr = null;
    var activeIp = candidates[0] || '192.168.0.1';

    function addUniqueClip(clip) {
        for (var i = 0; i < foundClips.length; i++) {
            if (foundClips[i].filename === clip.filename) return;
        }
        foundClips.push(clip);
    }

    // 1. In modalita' Auto (o singolo IP), trova quale IP ha porta 80 o 554 aperta tramite MGU Store Uplink
    var probeChain = Promise.resolve(null);
    candidates.forEach(function (candIp) {
        probeChain = probeChain.then(function (winner) {
            if (winner) return winner;
            var bindIp = findLocalBindForTarget(candIp, self.uplink);
            return Promise.all([
                probeTcpPort(candIp, 80, bindIp, 950),
                probeTcpPort(candIp, 554, bindIp, 950)
            ]).then(function (res) {
                if (res[0] || res[1]) {
                    return { ip: candIp, bindIp: bindIp, p80: res[0], p554: res[1] };
                }
                return null;
            });
        });
    });

    return probeChain.then(function (hit) {
        var bindIp = null;
        if (hit) {
            activeIp = hit.ip;
            self.ip = hit.ip;
            bindIp = hit.bindIp;
            httpOpen = hit.p80;
            rtspOpen = hit.p554;
            wifiReached = true;
            // Adatta automaticamente il path RTSP tipico di 192.72.1.1 se era sul default
            if (hit.ip === '192.72.1.1' && self.rtspPath === '/livestream/12') {
                self.rtspPath = '/liveRTSP/av4';
            }
        } else {
            activeIp = self.ipSetting !== 'auto' ? self.ipSetting : (self.uplink.gateway || '192.168.0.1');
            self.ip = activeIp;
            bindIp = findLocalBindForTarget(activeIp, self.uplink);
        }

        self.portsInfo = 'HTTP 80: ' + (httpOpen ? 'APERTA' : 'CHIUSA') + '  |  RTSP 554: ' + (rtspOpen ? 'APERTA' : 'CHIUSA');
        if (!httpOpen && !hit) return;

        var base = 'http://' + activeIp;
        return httpGet(base + '/cgi-bin/getdevinfo.cgi', 1300, bindIp).then(function (info) {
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
                    return httpGet(pageUrl, 1200, bindIp).then(function (res) {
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
                        return httpGet(subUrl, 1200, bindIp).then(function (res) {
                            if (res.status === 200) {
                                var parsed = parseDirectoryHtml(res.body, subUrl);
                                parsed.files.forEach(addUniqueClip);
                            }
                        }).catch(function () {});
                    });
                });
                return subChain;
            });
        });
    }).then(function () {
        // 2. Scansione porte USB Mass Storage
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

        // 3. Clip salvate in locale sulla MGU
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
            self.lastError = '70mai rilevata su ' + self.ip + ' ma richiede conferma tasto fisico / token app (401/403).';
        } else if (wifiReached) {
            self.status = 'CONNECTED_WIFI';
            if (!foundClips.length) {
                self.lastError = rtspOpen
                    ? ('Connessa via MGU Store a ' + self.ip + ' (RTSP 554 pronta! Avvia Live RTSP).')
                    : ('Gateway ' + self.ip + ' risponde ma non espone /sd/: assicurati che MGU Store sia sul Wi-Fi 70mai!');
            } else {
                self.lastError = null;
            }
        } else if (usbFound) {
            self.status = 'CONNECTED_USB';
            self.lastError = null;
        } else {
            self.status = 'DISCONNECTED';
            if (!self.uplink.found) {
                self.lastError = 'Wi-Fi MGU Store spento: apri MGU Store -> Impostazioni -> Wi-Fi e connettilo alla 70mai!';
            } else {
                self.lastError = 'Nessuna 70mai su ' + self.ip + ' (MGU Store e\' su ' + self.uplink.localIp + ': collegalo al Wi-Fi 70mai!).';
            }
        }

        self.lastScanTime = new Date().toTimeString().slice(0, 8);
        self.scanning = false;
        if (self.log) self.log.info('70mai scan: ' + self.status + ' ip=' + self.ip + ' uplink=' + self.uplink.summary);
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
        var bindIp = findLocalBindForTarget(parsed.hostname, self.uplink);
        var out = fs.createWriteStream(dest);
        var opts = {
            hostname: parsed.hostname,
            port: parsed.port ? Number(parsed.port) : 80,
            path: parsed.path || '/'
        };
        if (bindIp) opts.localAddress = bindIp;

        var req = http.get(opts, function (res) {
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
