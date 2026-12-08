'use strict';
/**
 * jpeg_decoder.js - Pure-JS Baseline DCT JPEG -> RGBA Decoder (Strict Node 8).
 *
 * Zero dependencies, zero per-frame heap allocations (reuses component planes and output RGBA buffer).
 * Supports 8-bit Baseline JPEG (SOF0): 4:2:0, 4:2:2, 4:4:4 and Grayscale, plus DRI restart markers.
 */

var ZIGZAG = new Uint8Array([
     0,  1,  8, 16,  9,  2,  3, 10,
    17, 24, 32, 25, 18, 11,  4,  5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13,  6,  7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63
]);

// Clamp table: CLAMP[256 + x] clamps x in [-256..511] to [0..255]
var CLAMP = new Uint8Array(1024);
(function initClamp() {
    var i;
    for (i = 0; i < 256; i++) CLAMP[i] = 0;
    for (i = 256; i < 512; i++) CLAMP[i] = i - 256;
    for (i = 512; i < 1024; i++) CLAMP[i] = 255;
})();

// Precomputed YCbCr -> RGB offset tables (fixed-point << 16)
var CR_TO_R = new Int32Array(256);
var CB_TO_B = new Int32Array(256);
var CR_TO_G = new Int32Array(256);
var CB_TO_G = new Int32Array(256);
(function initColorTables() {
    var i, v;
    for (i = 0; i < 256; i++) {
        v = i - 128;
        CR_TO_R[i] = (91881 * v + 32768) >> 16;   //  1.40200 * v
        CB_TO_B[i] = (116130 * v + 32768) >> 16;  //  1.77200 * v
        CR_TO_G[i] = (-46802 * v);                // -0.71414 * v (shifted at sum)
        CB_TO_G[i] = (-22554 * v + 32768);        // -0.34414 * v
    }
})();

// Shared scratch buffers for 8x8 DCT / IDCT (allocated once)
var DCT_COEF = new Int32Array(64);
var IDCT_WS = new Int32Array(64);

