'use strict';
/**
 * api_client.js - Real 70mai A810 Wi-Fi HTTP & USB Mass Storage Client.
 *
 * No simulated/mock data:
 *   - Probes the 70mai A810 web server on http://<ip>/ (CGI + /sd/ directory listings)
 *   - Scans local Linux USB mount points (/media, /mnt, /tmp/mnt) for A810 SD cards
 *   - Scans local saved clips in <dataDir>/clips
 *   - Reports exact connection status ('CONNECTED_WIFI', 'CONNECTED_USB', 'AUTH_REQUIRED', 'DISCONNECTED')
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const SD_PATHS = ['/sd/', '/SD/', '/sdcard/', '/Normal/', '/Event/', '/Parking/', '/Photo/'];
const USB_ROOTS = ['/media', '/mnt', '/tmp/mnt'];

function httpGet(url, timeoutMs) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: timeoutMs || 1800 }, (res) => {
            let body = '';
            res.on('data', (chunk) => {
                if (body.length < 512 * 1024) body += chunk.toString('utf8');
            });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('TIMEOUT')); });
        req.on('error', (err) => reject(err));
    });
}

function classifyFile(fullPath) {
    const up = fullPath.toUpperCase();
    if (up.includes('EVENT') || up.includes('EMR') || up.includes('EV_')) return 'event';
    if (up.includes('PARK') || up.includes('PK_')) return 'parking';
    return 'normal';
}

function parseHtmlLinks(html, baseUrl) {
    const out = [];
    const re = /href\s*=\s*["']([^"']+)["']/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
        const href = m[1];
        if (!href || href === '../' || href.startsWith('?')) continue;
        const clean = href.split('?')[0];
        if (/\.(mp4|ts|mov)$/i.test(clean)) {
            const url = clean.startsWith('http') ? clean : (clean.startsWith('/') ? baseUrl.replace(/\/+$/, '') + clean : baseUrl + clean);
            const name = path.basename(clean);
            out.push({
                id: 'wifi_' + name,
                filename: name,
                source: 'wifi',
                url,
                type: classifyFile(clean),
                sizeMb: null,
            });
        }
    }
    return out;
}

class MaiA810Client {
    constructor(ctx, log) {
        this.ctx = ctx;
        this.log = log;
        this.ip = '192.168.0.1';
        this.rtspPath = '/livestream/12';

        this.status = 'DISCONNECTED'; // 'DISCONNECTED' | 'PROBING' | 'CONNECTED_WIFI' | 'CONNECTED_USB' | 'AUTH_REQUIRED'
        this.lastError = 'Non ancora scansionata';
        this.devInfo = null;
        this.sdStatus = null;
        this.clips = [];
        this.selectedIndex = 0;
        this.lastScanTime = null;
        this.scanning = false;

        this.savedDir = path.join(ctx.dataDir || process.cwd(), 'clips');
        try { fs.mkdirSync(this.savedDir, { recursive: true }); } catch (e) {}
    }

    setConfig(ip, rtspPath) {
        if (ip) this.ip = ip;
        if (rtspPath) this.rtspPath = rtspPath;
    }

    getLiveRtspUrl() {
        const p = this.rtspPath.startsWith('/') ? this.rtspPath : '/' + this.rtspPath;
        return 'rtsp://' + this.ip + ':554' + p;
    }

    async scan() {
        if (this.scanning) return;
        this.scanning = true;
        this.status = 'PROBING';
        this.lastError = null;
        const foundClips = [];

        // 1. Probe 70mai A810 HTTP server
        const base = 'http://' + this.ip;
        let wifiReached = false;
        let authBlocked = false;
        let netErr = null;

        try {
            const info = await httpGet(base + '/cgi-bin/getdevinfo.cgi', 1500);
            if (info.status === 200) {
                wifiReached = true;
                this.devInfo = info.body.trim().slice(0, 180);
            } else if (info.status === 401 || info.status === 403) {
                authBlocked = true;
            }
        } catch (e) {
            netErr = e.code || e.message;
        }

        if (!authBlocked) {
            for (const sub of SD_PATHS) {
                try {
                    const res = await httpGet(base + sub, 1500);
                    if (res.status === 200) {
                        wifiReached = true;
                        const links = parseHtmlLinks(res.body, base + sub);
                        for (const l of links) {
                            if (!foundClips.some((x) => x.filename === l.filename)) foundClips.push(l);
                        }
                    } else if (res.status === 401 || res.status === 403) {
                        authBlocked = true;
                    }
                } catch (e) {
                    if (!netErr) netErr = e.code || e.message;
                }
            }
        }

        // 2. Probe USB Mass Storage mounts (e.g. MicroSD reader or A810 in USB mode)
        let usbFound = false;
        for (const root of USB_ROOTS) {
            if (!fs.existsSync(root)) continue;
            const usbFiles = this._walkMp4(root, 3, 80);
            if (usbFiles.length > 0) {
                usbFound = true;
                for (const f of usbFiles) {
                    const st = fs.statSync(f);
                    foundClips.push({
                        id: 'usb_' + path.basename(f),
                        filename: path.basename(f),
                        source: 'usb',
                        url: f,
                        type: classifyFile(f),
                        sizeMb: Math.round(st.size / (1024 * 1024)),
                    });
                }
            }
        }

        // 3. Include locally cached clips on MGU
        const savedFiles = this._walkMp4(this.savedDir, 1, 40);
        for (const f of savedFiles) {
            if (foundClips.some((x) => x.filename === path.basename(f))) continue;
            const st = fs.statSync(f);
            foundClips.push({
                id: 'mgu_' + path.basename(f),
                filename: path.basename(f),
                source: 'mgu',
                url: f,
                type: classifyFile(f),
                sizeMb: Math.round(st.size / (1024 * 1024)),
            });
        }

        foundClips.sort((a, b) => b.filename.localeCompare(a.filename));
        this.clips = foundClips;
        if (this.selectedIndex >= this.clips.length) this.selectedIndex = 0;

        if (authBlocked) {
            this.status = 'AUTH_REQUIRED';
            this.lastError = 'A810 richiede autorizzazione app/tasto fisico (HTTP 401/403).';
        } else if (wifiReached) {
            this.status = 'CONNECTED_WIFI';
            this.lastError = foundClips.length ? null : 'Connesso a ' + this.ip + ', nessun file MP4 esposto su /sd/';
        } else if (usbFound) {
            this.status = 'CONNECTED_USB';
            this.lastError = null;
        } else {
            this.status = 'DISCONNECTED';
            this.lastError = '70mai non raggiungibile su ' + this.ip + ' (' + (netErr || 'nessuna risposta') + ')';
        }

        this.lastScanTime = new Date().toTimeString().slice(0, 8);
        this.scanning = false;
        if (this.log) this.log.info('70mai A810 scan: ' + this.status + ' (' + this.clips.length + ' clips)');
    }

    _walkMp4(dir, depth, limit) {
        const res = [];
        const walk = (d, lv) => {
            if (lv > depth || res.length >= limit) return;
            let entries;
            try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
            for (const ent of entries) {
                if (res.length >= limit) break;
                const full = path.join(d, ent.name);
                if (ent.isDirectory()) walk(full, lv + 1);
                else if (/\.(mp4|ts|mov)$/i.test(ent.name)) res.push(full);
            }
        };
        walk(dir, 0);
        return res;
    }

    getSelectedClip() {
        return this.clips[this.selectedIndex] || null;
    }

    nextClip() {
        if (this.clips.length) this.selectedIndex = (this.selectedIndex + 1) % this.clips.length;
    }

    prevClip() {
        if (this.clips.length) this.selectedIndex = (this.selectedIndex - 1 + this.clips.length) % this.clips.length;
    }

    /** Downloads a Wi-Fi clip or copies a USB clip onto MGU storage (<dataDir>/clips). */
    saveSelectedToMgu() {
        const clip = this.getSelectedClip();
        if (!clip) return Promise.reject(new Error('Nessun file selezionato'));
        const dest = path.join(this.savedDir, clip.filename);
        if (clip.source === 'usb' || clip.source === 'mgu') {
            if (clip.url !== dest) fs.copyFileSync(clip.url, dest);
            return Promise.resolve(dest);
        }
        return new Promise((resolve, reject) => {
            const out = fs.createWriteStream(dest);
            http.get(clip.url, (res) => {
                if (res.statusCode !== 200) {
                    out.close();
                    return reject(new Error('HTTP ' + res.statusCode));
                }
                res.pipe(out);
                out.on('finish', () => out.close(() => resolve(dest)));
            }).on('error', (err) => {
                out.close();
                reject(err);
            });
        });
    }
}

module.exports = MaiA810Client;
