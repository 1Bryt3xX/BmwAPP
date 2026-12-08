'use strict';
/**
 * qr.js - Pure-JS ISO/IEC 18004 QR Code Generator (Byte mode, EC Level L, Versions 1..4).
 * Zero external dependencies. Produces a scannable N x N boolean matrix for up to 78 bytes.
 */

// GF(256) exp/log tables with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
    let x = 1;
    for (let i = 0; i < 255; i++) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function rsPoly(ecLen) {
    let g = [1];
    for (let i = 0; i < ecLen; i++) {
        const ng = new Array(g.length + 1).fill(0);
        const factor = EXP[i];
        for (let j = 0; j < g.length; j++) {
            ng[j] ^= g[j];
            ng[j + 1] ^= gfMul(g[j], factor);
        }
        g = ng;
    }
    return g;
}

function rsEncode(data, ecLen) {
    const gen = rsPoly(ecLen);
    const buf = new Uint8Array(data.length + ecLen);
    buf.set(data, 0);
    for (let i = 0; i < data.length; i++) {
        const coef = buf[i];
        if (coef !== 0) {
            for (let j = 0; j < gen.length; j++) {
                buf[i + j] ^= gfMul(gen[j], coef);
            }
        }
    }
    return buf.slice(data.length);
}

// Versions 1..4 (EC Level L, 1 RS block each)
const VERSIONS = [
    { ver: 1, size: 21, dataBytes: 19, ecBytes: 7, align: [] },
    { ver: 2, size: 25, dataBytes: 34, ecBytes: 10, align: [6, 18] },
    { ver: 3, size: 29, dataBytes: 55, ecBytes: 15, align: [6, 22] },
    { ver: 4, size: 33, dataBytes: 80, ecBytes: 20, align: [6, 26] },
];

// Standard ISO format strings for EC Level L (01) + masks 0..7
const FORMAT_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];

const MASK_FN = [
    (r, c) => ((r + c) & 1) === 0,
    (r) => (r & 1) === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
    (r, c) => ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0,
    (r, c) => ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0,
];

function encodeCodewords(bytes, spec) {
    const bits = [];
    const push = (val, n) => {
        for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    push(0b0100, 4); // Byte mode
    push(bytes.length, 8);
    for (let i = 0; i < bytes.length; i++) push(bytes[i], 8);
    const capBits = spec.dataBytes * 8;
    push(0, Math.min(4, capBits - bits.length));
    while (bits.length & 7) bits.push(0);
    const out = new Uint8Array(spec.dataBytes);
    for (let i = 0; i < bits.length; i += 8) {
        let b = 0;
        for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
        out[i >> 3] = b;
    }
    let idx = bits.length >> 3;
    const pad = [0xec, 0x11];
    for (let p = 0; idx < spec.dataBytes; idx++, p ^= 1) out[idx] = pad[p];
    const ec = rsEncode(out, spec.ecBytes);
    const full = new Uint8Array(spec.dataBytes + spec.ecBytes);
    full.set(out, 0);
    full.set(ec, spec.dataBytes);
    return full;
}

function buildEmptyGrid(spec) {
    const N = spec.size;
    const mod = Array.from({ length: N }, () => new Int8Array(N));
    const res = Array.from({ length: N }, () => new Uint8Array(N));

    const setRes = (r, c, v) => {
        if (r >= 0 && r < N && c >= 0 && c < N) {
            mod[r][c] = v ? 1 : 0;
            res[r][c] = 1;
        }
    };

    const finder = (r0, c0) => {
        for (let dr = -1; dr <= 7; dr++) {
            for (let dc = -1; dc <= 7; dc++) {
                const r = r0 + dr, c = c0 + dc;
                if (r < 0 || r >= N || c < 0 || c >= N) continue;
                const in7 = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                const dark = in7 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
                setRes(r, c, dark);
            }
        }
    };
    finder(0, 0);
    finder(0, N - 7);
    finder(N - 7, 0);

    // Timing patterns
    for (let i = 8; i < N - 8; i++) {
        const d = (i & 1) === 0;
        if (!res[6][i]) setRes(6, i, d);
        if (!res[i][6]) setRes(i, 6, d);
    }

    // Alignment patterns
    for (const ar of spec.align) {
        for (const ac of spec.align) {
            if (res[ar][ac]) continue;
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
                    setRes(ar + dr, ac + dc, dark);
                }
            }
        }
    }

    // Reserve format info areas + fixed dark module
    for (let i = 0; i < 9; i++) {
        if (i !== 6) {
            res[8][i] = 1;
            res[i][8] = 1;
        }
    }
    for (let i = N - 8; i < N; i++) {
        res[8][i] = 1;
        res[i][8] = 1;
    }
    setRes(N - 8, 8, 1);

    return { mod, res, N };
}