/** Reference IJG integer 8x8 IDCT -> writes 64 clamped [0..255] samples into plane at (bx, by) with stride. */
function idct8x8(coef, plane, bx, by, stride) {
    var ws = IDCT_WS;
    var i, p, dcval;
    var z1, z2, z3, z4, z5, tmp0, tmp1, tmp2, tmp3, tmp10, tmp11, tmp12, tmp13;

    // Pass 1: process columns into ws
    for (i = 0; i < 8; i++) {
        if (coef[i + 8] === 0 && coef[i + 16] === 0 && coef[i + 24] === 0 &&
            coef[i + 32] === 0 && coef[i + 40] === 0 && coef[i + 48] === 0 && coef[i + 56] === 0) {
            dcval = coef[i] << 2;
            ws[i] = dcval; ws[i + 8] = dcval; ws[i + 16] = dcval; ws[i + 24] = dcval;
            ws[i + 32] = dcval; ws[i + 40] = dcval; ws[i + 48] = dcval; ws[i + 56] = dcval;
            continue;
        }
        z2 = coef[i + 16];
        z3 = coef[i + 48];
        z1 = (z2 + z3) * 4433;
        tmp2 = z1 + z3 * (-15137);
        tmp3 = z1 + z2 * 6270;

        z2 = coef[i];
        z3 = coef[i + 32];
        tmp0 = (z2 + z3) << 13;
        tmp1 = (z2 - z3) << 13;

        tmp10 = tmp0 + tmp3;
        tmp13 = tmp0 - tmp3;
        tmp11 = tmp1 + tmp2;
        tmp12 = tmp1 - tmp2;

        tmp0 = coef[i + 56];
        tmp1 = coef[i + 40];
        tmp2 = coef[i + 24];
        tmp3 = coef[i + 8];

        z1 = tmp0 + tmp3;
        z2 = tmp1 + tmp2;
        z3 = tmp0 + tmp2;
        z4 = tmp1 + tmp3;
        z5 = (z3 + z4) * 9633;

        tmp0 = tmp0 * 2446;
        tmp1 = tmp1 * 16819;
        tmp2 = tmp2 * 25172;
        tmp3 = tmp3 * 12299;
        z1 = z1 * (-7373);
        z2 = z2 * (-20995);
        z3 = z3 * (-16069);
        z4 = z4 * (-3196);

        z3 += z5;
        z4 += z5;
        tmp0 += z1 + z3;
        tmp1 += z2 + z4;
        tmp2 += z2 + z3;
        tmp3 += z1 + z4;

        ws[i]      = (tmp10 + tmp3 + 1024) >> 11;
        ws[i + 56] = (tmp10 - tmp3 + 1024) >> 11;
        ws[i + 8]  = (tmp11 + tmp2 + 1024) >> 11;
        ws[i + 48] = (tmp11 - tmp2 + 1024) >> 11;
        ws[i + 16] = (tmp12 + tmp1 + 1024) >> 11;
        ws[i + 40] = (tmp12 - tmp1 + 1024) >> 11;
        ws[i + 24] = (tmp13 + tmp0 + 1024) >> 11;
        ws[i + 32] = (tmp13 - tmp0 + 1024) >> 11;
    }

    // Pass 2: process rows from ws into plane
    for (i = 0; i < 8; i++) {
        p = i << 3;
        var rowOff = (by + i) * stride + bx;
        if (ws[p + 1] === 0 && ws[p + 2] === 0 && ws[p + 3] === 0 &&
            ws[p + 4] === 0 && ws[p + 5] === 0 && ws[p + 6] === 0 && ws[p + 7] === 0) {
            dcval = CLAMP[256 + 128 + ((ws[p] + 16) >> 5)];
            plane[rowOff]     = dcval; plane[rowOff + 1] = dcval;
            plane[rowOff + 2] = dcval; plane[rowOff + 3] = dcval;
            plane[rowOff + 4] = dcval; plane[rowOff + 5] = dcval;
            plane[rowOff + 6] = dcval; plane[rowOff + 7] = dcval;
            continue;
        }
        z2 = ws[p + 2];
        z3 = ws[p + 6];
        z1 = (z2 + z3) * 4433;
        tmp2 = z1 + z3 * (-15137);
        tmp3 = z1 + z2 * 6270;

        tmp0 = (ws[p] + ws[p + 4]) << 13;
        tmp1 = (ws[p] - ws[p + 4]) << 13;

        tmp10 = tmp0 + tmp3;
        tmp13 = tmp0 - tmp3;
        tmp11 = tmp1 + tmp2;
        tmp12 = tmp1 - tmp2;

        tmp0 = ws[p + 7];
        tmp1 = ws[p + 5];
        tmp2 = ws[p + 3];
        tmp3 = ws[p + 1];

        z1 = tmp0 + tmp3;
        z2 = tmp1 + tmp2;
        z3 = tmp0 + tmp2;
        z4 = tmp1 + tmp3;
        z5 = (z3 + z4) * 9633;

        tmp0 = tmp0 * 2446;
        tmp1 = tmp1 * 16819;
        tmp2 = tmp2 * 25172;
        tmp3 = tmp3 * 12299;
        z1 = z1 * (-7373);
        z2 = z2 * (-20995);
        z3 = z3 * (-16069);
        z4 = z4 * (-3196);

        z3 += z5;
        z4 += z5;
        tmp0 += z1 + z3;
        tmp1 += z2 + z4;
        tmp2 += z2 + z3;
        tmp3 += z1 + z4;

        plane[rowOff]     = CLAMP[256 + 128 + ((tmp10 + tmp3 + 131072) >> 18)];
        plane[rowOff + 7] = CLAMP[256 + 128 + ((tmp10 - tmp3 + 131072) >> 18)];
        plane[rowOff + 1] = CLAMP[256 + 128 + ((tmp11 + tmp2 + 131072) >> 18)];
        plane[rowOff + 6] = CLAMP[256 + 128 + ((tmp11 - tmp2 + 131072) >> 18)];
        plane[rowOff + 2] = CLAMP[256 + 128 + ((tmp12 + tmp1 + 131072) >> 18)];
        plane[rowOff + 5] = CLAMP[256 + 128 + ((tmp12 - tmp1 + 131072) >> 18)];
        plane[rowOff + 3] = CLAMP[256 + 128 + ((tmp13 + tmp0 + 131072) >> 18)];
        plane[rowOff + 4] = CLAMP[256 + 128 + ((tmp13 - tmp0 + 131072) >> 18)];
    }
}

