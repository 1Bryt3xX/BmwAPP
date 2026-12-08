'use strict';
/**
 * video_player.js - Real RTSP / MP4 Video Decoder using ffmpeg -> RGBA frame buffer.
 *
 * Spawns ffmpeg on the MGU head unit (or host) to decode:
 *   - Live RTSP stream from 70mai A810 (e.g. rtsp://192.168.0.1:554/livestream/12)
 *   - Recorded MP4 clips (over HTTP or local USB / MGU file)
 * Outputs raw RGBA frames to setImage() for mgu-renderd GPU rendering.
 */
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');

const FFMPEG_CANDIDATES = [
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/var/opt/mgu-renderd/ffmpeg',
    '/var/opt/public/bin/ffmpeg',
];

function findFfmpeg() {
    for (const p of FFMPEG_CANDIDATES) {
        try { if (fs.existsSync(p)) return p; } catch (e) {}
    }
    try {
        const cmd = process.platform === 'win32' ? 'where' : 'which';
        const r = spawnSync(cmd, ['ffmpeg'], { encoding: 'utf8', timeout: 1000 });
        if (r.status === 0 && r.stdout) {
            const first = r.stdout.split(/\r?\n/).find((l) => l.trim());
            if (first) return first.trim();
        }
    } catch (e) {}
    return null;
}

class VideoPlayer {
    constructor(log) {
        this.log = log;
        this.ffmpegPath = findFfmpeg();
        this.proc = null;
        this.state = 'STOPPED'; // 'STOPPED' | 'STARTING' | 'PLAYING' | 'ERROR'
        this.lastError = this.ffmpegPath ? null : 'Binario ffmpeg non trovato sulla centralina MGU.';
        this.sourceUrl = null;
        this.isLive = false;

        this.w = 960;
        this.h = 540;
        this.framesDecoded = 0;
        this.fps = 0;
        this._fpsCount = 0;
        this._fpsTime = Date.now();
        this.startedAt = 0;

        this.onFrame = null;
    }

    setResolution(resStr) {
        const parts = String(resStr || '960x540').split('x').map(Number);
        if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
            this.w = parts[0];
            this.h = parts[1];
        }
    }

    play(sourceUrl, isLive) {
        this.stop();
        this.ffmpegPath = this.ffmpegPath || findFfmpeg();
        this.sourceUrl = sourceUrl;
        this.isLive = !!isLive;
        this.framesDecoded = 0;

        if (!this.ffmpegPath) {
            this.state = 'ERROR';
            this.lastError = 'ffmpeg non installato sulla MGU: impossibile decodificare RTSP/MP4.';
            if (this.log) this.log.warn(this.lastError);
            return false;
        }

        this.state = 'STARTING';
        this.lastError = null;
        this.startedAt = Date.now();

        const args = isLive
            ? ['-rtsp_transport', 'tcp', '-fflags', 'nobuffer', '-flags', 'low_delay', '-i', sourceUrl, '-an', '-vf', 'scale=' + this.w + ':' + this.h, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-r', '25', 'pipe:1']
            : ['-re', '-i', sourceUrl, '-an', '-vf', 'scale=' + this.w + ':' + this.h, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-r', '25', 'pipe:1'];

        const frameBytes = this.w * this.h * 4;
        let carry = Buffer.alloc(0);

        try {
            const proc = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
            this.proc = proc;

            proc.stdout.on('data', (chunk) => {
                if (this.proc !== proc) return;
                carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
                while (carry.length >= frameBytes) {
                    const frame = new Uint8Array(carry.subarray(0, frameBytes));
                    carry = carry.subarray(frameBytes);
                    this.state = 'PLAYING';
                    this.framesDecoded++;
                    this._fpsCount++;
                    const now = Date.now();
                    if (now - this._fpsTime >= 1000) {
                        this.fps = Math.round((this._fpsCount * 1000) / (now - this._fpsTime));
                        this._fpsCount = 0;
                        this._fpsTime = now;
                    }
                    if (this.onFrame) this.onFrame(frame, this.w, this.h);
                }
            });

            let errTail = '';
            proc.stderr.on('data', (d) => {
                errTail = (errTail + d.toString('utf8')).slice(-300);
            });

            proc.on('error', (err) => {
                if (this.proc !== proc) return;
                this.state = 'ERROR';
                this.lastError = err.message;
                this.proc = null;
            });

            proc.on('close', (code) => {
                if (this.proc !== proc) return;
                this.proc = null;
                if (code !== 0 && this.framesDecoded === 0) {
                    this.state = 'ERROR';
                    const lines = errTail.trim().split(/\r?\n/);
                    this.lastError = lines[lines.length - 1] || ('ffmpeg uscita codice ' + code);
                } else {
                    this.state = 'STOPPED';
                }
            });

            if (this.log) this.log.info('ffmpeg started: ' + sourceUrl);
            return true;
        } catch (e) {
            this.state = 'ERROR';
            this.lastError = e.message;
            this.proc = null;
            return false;
        }
    }

    stop() {
        if (this.proc) {
            try { this.proc.kill('SIGTERM'); } catch (e) {}
            this.proc = null;
        }
        this.state = 'STOPPED';
        this.fps = 0;
    }

    getElapsedSec() {
        if (this.state !== 'PLAYING' && this.state !== 'STARTING') return 0;
        return Math.floor((Date.now() - this.startedAt) / 1000);
    }
}

module.exports = VideoPlayer;