function placeData(grid, codewords) {
    const { mod, res, N } = grid;
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let dir = -1;
    for (let col = N - 1; col > 0; col -= 2) {
        if (col === 6) col--;
        for (let step = 0; step < N; step++) {
            const r = dir === -1 ? N - 1 - step : step;
            for (let dc = 0; dc < 2; dc++) {
                const c = col - dc;
                if (res[r][c]) continue;
                let bit = 0;
                if (bitIdx < totalBits) {
                    bit = (codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1;
                    bitIdx++;
                }
                mod[r][c] = bit;
            }
        }
        dir = -dir;
    }
}

function applyMaskAndFormat(baseMod, res, N, maskId) {
    const m = Array.from({ length: N }, (_, r) => {
        const row = new Uint8Array(N);
        for (let c = 0; c < N; c++) {
            row[c] = res[r][c] ? baseMod[r][c] : (baseMod[r][c] ^ (MASK_FN[maskId](r, c) ? 1 : 0));
        }
        return row;
    });

    const fmt = FORMAT_L[maskId];
    const bit = (i) => (fmt >>> i) & 1;
    // ISO/IEC 18004 7.9.1 - m[row][col]. First copy around the top-left finder:
    for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
    m[7][8] = bit(6);
    m[8][8] = bit(7);
    m[8][7] = bit(8);
    for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
    // Second copy: below the top-left finder's column and right of its row
    for (let i = 0; i < 8; i++) m[8][N - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) m[N - 15 + i][8] = bit(i);
    return m;
}

function penalty(m, N) {
    let score = 0;
    // Rule 1: runs of 5+ same color
    for (let r = 0; r < N; r++) {
        let run = 1;
        for (let c = 1; c < N; c++) {
            if (m[r][c] === m[r][c - 1]) {
                run++;
                if (run === 5) score += 3;
                else if (run > 5) score += 1;
            } else run = 1;
        }
    }
    for (let c = 0; c < N; c++) {
        let run = 1;
        for (let r = 1; r < N; r++) {
            if (m[r][c] === m[r - 1][c]) {
                run++;
                if (run === 5) score += 3;
                else if (run > 5) score += 1;
            } else run = 1;
        }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < N - 1; r++) {
        for (let c = 0; c < N - 1; c++) {
            const v = m[r][c];
            if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
        }
    }
    // Rule 4: dark ratio
    let dark = 0;
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) dark += m[r][c];
    const pct = (dark * 100) / (N * N);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
}

function generateQR(text) {
    const bytes = Buffer.from(String(text), 'utf8');
    // In Byte mode, total capacity of V1..V4-L is dataBytes - 2 (4-bit mode + 8-bit len + 4-bit term)
    const spec = VERSIONS.find((v) => bytes.length <= v.dataBytes - 2) || VERSIONS[VERSIONS.length - 1];
    const clipped = bytes.slice(0, spec.dataBytes - 2);
    const codewords = encodeCodewords(clipped, spec);
    const grid = buildEmptyGrid(spec);
    placeData(grid, codewords);

    let best = null;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
        const cand = applyMaskAndFormat(grid.mod, grid.res, grid.N, mask);
        const s = penalty(cand, grid.N);
        if (s < bestScore) {
            bestScore = s;
            best = cand;
        }
    }
    return best;
}

module.exports = { generateQR };