function buildHuffTable(counts, symbols) {
    var maxCode = new Int32Array(18);
    var valPtr = new Int32Array(18);
    var fast = new Int16Array(256);
    var i, j, code = 0, k = 0;

    for (i = 0; i < 256; i++) fast[i] = -1;

    for (i = 1; i <= 16; i++) {
        var cnt = counts[i];
        if (cnt === 0) {
            maxCode[i] = -1;
        } else {
            valPtr[i] = k - code;
            for (j = 0; j < cnt; j++) {
                var sym = symbols[k];
                if (i <= 8) {
                    var prefix = code << (8 - i);
                    var span = 1 << (8 - i);
                    var entry = (sym << 4) | i;
                    var s;
                    for (s = 0; s < span; s++) fast[prefix | s] = entry;
                }
                code++;
                k++;
            }
            maxCode[i] = code - 1;
        }
        code <<= 1;
    }
    return { maxCode: maxCode, valPtr: valPtr, symbols: symbols, fast: fast };
}

function JpegStreamDecoder() {
    this.poolKey = '';
    this.rgba = null;
    this.planes = [null, null, null];
}

JpegStreamDecoder.prototype._allocPlanes = function (w, h, mcuCols, mcuRows, maxH, maxV) {
    var pw = mcuCols * maxH * 8;
    var ph = mcuRows * maxV * 8;
    var key = w + 'x' + h + ':' + pw + 'x' + ph;
    if (this.poolKey !== key) {
        this.poolKey = key;
        this.rgba = new Uint8Array(w * h * 4);
        this.planes[0] = new Uint8Array(pw * ph);
        this.planes[1] = new Uint8Array(pw * ph);
        this.planes[2] = new Uint8Array(pw * ph);
    }
};

JpegStreamDecoder.prototype.decode = function (buf) {
    var len = buf.length;
    if (len < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) {
        throw new Error('Not a valid JPEG');
    }

    var pos = 2;
    var qTables = [null, null, null, null];
    var dcTables = [null, null, null, null];
    var acTables = [null, null, null, null];
    var width = 0, height = 0, comps = null;
    var maxH = 1, maxV = 1, resetInterval = 0;

    while (pos < len) {
        if (buf[pos] !== 0xFF) { pos++; continue; }
        while (pos < len && buf[pos] === 0xFF) pos++;
        if (pos >= len) break;
        var marker = buf[pos++];

        if (marker === 0xD9) break; // EOI
        if (marker === 0xD8 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) continue;

        if (pos + 2 > len) break;
        var segLen = (buf[pos] << 8) | buf[pos + 1];
        var segEnd = pos + segLen;
        pos += 2;

        if (marker === 0xDB) { // DQT
            while (pos < segEnd) {
                var qtInfo = buf[pos++];
                var qtPrec = qtInfo >> 4;
                var qtId = qtInfo & 0x0F;
                var qt = new Int32Array(64);
                var qi;
                for (qi = 0; qi < 64; qi++) {
                    if (qtPrec === 0) {
                        qt[ZIGZAG[qi]] = buf[pos++];
                    } else {
                        qt[ZIGZAG[qi]] = (buf[pos] << 8) | buf[pos + 1];
                        pos += 2;
                    }
                }
                qTables[qtId] = qt;
            }
        } else if (marker === 0xC0) { // SOF0 (Baseline DCT)
            pos++; // precision (8)
            height = (buf[pos] << 8) | buf[pos + 1]; pos += 2;
            width = (buf[pos] << 8) | buf[pos + 1]; pos += 2;
            var nComp = buf[pos++];
            comps = [];
            maxH = 1; maxV = 1;
            var ci;
            for (ci = 0; ci < nComp; ci++) {
                var cid = buf[pos++];
                var samp = buf[pos++];
                var qid = buf[pos++];
                var hs = samp >> 4;
                var vs = samp & 0x0F;
                if (hs > maxH) maxH = hs;
                if (vs > maxV) maxV = vs;
                comps.push({ id: cid, h: hs, v: vs, qId: qid, dcId: 0, acId: 0, pred: 0, stride: 0 });
            }
        } else if (marker === 0xC2) {
            throw new Error('Progressive JPEG non supportato: usa Baseline');
        } else if (marker === 0xC4) { // DHT
            while (pos < segEnd) {
                var htInfo = buf[pos++];
                var htClass = htInfo >> 4;
                var htId = htInfo & 0x0F;
                var counts = new Uint8Array(17);
                var totalSyms = 0, li;
                for (li = 1; li <= 16; li++) {
                    counts[li] = buf[pos++];
                    totalSyms += counts[li];
                }
                var syms = new Uint8Array(totalSyms);
                for (li = 0; li < totalSyms; li++) syms[li] = buf[pos++];
                var tbl = buildHuffTable(counts, syms);
                if (htClass === 0) dcTables[htId] = tbl;
                else acTables[htId] = tbl;
            }
        } else if (marker === 0xDD) { // DRI
            resetInterval = (buf[pos] << 8) | buf[pos + 1];
            pos = segEnd;
        } else if (marker === 0xDA) { // SOS
            if (!comps || width <= 0 || height <= 0) throw new Error('SOS senza SOF0');
            var sCount = buf[pos++];
            var si, cj;
            for (si = 0; si < sCount; si++) {
                var scId = buf[pos++];
                var tdta = buf[pos++];
                for (cj = 0; cj < comps.length; cj++) {
                    if (comps[cj].id === scId) {
                        comps[cj].dcId = tdta >> 4;
                        comps[cj].acId = tdta & 0x0F;
                        break;
                    }
                }
            }
            pos = segEnd; // Start of entropy-coded scan
            break;
        } else {
            pos = segEnd;
        }
    }

    if (!comps || width <= 0 || height <= 0) {
        throw new Error('JPEG incompleto');
    }

    var mcuW = maxH * 8;
    var mcuH = maxV * 8;
    var mcuCols = Math.ceil(width / mcuW);
    var mcuRows = Math.ceil(height / mcuH);
    this._allocPlanes(width, height, mcuCols, mcuRows, maxH, maxV);

    var cIdx;
    for (cIdx = 0; cIdx < comps.length; cIdx++) {
        comps[cIdx].pred = 0;
        comps[cIdx].stride = mcuCols * comps[cIdx].h * 8;
    }

    // Bit reader state
    var bitBuf = 0;
    var bitCnt = 0;
    var pendingMarker = 0;

    function fillBits() {
        while (bitCnt <= 16) {
            if (pendingMarker !== 0 || pos >= len) {
                bitBuf = ((bitBuf << 8) & 0xFFFFFF);
                bitCnt += 8;
                continue;
            }
            var b = buf[pos++];
            if (b === 0xFF) {
                if (pos >= len) {
                    pendingMarker = 0xD9;
                    continue;
                }
                var nb = buf[pos++];
                if (nb === 0x00) {
                    b = 0xFF;
                } else {
                    while (nb === 0xFF && pos < len) nb = buf[pos++];
                    pendingMarker = nb;
                    continue;
                }
            }
            bitBuf = (bitBuf << 8) | b;
            bitCnt += 8;
        }
    }

    function decodeHuff(ht) {
        if (bitCnt < 16) fillBits();
        var peek8 = (bitBuf >>> (bitCnt - 8)) & 0xFF;
        var fastVal = ht.fast[peek8];
        if (fastVal >= 0) {
            bitCnt -= (fastVal & 0x0F);
            return fastVal >> 4;
        }
        var code = (bitBuf >>> (bitCnt - 8)) & 0xFF;
        var sz = 9;
        bitCnt -= 8;
        while (sz <= 16) {
            if (bitCnt === 0) fillBits();
            bitCnt--;
            code = (code << 1) | ((bitBuf >>> bitCnt) & 1);
            if (code <= ht.maxCode[sz]) {
                return ht.symbols[code + ht.valPtr[sz]];
            }
            sz++;
        }
        return 0;
    }

    function receiveExtend(nbits) {
        if (bitCnt < nbits) fillBits();
        bitCnt -= nbits;
        var v = (bitBuf >>> bitCnt) & ((1 << nbits) - 1);
        if (v < (1 << (nbits - 1))) {
            v += (-1 << nbits) + 1;
        }
        return v;
    }

    var mcuCount = 0;
    var mr, mc, ci2, vy, hx, k;

    for (mr = 0; mr < mcuRows; mr++) {
        for (mc = 0; mc < mcuCols; mc++) {
            if (resetInterval > 0 && mcuCount > 0 && (mcuCount % resetInterval) === 0) {
                // Consume restart marker 0xFFD0..0xFFD7
                bitBuf = 0;
                bitCnt = 0;
                if (pendingMarker >= 0xD0 && pendingMarker <= 0xD7) {
                    pendingMarker = 0;
                } else {
                    while (pos < len - 1) {
                        if (buf[pos] === 0xFF && buf[pos + 1] >= 0xD0 && buf[pos + 1] <= 0xD7) {
                            pos += 2;
                            break;
                        }
                        pos++;
                    }
                }
                for (ci2 = 0; ci2 < comps.length; ci2++) comps[ci2].pred = 0;
            }

            for (ci2 = 0; ci2 < comps.length; ci2++) {
                var comp = comps[ci2];
                var dcT = dcTables[comp.dcId];
                var acT = acTables[comp.acId];
                var qT = qTables[comp.qId];
                var plane = this.planes[ci2];

                for (vy = 0; vy < comp.v; vy++) {
                    for (hx = 0; hx < comp.h; hx++) {
                        DCT_COEF.fill(0);

                        // DC
                        var s = decodeHuff(dcT);
                        if (s !== 0) comp.pred += receiveExtend(s);
                        DCT_COEF[0] = comp.pred * qT[0];

                        // AC
                        k = 1;
                        while (k < 64) {
                            var rs = decodeHuff(acT);
                            var r = rs >> 4;
                            var sAc = rs & 0x0F;
                            if (sAc === 0) {
                                if (r === 15) { k += 16; continue; }
                                break;
                            }
                            k += r;
                            if (k >= 64) break;
                            var zPos = ZIGZAG[k];
                            DCT_COEF[zPos] = receiveExtend(sAc) * qT[zPos];
                            k++;
                        }

                        idct8x8(
                            DCT_COEF,
                            plane,
                            (mc * comp.h + hx) * 8,
                            (mr * comp.v + vy) * 8,
                            comp.stride
                        );
                    }
                }
            }
            mcuCount++;
        }
    }

    // Color conversion: YCbCr (or Grayscale) -> RGBA
    var out = this.rgba;
    var yPlane = this.planes[0];
    var yStride = comps[0].stride;

    if (comps.length === 1) {
        var gy, gx, yRow, oIdx = 0;
        for (gy = 0; gy < height; gy++) {
            yRow = gy * yStride;
            for (gx = 0; gx < width; gx++) {
                var lum = yPlane[yRow + gx];
                out[oIdx] = lum;
                out[oIdx + 1] = lum;
                out[oIdx + 2] = lum;
                out[oIdx + 3] = 255;
                oIdx += 4;
            }
        }
    } else {
        var cbPlane = this.planes[1];
        var crPlane = this.planes[2];
        var cStride = comps[1].stride;
        var hShift = (maxH === 2 && comps[1].h === 1) ? 1 : 0;
        var vShift = (maxV === 2 && comps[1].v === 1) ? 1 : 0;
        var py, px, yBase, cBase, outPos = 0;

        for (py = 0; py < height; py++) {
            yBase = py * yStride;
            cBase = (py >> vShift) * cStride;
            for (px = 0; px < width; px++) {
                var Y = yPlane[yBase + px];
                var cOff = cBase + (px >> hShift);
                var Cb = cbPlane[cOff];
                var Cr = crPlane[cOff];

                out[outPos]     = CLAMP[256 + Y + CR_TO_R[Cr]];
                out[outPos + 1] = CLAMP[256 + Y + ((CB_TO_G[Cb] + CR_TO_G[Cr]) >> 16)];
                out[outPos + 2] = CLAMP[256 + Y + CB_TO_B[Cb]];
                out[outPos + 3] = 255;
                outPos += 4;
            }
        }
    }

    return { width: width, height: height, data: out };
};

module.exports = { JpegStreamDecoder: JpegStreamDecoder };
