#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""
mgu-videodec daemon (videodecd.py) — Video decoder tool for BMW iDrive 7 (MGU Store)
Built directly on RideTube's architecture (JustAnotherPU/ridetube, GPL-3.0-or-later):
  - Listens on Unix socket /run/mgu-videodec/ctl.sock (0660 root:tm_oap_app)
  - H.264 MP4 clips (USB / Wi-Fi HTTP): demuxes standard stbl MP4 & fragmented fMP4
    into /run/mgu-videodec-media/index.bin (MGYI) + video.h264 (Annex-B) and runs
    RideTube's hardware GPU decoder `ytdec` (Intel HD 505 MediaSDK -> /dev/shm/mgu-video-ridetube)
  - H.265/HEVC 4K MP4 clips & Live RTSP streams: decodes via static ffmpeg cached in
    /var/opt/mgu-videodec/cache/ffmpeg directly into /dev/shm/mgu-video-dashcam (MGVF I420)
  - Internet downloads (for the optional HEVC/RTSP ffmpeg addon) run in a dedicated
    non-root fetch UID registered in /var/opt/mgu-uplink/uids.d/mgu-videodec, using
    RideTube's exact mgu-uplink UDP DNS resolver + mgu-python cacert.pem + MGU Store proxy.
"""

import ctypes
from fractions import Fraction
try:
    import grp
except ImportError:
    grp = None
import gzip
import hashlib
import http.client
import io
import json
import mmap
import os
try:
    import pwd
except ImportError:
    pwd = None
import re
import shutil
import signal
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

VERSION = '1.1.1'
SELF_ID = 'mgu-videodec'

HERE = os.path.dirname(os.path.abspath(__file__))
YTDEC_BIN = os.environ.get('MGU_VIDEODEC_YTDEC', os.path.join(HERE, 'ytdec'))
VAR_ROOT = os.environ.get('MGU_VIDEODEC_ROOT', '/var/opt/mgu-videodec')
CACHE_DIR = os.path.join(VAR_ROOT, 'cache')
LOG_DIR = os.path.join(VAR_ROOT, 'log')
STATE_DIR = os.path.join(VAR_ROOT, 'state')
MEDIA_DIR = os.environ.get('MGU_VIDEODEC_MEDIA', '/run/mgu-videodec-media')
SOCK_PATH = os.environ.get('MGU_VIDEODEC_SOCK', '/run/mgu-videodec/ctl.sock')

LEASE_FILE = '/run/mgu-uplink/lease.json'
STORE_CONF = '/var/opt/mgu-updater/updater.local.conf'
CA_FILE = '/var/opt/mgu-python/current/ssl/cacert.pem'
NO_CHECK_TIME = 0x200000  # OpenSSL X509_V_FLAG_NO_CHECK_TIME (head unit clock off)

SHM_YTDEC = '/dev/shm/mgu-video-ridetube'
SHM_FFMPEG = '/dev/shm/mgu-video-dashcam'

FFMPEG_URL = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64.gz'
FFMPEG_SHA256 = 'ed652b2f32e0851d1946894fb8333f5b677c1b2ce6b9d187910a67f8b99da028'
FFMPEG_CACHE = os.path.join(CACHE_DIR, 'ffmpeg')

# MGYI frame index (ytdec/src/index.h)
HDR = struct.Struct('<4sHHHHHxxI4s8x')  # 32 bytes: magic, ver, w, h, fps_n, fps_d, count, codec
REC = struct.Struct('<IQIB')            # 17 bytes: pts_ms, pos, size, key

# MGVF shared-memory frame file (mgu-render PROTOCOL.md & ytdec/src/mgvf.h)
MGVF_HEAD = struct.Struct('<9I28x')     # 64 bytes: magic, ver, w, h, seq, slot, nslot, matrix, full
MGVF_MAGIC = 0x4656474D                 # "MGVF"


def log(msg):
    ts = time.strftime('%Y-%m-%d %H:%M:%S')
    sys.stdout.write(f'{ts} [mgu-videodec] {msg}\n')
    sys.stdout.flush()


def mono_ms():
    return int(time.monotonic() * 1000)


# =====================================================================
# 1. MGU-UPLINK FETCH UID, DNS RESOLVER & STORE PROXY (from RideTube)
# =====================================================================

MAX_UID = 60000
MAINAPPS = [
    ('/usr/lib/oap-mainapp', 'HmiMain3D'),
    ('/usr/lib/oap-mainapp21', 'Hmi8'),
]


def _read_lines(path):
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            return f.read().splitlines()
    except OSError:
        return []


def _read_json(path):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _write_atomic(path, text, mode=0o644):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            if f.read() == text:
                return
    except OSError:
        pass
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, text.encode('utf-8'))
    finally:
        os.close(fd)
    os.replace(tmp, path)


def pick_fetch_uid():
    """Pick and register a non-root UID allowed through mgu-uplink's nftables firewall."""
    uids_file = os.path.join(STATE_DIR, 'uids.json')
    saved = _read_json(uids_file) or {}
    kept = saved.get('fetch')

    have = [(r, h) for r, h in MAINAPPS if os.path.isfile(os.path.join(r, 'config', 'base.json'))]
    chosen = have[0] if len(have) == 1 else None
    if len(have) > 1:
        comms = set()
        try:
            for n in os.listdir('/proc'):
                if n.isdigit():
                    ls = _read_lines(f'/proc/{n}/comm')
                    if ls:
                        comms.add(ls[0].strip())
        except OSError:
            pass
        matches = [x for x in have if x[1] in comms]
        chosen = matches[0] if len(matches) == 1 else have[0]

    ranges = []
    own_uids = []
    if chosen:
        cfg = _read_json(os.path.join(chosen[0], 'config', 'base.json')) or {}
        raw_ranges = [cfg.get('usableUidsAndGids')] + list((cfg.get('usableUidsAndGidsRse') or {}).values())
        for r in raw_ranges:
            if isinstance(r, dict) and isinstance(r.get('min'), int) and isinstance(r.get('max'), int):
                if 0 < r['min'] <= r['max']:
                    ranges.append((r['min'], r['max']))
        own_uids = [int(x) for x in (cfg.get('mainAppUids') or []) if isinstance(x, int) and x > 0]

    def in_app_range(u):
        return any(lo <= u <= hi for lo, hi in ranges)

    def taken_ids(scan_proc=False):
        used = set(own_uids)
        for l in _read_lines('/etc/passwd'):
            parts = l.split(':')
            for idx in (2, 3):
                if len(parts) > idx and parts[idx].isdigit():
                    used.add(int(parts[idx]))
        for l in _read_lines('/etc/group'):
            parts = l.split(':')
            if len(parts) > 2 and parts[2].isdigit():
                used.add(int(parts[2]))
        try:
            for n in os.listdir('/var/opt/public/oap'):
                if n.startswith('oap_') and n[4:].isdigit():
                    used.add(int(n[4:]))
        except OSError:
            pass
        for l in _read_lines('/var/opt/public/oap/oap_12201/security/uids.txt'):
            k = l.split('=')[0].strip()
            if k.isdigit():
                used.add(int(k))
        drop_dir = '/var/opt/mgu-uplink/uids.d'
        try:
            for n in os.listdir(drop_dir):
                if n != SELF_ID and not n.startswith('.'):
                    for l in _read_lines(os.path.join(drop_dir, n)):
                        for tok in re.split(r'[\s,]+', l.split('#')[0]):
                            if tok.isdigit():
                                used.add(int(tok))
        except OSError:
            pass
        upd = _read_json('/var/opt/mgu-updater/state/uids.json') or {}
        for v in upd.values():
            if isinstance(v, int):
                used.add(v)
        if scan_proc:
            try:
                for pid in os.listdir('/proc'):
                    if pid.isdigit():
                        for l in _read_lines(f'/proc/{pid}/status'):
                            if l.startswith(('Uid:', 'Gid:')):
                                for tok in l.split()[1:]:
                                    if tok.isdigit():
                                        used.add(int(tok))
            except OSError:
                pass
        return used

    uid = None
    if isinstance(kept, int) and 1000 < kept <= MAX_UID and kept not in taken_ids(False) and not in_app_range(kept):
        uid = kept
    else:
        all_taken = taken_ids(True)
        low = (max(hi for _, hi in ranges) + 1) if ranges else 25000
        for u in range(low, MAX_UID + 1):
            if u not in all_taken and not in_app_range(u):
                uid = u
                break

    if uid is None:
        return None

    os.makedirs(STATE_DIR, exist_ok=True)
    _write_atomic(uids_file, json.dumps({'fetch': uid}) + '\n', 0o644)
    _write_atomic(os.path.join(STATE_DIR, 'internet-uids'), f'{uid}\n', 0o644)
    if os.path.exists('/var/opt/mgu-uplink/current') or os.path.exists('/var/opt/mgu-uplink/uids.d'):
        try:
            _write_atomic(f'/var/opt/mgu-uplink/uids.d/{SELF_ID}', f'{uid}\n', 0o644)
        except OSError as e:
            log(f'uplink uids.d write warning: {e}')
    return uid


def _skip_dns_name(b, i):
    while True:
        n = b[i]
        if n & 0xC0 == 0xC0:
            return i + 2
        if n == 0:
            return i + 1
        i += n + 1


def _dns_server_addr(srv):
    if srv.startswith('['):
        h, _, p = srv[1:].partition(']')
        return h, int(p[1:]) if p.startswith(':') else 53
    if srv.count(':') == 1:
        h, p = srv.split(':')
        return h, int(p)
    return srv, 53


def resolve_a(host, servers, timeout=3):
    qid = os.urandom(2)
    q = (
        qid
        + b'\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00'
        + b''.join(bytes([len(p)]) + p for p in host.rstrip('.').encode('idna').split(b'.'))
        + b'\x00\x00\x01\x00\x01'
    )
    err = 'no DNS server'
    for srv in servers:
        try:
            addr = _dns_server_addr(srv)
        except ValueError:
            continue
        s = socket.socket(socket.AF_INET6 if ':' in addr[0] else socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.settimeout(timeout)
            s.sendto(q, addr)
            r = s.recv(4096)
            while r[:2] != qid:
                r = s.recv(4096)
            if r[3] & 15:
                err = f'{srv}: rcode {r[3] & 15}'
                continue
            i = _skip_dns_name(r, 12) + 4
            ips = []
            for _ in range(struct.unpack_from('>H', r, 6)[0]):
                i = _skip_dns_name(r, i)
                typ, cls, _ttl, ln = struct.unpack_from('>HHIH', r, i)
                i += 10
                if typ == 1 and cls == 1 and ln == 4:
                    ips.append(socket.inet_ntoa(r[i:i + 4]))
                i += ln
            if ips:
                return ips
            err = f'{srv}: no A record'
        except (OSError, IndexError, struct.error) as e:
            err = f'{srv}: {e}'
        finally:
            s.close()
    raise socket.gaierror(socket.EAI_NONAME, f'{host}: {err}')


def _is_ip(h):
    for fam in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.inet_pton(fam, h)
            return True
        except OSError:
            pass
    return False


def read_store_proxy():
    """Read optional HTTP/SOCKS5 proxy from /var/opt/mgu-updater/updater.local.conf."""
    if not os.path.isfile(STORE_CONF):
        return None
    val = None
    for line in _read_lines(STORE_CONF):
        if re.match(r'^\s*#', line):
            continue
        m = re.match(r'^\s*([a-z_]+)\s*=\s*(.*?)\s*$', line)
        if m and m.group(1) == 'proxy':
            val = m.group(2)
    if not val:
        return None
    u = urllib.parse.urlsplit(val.strip())
    kind = {'http': 'http', 'socks5': 'socks5', 'socks5h': 'socks5'}.get(u.scheme)
    if not kind or not u.hostname:
        return None
    port = u.port or (80 if kind == 'http' else 1080)
    return {
        'kind': kind,
        'host': u.hostname,
        'port': int(port),
        'user': urllib.parse.unquote(u.username or ''),
        'pass': urllib.parse.unquote(u.password or ''),
    }


def install_uplink_network():
    """Install mgu-uplink lease DNS resolver and optional Store proxy inside the fetch subprocess."""
    proxy = read_store_proxy()
    orig_create = socket.create_connection
    orig_getaddrinfo = socket.getaddrinfo

    lease = _read_json(LEASE_FILE) or {}
    servers = [s for s in (lease.get('dns') or []) if isinstance(s, str)]
    cache = {}

    if proxy:
        def create_conn(address, timeout=30, source_address=None, **kw):
            h = address[0].decode() if isinstance(address[0], bytes) else address[0]
            p = int(address[1])
            if h in ('127.0.0.1', 'localhost', '::1') or h == proxy['host']:
                return orig_create(address, timeout, source_address)
            sock = orig_create((proxy['host'], proxy['port']), timeout, source_address)
            try:
                if proxy['kind'] == 'http':
                    target = f'[{h}]:{p}' if ':' in h else f'{h}:{p}'
                    auth = ''
                    if proxy['user'] or proxy['pass']:
                        import base64
                        tok = base64.b64encode(f"{proxy['user']}:{proxy['pass']}".encode()).decode()
                        auth = f'Proxy-Authorization: Basic {tok}\r\n'
                    sock.sendall(f'CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n{auth}\r\n'.encode())
                    head = b''
                    while b'\r\n\r\n' not in head:
                        c = sock.recv(1)
                        if not c or len(head) > 8192:
                            raise OSError('HTTP proxy handshake failed')
                        head += c
                    if not re.match(rb'HTTP/\d\.\d\s+200', head):
                        raise OSError('HTTP proxy CONNECT refused')
                else:
                    auth = bool(proxy['user'] or proxy['pass'])
                    sock.sendall(b'\x05\x01\x02' if auth else b'\x05\x01\x00')
                    r = sock.recv(2)
                    if len(r) < 2 or r[0] != 5:
                        raise OSError('Not a SOCKS5 proxy')
                    if r[1] == 2 and auth:
                        ub, pb = proxy['user'].encode(), proxy['pass'].encode()
                        sock.sendall(bytes([1, len(ub)]) + ub + bytes([len(pb)]) + pb)
                        ar = sock.recv(2)
                        if len(ar) < 2 or ar[1] != 0:
                            raise OSError('SOCKS5 auth failed')
                    elif r[1] != 0:
                        raise OSError('SOCKS5 method refused')
                    hb = h.encode('idna')
                    sock.sendall(b'\x05\x01\x00' + bytes([3, len(hb)]) + hb + struct.pack('>H', p))
                    hr = sock.recv(4)
                    if len(hr) < 4 or hr[1] != 0:
                        raise OSError('SOCKS5 connect refused')
                    if hr[3] == 1:
                        sock.recv(6)
                    elif hr[3] == 4:
                        sock.recv(18)
                    elif hr[3] == 3:
                        ln = sock.recv(1)[0]
                        sock.recv(ln + 2)
                return sock
            except BaseException:
                sock.close()
                raise

        socket.create_connection = create_conn

    if servers:
        def custom_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
            h = host.decode() if isinstance(host, bytes) else host
            if not h or h == 'localhost' or _is_ip(h) or family == socket.AF_INET6:
                return orig_getaddrinfo(host, port, family, type, proto, flags)
            if proxy and h != proxy['host']:
                return [(socket.AF_INET, type or socket.SOCK_STREAM, proto, '', ('0.0.0.0', int(port or 0)))]
            if h not in cache:
                cache[h] = resolve_a(h, servers)
            p = int(port or 0)
            return [(socket.AF_INET, type or socket.SOCK_STREAM, proto, '', (ip, p)) for ip in cache[h]]

        socket.getaddrinfo = custom_getaddrinfo

    return servers, proxy


# =====================================================================
# 2. MP4 DEMUXER (Standard stbl MP4 + Fragmented fMP4 -> Annex-B + MGYI)
# =====================================================================

class AnnexB:
    """Length-prefixed avcC NALs -> H.264 Annex-B with SPS/PPS before IDRs (from RideTube ytfetch.py)."""

    def __init__(self, avcc):
        if len(avcc) < 7:
            raise ValueError('short avcC')
        self.ls = (avcc[4] & 3) + 1
        i, sps, pps = 6, [], []
        for _ in range(avcc[5] & 31):
            n = struct.unpack_from('>H', avcc, i)[0]
            sps.append(avcc[i + 2:i + 2 + n])
            i += 2 + n
        for _ in range(avcc[i]):
            n = struct.unpack_from('>H', avcc, i + 1)[0]
            pps.append(avcc[i + 3:i + 3 + n])
            i += 2 + n
        if not sps or not pps:
            raise ValueError('avcC without SPS/PPS')
        self.sps = b''.join(b'\0\0\0\1' + x for x in sps)
        self.pps = b''.join(b'\0\0\0\1' + x for x in pps)
        self.new_idr, self.sps_seen, self.pps_seen = True, False, False

    def convert(self, data):
        out, i, ls = bytearray(), 0, self.ls
        while i + ls <= len(data):
            n = int.from_bytes(data[i:i + ls], 'big')
            if n <= 0 or i + ls + n > len(data):
                break
            nal = data[i + ls:i + ls + n]
            i += ls + n
            t = nal[0] & 31
            if t == 7:
                self.sps_seen = self.new_idr = True
            elif t == 8:
                self.pps_seen = self.new_idr = True
                if not self.sps_seen:
                    out += self.sps
                    self.sps_seen = True
            if not self.new_idr and t == 5 and len(nal) > 1 and (nal[1] & 0x80):
                self.new_idr = True
            if self.new_idr and t == 5 and not self.sps_seen and not self.pps_seen:
                out += self.sps + self.pps
                self.new_idr = False
            elif self.new_idr and t == 5 and self.sps_seen and not self.pps_seen:
                out += self.pps
            out += (b'\0\0\0\1' if not out or t in (7, 8) else b'\0\0\1') + nal
            if not self.new_idr and t == 1:
                self.new_idr, self.sps_seen, self.pps_seen = True, False, False
        return bytes(out)


def boxes(b, i=0, end=None):
    end = len(b) if end is None else end
    while i + 8 <= end:
        size, typ = struct.unpack_from('>I4s', b, i)
        hdr = 8
        if size == 1:
            if i + 16 > end:
                break
            size, hdr = struct.unpack_from('>Q', b, i + 8)[0], 16
        elif size == 0:
            size = end - i
        if size < hdr or i + size > end:
            raise ValueError(f'bad {typ!r} box')
        yield typ, i + hdr, i + size
        i += size


def kid(b, s, e, *path):
    for name in path:
        s, e = next(((s2, e2) for t, s2, e2 in boxes(b, s, e) if t == name), (None, None))
        if s is None:
            raise ValueError(f'no {name.decode(errors="replace")} box')
    return s, e


def scan_top_boxes(f, file_size):
    """Scan top-level MP4 boxes without reading mdat into memory."""
    out = []
    pos = 0
    while pos + 8 <= file_size:
        f.seek(pos)
        h = f.read(16)
        if len(h) < 8:
            break
        size, typ = struct.unpack_from('>I4s', h, 0)
        hdr = 8
        if size == 1:
            if len(h) < 16:
                break
            size = struct.unpack_from('>Q', h, 8)[0]
            hdr = 16
        elif size == 0:
            size = file_size - pos
        if size < hdr or pos + size > file_size:
            break
        out.append((typ, pos, hdr, size))
        pos += size
    return out


def find_video_trak(moov):
    """Find the video trak inside moov (70mai MP4s have video + audio + GPS traks!)."""
    trex_map = {}
    try:
        ms, me = kid(moov, 8, len(moov), b'mvex')
        for t, s, _ in boxes(moov, ms, me):
            if t == b'trex':
                tid, _, dd, dsz, dfl = struct.unpack_from('>IIIII', moov, s + 4)
                trex_map[tid] = (dd, dsz, dfl)
    except ValueError:
        pass

    for t, ts_start, ts_end in boxes(moov, 8, len(moov)):
        if t != b'trak':
            continue
        try:
            hs, he = kid(moov, ts_start, ts_end, b'mdia', b'hdlr')
            handler = moov[hs + 8:hs + 12]
        except ValueError:
            continue
        if handler != b'vide':
            continue

        track_id = 1
        try:
            tks, _ = kid(moov, ts_start, ts_end, b'tkhd')
            ver = moov[tks]
            track_id = struct.unpack_from('>I', moov, tks + (20 if ver else 12))[0]
        except ValueError:
            pass

        mds, _ = kid(moov, ts_start, ts_end, b'mdia', b'mdhd')
        md_ver = moov[mds]
        timescale = struct.unpack_from('>I', moov, mds + (20 if md_ver else 12))[0] or 90000
        duration = struct.unpack_from('>Q' if md_ver else '>I', moov, mds + (24 if md_ver else 16))[0]

        stbl_s, stbl_e = kid(moov, ts_start, ts_end, b'mdia', b'minf', b'stbl')
        ds, de = kid(moov, stbl_s, stbl_e, b'stsd')
        entry_size, etype = struct.unpack_from('>I4s', moov, ds + 8)
        es = ds + 16
        ee = ds + 8 + entry_size
        w, h = struct.unpack_from('>HH', moov, es + 24)

        avcc = None
        if etype in (b'avc1', b'avc3'):
            cs, ce = kid(moov, es + 78, ee, b'avcC')
            avcc = moov[cs:ce]

        return {
            'track_id': track_id,
            'codec': etype.decode('latin1'),
            'w': w,
            'h': h,
            'ts': timescale,
            'duration_ms': int(duration * 1000 // timescale) if duration else 0,
            'stbl': (stbl_s, stbl_e),
            'avcc': avcc,
            'trex': trex_map.get(track_id, (0, 0, 0)),
        }
    raise ValueError('No video track in MP4')


def parse_stbl_samples(moov, stbl_s, stbl_e):
    """Parse standard MP4 stbl tables (stts, ctts, stsc, stsz, stco/co64, stss) -> [(offset, size, pts_ticks, is_key)]."""
    child = {t: (s, e) for t, s, e in boxes(moov, stbl_s, stbl_e)}

    # 1. Sample sizes (stsz)
    if b'stsz' not in child:
        return []
    zs, _ = child[b'stsz']
    fixed_sz, sample_count = struct.unpack_from('>II', moov, zs + 4)
    if sample_count == 0:
        return []
    if fixed_sz:
        sizes = [fixed_sz] * sample_count
    else:
        sizes = list(struct.unpack_from(f'>{sample_count}I', moov, zs + 12))

    # 2. Chunk offsets (stco or co64)
    if b'stco' in child:
        cs, _ = child[b'stco']
        chunk_count = struct.unpack_from('>I', moov, cs + 4)[0]
        chunks = list(struct.unpack_from(f'>{chunk_count}I', moov, cs + 8))
    elif b'co64' in child:
        cs, _ = child[b'co64']
        chunk_count = struct.unpack_from('>I', moov, cs + 4)[0]
        chunks = list(struct.unpack_from(f'>{chunk_count}Q', moov, cs + 8))
    else:
        return []

    # 3. Sample-to-chunk (stsc)
    scs, _ = child[b'stsc']
    stsc_count = struct.unpack_from('>I', moov, scs + 4)[0]
    stsc = [struct.unpack_from('>III', moov, scs + 8 + i * 12) for i in range(stsc_count)]

    offsets = []
    sample_idx = 0
    for idx, (first_chunk, spc, _) in enumerate(stsc):
        next_first = stsc[idx + 1][0] if idx + 1 < len(stsc) else (chunk_count + 1)
        for ch in range(first_chunk - 1, min(next_first - 1, chunk_count)):
            off = chunks[ch]
            for _ in range(spc):
                if sample_idx >= sample_count:
                    break
                offsets.append(off)
                off += sizes[sample_idx]
                sample_idx += 1

    sample_count = min(sample_count, len(offsets))

    # 4. Decoding timestamps (stts)
    dts_list = []
    dts = 0
    if b'stts' in child:
        ts_s, _ = child[b'stts']
        entry_cnt = struct.unpack_from('>I', moov, ts_s + 4)[0]
        for i in range(entry_cnt):
            cnt, delta = struct.unpack_from('>II', moov, ts_s + 8 + i * 8)
            for _ in range(cnt):
                if len(dts_list) >= sample_count:
                    break
                dts_list.append(dts)
                dts += delta
    while len(dts_list) < sample_count:
        dts_list.append(dts)
        dts += 3000

    # 5. Composition time offsets (ctts)
    cto_list = [0] * sample_count
    if b'ctts' in child:
        ct_s, _ = child[b'ctts']
        ver = moov[ct_s]
        entry_cnt = struct.unpack_from('>I', moov, ct_s + 4)[0]
        fmt = '>Ii' if ver else '>II'
        idx = 0
        for i in range(entry_cnt):
            cnt, cto = struct.unpack_from(fmt, moov, ct_s + 8 + i * 8)
            # Treat large unsigned v0 offsets (>= 0x80000000) as signed negative offsets
            if not ver and cto >= 0x80000000:
                cto -= 0x100000000
            for _ in range(cnt):
                if idx >= sample_count:
                    break
                cto_list[idx] = cto
                idx += 1

    # 6. Sync samples / keyframes (stss)
    if b'stss' in child:
        ss_s, _ = child[b'stss']
        sync_cnt = struct.unpack_from('>I', moov, ss_s + 4)[0]
        sync_set = set(struct.unpack_from(f'>{sync_cnt}I', moov, ss_s + 8))
        keys = [1 if (i + 1) in sync_set else 0 for i in range(sample_count)]
    else:
        keys = [1] * sample_count

    return [(offsets[i], sizes[i], dts_list[i] + cto_list[i], keys[i]) for i in range(sample_count)]


def parse_moof_track(b, track_id, next_dts, trex):
    """Parse fragmented MP4 moof box for the video track_id."""
    out = []
    for t, s, e in boxes(b, 8):
        if t != b'traf':
            continue
        hs, _ = kid(b, s, e, b'tfhd')
        fl = struct.unpack_from('>I', b, hs)[0] & 0xFFFFFF
        tid = struct.unpack_from('>I', b, hs + 4)[0]
        if tid != track_id:
            continue
        p, base = hs + 8, None
        if fl & 1:
            base, p = struct.unpack_from('>Q', b, p)[0], p + 8
        if fl & 2:
            p += 4
        dd, dsz, dfl = trex
        if fl & 8:
            dd, p = struct.unpack_from('>I', b, p)[0], p + 4
        if fl & 0x10:
            dsz, p = struct.unpack_from('>I', b, p)[0], p + 4
        if fl & 0x20:
            dfl = struct.unpack_from('>I', b, p)[0]
        try:
            ts_, _ = kid(b, s, e, b'tfdt')
            next_dts = struct.unpack_from('>Q' if b[ts_] else '>I', b, ts_ + 4)[0]
        except ValueError:
            pass
        pos = 0
        for t2, rs, _ in boxes(b, s, e):
            if t2 != b'trun':
                continue
            v, rfl = b[rs], struct.unpack_from('>I', b, rs)[0] & 0xFFFFFF
            n = struct.unpack_from('>I', b, rs + 4)[0]
            p = rs + 8
            if rfl & 1:
                pos, p = struct.unpack_from('>i', b, p)[0], p + 4
            first = None
            if rfl & 4:
                first, p = struct.unpack_from('>I', b, p)[0], p + 4
            for k in range(n):
                d, sz, sf, cto = dd, dsz, (first if k == 0 and first is not None else dfl), 0
                if rfl & 0x100:
                    d, p = struct.unpack_from('>I', b, p)[0], p + 4
                if rfl & 0x200:
                    sz, p = struct.unpack_from('>I', b, p)[0], p + 4
                if rfl & 0x400:
                    sf, p = struct.unpack_from('>I', b, p)[0], p + 4
                if rfl & 0x800:
                    cto, p = struct.unpack_from('>i' if v else '>I', b, p)[0], p + 4
                abs_base = base if base is not None else None
                key = 1 if not (sf & 0x01010000) else 0
                out.append((abs_base, pos, sz, next_dts + cto, key))
                pos += sz
                next_dts += d
    return out, next_dts


def inspect_mp4_codec(source):
    """Return video track metadata {'codec', 'w', 'h', 'duration_ms', ...} from local path or HTTP URL."""
    if source.startswith(('http://', 'https://')):
        # Fetch head + tail via HTTP Range if needed to locate moov
        u = urllib.parse.urlsplit(source)
        conn_cls = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
        conn = conn_cls(u.hostname, u.port, timeout=6)
        path_q = (u.path or '/') + ('?' + u.query if u.query else '')
        try:
            conn.request('GET', path_q, headers={'Range': 'bytes=0-262143'})
            resp = conn.getresponse()
            head = resp.read(262144)
            cr = resp.getheader('Content-Range') or ''
            total = int(cr.split('/')[-1]) if '/' in cr and cr.split('/')[-1].isdigit() else None
            pos = 0
            while pos + 8 <= len(head):
                sz, typ = struct.unpack_from('>I4s', head, pos)
                if sz == 1 and pos + 16 <= len(head):
                    sz = struct.unpack_from('>Q', head, pos + 8)[0]
                if sz < 8:
                    break
                if typ == b'moov':
                    if pos + sz <= len(head):
                        return find_video_trak(head[pos:pos + sz])
                    conn.close()
                    conn = conn_cls(u.hostname, u.port, timeout=8)
                    conn.request('GET', path_q, headers={'Range': f'bytes={pos}-{pos + sz - 1}'})
                    r2 = conn.getresponse()
                    return find_video_trak(r2.read())
                pos += sz
            if total and total > 262144:
                tail_start = max(0, total - 1048576)
                conn.close()
                conn = conn_cls(u.hostname, u.port, timeout=8)
                conn.request('GET', path_q, headers={'Range': f'bytes={tail_start}-{total - 1}'})
                r3 = conn.getresponse()
                tail = r3.read()
                idx = tail.find(b'moov')
                if idx >= 4:
                    msz = struct.unpack_from('>I', tail, idx - 4)[0]
                    if idx - 4 + msz <= len(tail):
                        return find_video_trak(tail[idx - 4:idx - 4 + msz])
        finally:
            conn.close()
        raise ValueError('Could not read moov box over HTTP')

    size = os.path.getsize(source)
    with open(source, 'rb') as f:
        for typ, pos, _, sz in scan_top_boxes(f, size):
            if typ == b'moov':
                f.seek(pos)
                return find_video_trak(f.read(sz))
    raise ValueError('MP4 has no moov box')


def _pwrite(fd, data, offset):
    if hasattr(os, 'pwrite'):
        return os.pwrite(fd, data, offset)
    cur = os.lseek(fd, 0, os.SEEK_CUR)
    os.lseek(fd, offset, os.SEEK_SET)
    n = os.write(fd, data)
    os.lseek(fd, cur, os.SEEK_SET)
    return n


def demux_h264_mp4_to_dir(source, out_dir, stop_event, on_progress=None):
    """
    Demux a local or HTTP H.264 MP4 (standard stbl OR fragmented moof) into:
      <out_dir>/video.h264
      <out_dir>/index.bin (MGYI, growing dynamically so ytdec starts playing immediately!)
    """
    os.makedirs(out_dir, exist_ok=True)
    local_tmp = None
    src_path = source

    try:
        if source.startswith(('http://', 'https://')):
            # Stream HTTP MP4 from dashcam into tmpfs first (or while demuxing)
            local_tmp = os.path.join(out_dir, 'source.mp4.tmp')
            with urllib.request.urlopen(source, timeout=10) as resp, open(local_tmp, 'wb') as out_f:
                while not stop_event.is_set():
                    chunk = resp.read(262144)
                    if not chunk:
                        break
                    out_f.write(chunk)
            if stop_event.is_set():
                return 0, 0
            src_path = local_tmp

        fsize = os.path.getsize(src_path)
        with open(src_path, 'rb') as f:
            top = scan_top_boxes(f, fsize)
            moov_entry = next((x for x in top if x[0] == b'moov'), None)
            if not moov_entry:
                raise ValueError('MP4 missing moov box')
            f.seek(moov_entry[1])
            moov = f.read(moov_entry[3])
            tk = find_video_trak(moov)
            if tk['codec'] not in ('avc1', 'avc3') or not tk['avcc']:
                raise ValueError(f"Track codec is {tk['codec']}, not H.264")

            conv = AnnexB(tk['avcc'])
            samples = parse_stbl_samples(moov, *tk['stbl'])

            vpath = os.path.join(out_dir, 'video.h264')
            ipath = os.path.join(out_dir, 'index.bin')
            vfd = os.open(vpath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0), 0o644)
            ifd = os.open(ipath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0), 0o644)

            pos = 0
            count = 0
            max_ms = 0

            try:
                if samples:
                    # Standard non-fragmented MP4 (70mai A810 H.264 recordings!)
                    base_ticks = min(s[2] for s in samples)
                    dur_ticks = (samples[1][2] - samples[0][2]) if len(samples) > 1 and samples[1][2] > samples[0][2] else max(1, tk['ts'] // 30)
                    fps = Fraction(tk['ts'], max(1, dur_ticks)).limit_denominator(1001)
                    os.write(ifd, HDR.pack(b'MGYI', 1, tk['w'], tk['h'], fps.numerator, fps.denominator, 0, bytes(4)))

                    vbuf, ibuf = [], []
                    for idx, (off, sz, pts_ticks, key) in enumerate(samples):
                        if stop_event.is_set():
                            break
                        if count == 0 and not key:
                            continue
                        f.seek(off)
                        raw = f.read(sz)
                        if len(raw) != sz:
                            break
                        au = conv.convert(raw)
                        if not au:
                            continue
                        ms = max(0, round((pts_ticks - base_ticks) * 1000 / tk['ts']))
                        max_ms = max(max_ms, ms)
                        vbuf.append(au)
                        ibuf.append(REC.pack(ms, pos, len(au), key))
                        pos += len(au)
                        count += 1

                        # Flush every 30 frames (~1 sec) so ytdec begins hardware playback immediately!
                        if len(vbuf) >= 30:
                            os.write(vfd, b''.join(vbuf))
                            os.write(ifd, b''.join(ibuf))
                            _pwrite(ifd, struct.pack('<I', count), 16)
                            vbuf.clear()
                            ibuf.clear()
                            if on_progress:
                                on_progress(count, max_ms)

                    if vbuf:
                        os.write(vfd, b''.join(vbuf))
                        os.write(ifd, b''.join(ibuf))
                        _pwrite(ifd, struct.pack('<I', count), 16)
                        if on_progress:
                            on_progress(count, max_ms)
                else:
                    # Fragmented fMP4 (moof + mdat)
                    dts = 0
                    base_ticks = None
                    hdr_written = False
                    for typ, box_pos, _, box_sz in top:
                        if stop_event.is_set():
                            break
                        if typ != b'moof':
                            continue
                        f.seek(box_pos)
                        mb = f.read(box_sz)
                        msamples, dts = parse_moof_track(mb, tk['track_id'], dts, tk['trex'])
                        if not msamples:
                            continue
                        if base_ticks is None:
                            base_ticks = min(s[3] for s in msamples)
                        if not hdr_written:
                            hdr_written = True
                            dur_ticks = (msamples[1][3] - msamples[0][3]) if len(msamples) > 1 and msamples[1][3] > msamples[0][3] else max(1, tk['ts'] // 30)
                            fps = Fraction(tk['ts'], max(1, dur_ticks)).limit_denominator(1001)
                            os.write(ifd, HDR.pack(b'MGYI', 1, tk['w'], tk['h'], fps.numerator, fps.denominator, 0, bytes(4)))
                        vbuf, ibuf = [], []
                        for abs_base, rel_off, sz, pts_ticks, key in msamples:
                            off = (abs_base if abs_base is not None else box_pos) + rel_off
                            if count == 0 and not key:
                                continue
                            f.seek(off)
                            raw = f.read(sz)
                            if len(raw) != sz:
                                break
                            au = conv.convert(raw)
                            if not au:
                                continue
                            ms = max(0, round((pts_ticks - base_ticks) * 1000 / tk['ts']))
                            max_ms = max(max_ms, ms)
                            vbuf.append(au)
                            ibuf.append(REC.pack(ms, pos, len(au), key))
                            pos += len(au)
                            count += 1
                        if vbuf:
                            os.write(vfd, b''.join(vbuf))
                            os.write(ifd, b''.join(ibuf))
                            _pwrite(ifd, struct.pack('<I', count), 16)
                            if on_progress:
                                on_progress(count, max_ms)
            finally:
                os.close(vfd)
                os.close(ifd)

        return count, max_ms
    finally:
        if local_tmp and os.path.exists(local_tmp):
            try:
                os.remove(local_tmp)
            except OSError:
                pass


# =====================================================================
# 3. MGVF WRITER FOR HEVC (H.265) & LIVE RTSP ZERO-COPY GPU PLAYBACK
# =====================================================================

class MgvfWriter:
    """
    Writes raw I420 (yuv420p) video frames into /dev/shm/mgu-video-dashcam
    using mgu-render's exact 64-byte MGVF 3-slot lock-free ring buffer.
    """

    def __init__(self, path, w, h, nslot=3):
        self.path = path
        self.w = w - (w % 2)
        self.h = h - (h % 2)
        self.nslot = nslot
        self.frame_size = self.w * self.h * 3 // 2
        self.total_size = 64 + self.nslot * self.frame_size
        self.mm = None
        self.seq = 0
        self.slot = 0

        flags = os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
        fd = os.open(path, flags, 0o644)
        try:
            if pwd is not None:
                try:
                    pw = pwd.getpwnam('nobody')
                    os.fchown(fd, pw.pw_uid, pw.pw_gid)
                except (KeyError, OSError, AttributeError):
                    pass
            try:
                os.fchmod(fd, 0o644)
            except (OSError, AttributeError):
                pass
            os.ftruncate(fd, 0)
            os.ftruncate(fd, self.total_size)
            self.mm = mmap.mmap(fd, self.total_size, access=mmap.ACCESS_WRITE)
        finally:
            os.close(fd)

        # Initialize Y=16, UV=128 black frames
        y_len = self.w * self.h
        uv_len = y_len // 2
        black = (b'\x10' * y_len) + (b'\x80' * uv_len)
        for i in range(self.nslot):
            off = 64 + i * self.frame_size
            self.mm[off:off + self.frame_size] = black

        # Write header with magic last
        self.mm[0:64] = MGVF_HEAD.pack(0, 1, self.w, self.h, 0, 0, self.nslot, 1, 0)
        struct.pack_into('<I', self.mm, 0, MGVF_MAGIC)

    def write_frame(self, i420_bytes):
        if not self.mm or len(i420_bytes) != self.frame_size:
            return
        next_slot = (self.slot + 1) % self.nslot
        off = 64 + next_slot * self.frame_size
        self.mm[off:off + self.frame_size] = i420_bytes
        self.slot = next_slot
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        struct.pack_into('<II', self.mm, 16, self.seq, self.slot)

    def close(self):
        if self.mm is not None:
            try:
                self.mm.close()
            except OSError:
                pass
            self.mm = None


# =====================================================================
# 4. CHILD SUBPROCESS ENTRYPOINT FOR HEVC/RTSP FFMPEG DOWNLOAD
# =====================================================================

def run_download_ffmpeg_child(dst_tmp):
    """Executed as the non-root fetch UID so mgu-uplink allows outbound HTTPS."""
    servers, proxy = install_uplink_network()
    if not servers and not proxy:
        sys.stdout.write(json.dumps({'ev': 'error', 'msg': 'Wi-Fi MGU Store (mgu-uplink) offline: attiva Internet nello Store'}) + '\n')
        sys.stdout.flush()
        return 1

    def attempt(skip_cert_time):
        ctx = ssl.create_default_context(cafile=CA_FILE if os.path.isfile(CA_FILE) else None)
        if skip_cert_time:
            ctx.verify_flags |= NO_CHECK_TIME
        req = urllib.request.Request(FFMPEG_URL, headers={'User-Agent': 'mgu-videodec/1.0'})
        with urllib.request.urlopen(req, timeout=25, context=ctx) as resp:
            total = int(resp.headers.get('Content-Length') or 0)
            decomp = gzip.GzipFile(fileobj=resp)
            h = hashlib.sha256()
            written = 0
            last_pct = -1
            with open(dst_tmp, 'wb') as out:
                while True:
                    chunk = decomp.read(262144)
                    if not chunk:
                        break
                    out.write(chunk)
                    h.update(chunk)
                    written += len(chunk)
                    # Compressed size ~28 MB, uncompressed ~78 MB
                    pct = min(99, int(written * 100 // 78500000))
                    if pct >= last_pct + 3:
                        last_pct = pct
                        sys.stdout.write(json.dumps({'ev': 'progress', 'pct': pct, 'bytes': written, 'total': total}) + '\n')
                        sys.stdout.flush()
            digest = h.hexdigest()
            if digest != FFMPEG_SHA256:
                raise ValueError(f'SHA-256 mismatch: {digest}')
            sys.stdout.write(json.dumps({'ev': 'done', 'bytes': written, 'sha256': digest}) + '\n')
            sys.stdout.flush()

    try:
        try:
            attempt(skip_cert_time=False)
        except ssl.SSLError as e:
            msg = str(e)
            if 'certificate is not yet valid' in msg or 'certificate has expired' in msg:
                attempt(skip_cert_time=True)
            else:
                raise
        return 0
    except Exception as e:
        try:
            if os.path.exists(dst_tmp):
                os.remove(dst_tmp)
        except OSError:
            pass
        sys.stdout.write(json.dumps({'ev': 'error', 'msg': str(e)[:300]}) + '\n')
        sys.stdout.flush()
        return 1


def _make_ssl_ctx(skip_time=False):
    ctx = ssl.create_default_context(cafile=CA_FILE if os.path.isfile(CA_FILE) else None)
    if skip_time:
        ctx.verify_flags |= NO_CHECK_TIME
    return ctx


def run_stream_pipe_child(url):
    """Executed as fetch_uid: streams raw HTTP/HTTPS MJPEG bytes to stdout for ffmpeg -f mpjpeg -i pipe:0."""
    install_uplink_network()

    def open_stream(skip_time):
        req = urllib.request.Request(url, headers={'User-Agent': 'mgu-videodec/1.1'})
        return urllib.request.urlopen(req, timeout=12, context=_make_ssl_ctx(skip_time))

    try:
        try:
            resp = open_stream(False)
        except ssl.SSLError as e:
            msg = str(e)
            if 'certificate is not yet valid' in msg or 'certificate has expired' in msg:
                resp = open_stream(True)
            else:
                raise
        with resp:
            out = sys.stdout.buffer
            while True:
                chunk = resp.read(32768)
                if not chunk:
                    break
                out.write(chunk)
                out.flush()
        return 0
    except (OSError, BrokenPipeError, Exception):
        return 1


def run_http_relay_child():
    """Persistent fetch_uid worker: relays JSON {id, method, url, body} HTTP/HTTPS requests over mgu-uplink."""
    install_uplink_network()
    conns = {}
    ctx_cache = [None]

    def get_ctx(skip_time=False):
        if ctx_cache[0] is None or skip_time:
            ctx_cache[0] = _make_ssl_ctx(skip_time)
        return ctx_cache[0]

    def do_req(req_obj):
        u = urllib.parse.urlsplit(req_obj['url'])
        key = (u.scheme, u.netloc)
        method = req_obj.get('method', 'GET').upper()
        path_q = (u.path or '/') + ('?' + u.query if u.query else '')
        body = req_obj.get('body')
        body_bytes = body.encode('utf-8') if isinstance(body, str) else None
        headers = {'User-Agent': 'mgu-videodec/1.1', 'Connection': 'keep-alive'}
        if body_bytes is not None:
            headers['Content-Type'] = 'application/json'
            headers['Content-Length'] = str(len(body_bytes))

        for fresh in (False, True):
            conn = None if fresh else conns.get(key)
            if conn is None:
                if u.scheme == 'https':
                    conn = http.client.HTTPSConnection(u.hostname, u.port, timeout=6, context=get_ctx())
                else:
                    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=6)
                conns[key] = conn
            try:
                conn.request(method, path_q, body=body_bytes, headers=headers)
                resp = conn.getresponse()
                data = resp.read(65536).decode('utf-8', errors='replace')
                return {'status': resp.status, 'body': data}
            except ssl.SSLError as se:
                msg = str(se)
                if 'certificate is not yet valid' in msg or 'certificate has expired' in msg:
                    get_ctx(True)
                try:
                    conn.close()
                except OSError:
                    pass
                conns.pop(key, None)
                if fresh:
                    raise
            except (OSError, http.client.HTTPException):
                try:
                    conn.close()
                except OSError:
                    pass
                conns.pop(key, None)
                if fresh:
                    raise

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req_obj = json.loads(line)
        except ValueError:
            continue
        rid = req_obj.get('id')
        try:
            res = do_req(req_obj)
            out = {'ev': 'http_res', 'id': rid, 'status': res['status'], 'body': res['body'], 'error': None}
        except Exception as e:
            out = {'ev': 'http_res', 'id': rid, 'status': 0, 'body': '', 'error': str(e)[:220]}
        sys.stdout.write(json.dumps(out) + '\n')
        sys.stdout.flush()
    return 0


# =====================================================================
# 5. MAIN DAEMON & UNIX CONTROL SOCKET (/run/mgu-videodec/ctl.sock)
# =====================================================================

class VideoDecDaemon:
    def __init__(self):
        self.lock = threading.Lock()
        self.clients = set()
        self.session_id = 0
        self.stop_ev = threading.Event()
        self.proc = None
        self.stdin_lock = threading.Lock()

        self.playing = False
        self.paused = False
        self.source = ''
        self.is_live = False
        self.backend = 'idle'
        self.codec = ''
        self.shm_path = SHM_YTDEC
        self.pos_ms = 0
        self.duration_ms = 0
        self.fps = 0
        self.width = 0
        self.height = 0
        self.error = None

        self.dl_installing = False
        self.dl_pct = 0
        self.dl_error = None
        self.fetch_uid = None
        self.pipe_proc = None
        self.relay_proc = None
        self.relay_lock = threading.Lock()
        self.relay_pending = {}

    def find_ffmpeg(self):
        candidates = [
            FFMPEG_CACHE,
            '/usr/bin/ffmpeg',
            '/usr/local/bin/ffmpeg',
        ]
        for p in candidates:
            if os.path.isfile(p) and os.access(p, os.X_OK):
                return p
        return shutil.which('ffmpeg')

    def snapshot(self):
        ff = self.find_ffmpeg()
        ytdec_ok = os.path.isfile(YTDEC_BIN) and os.access(YTDEC_BIN, os.X_OK)
        with self.lock:
            return {
                'ev': 'state',
                'version': VERSION,
                'ytdecReady': ytdec_ok,
                'hevcReady': bool(ff),
                'installing': self.dl_installing,
                'installPct': self.dl_pct,
                'installError': self.dl_error,
                'playing': self.playing,
                'paused': self.paused,
                'source': self.source,
                'isLive': self.is_live,
                'backend': self.backend,
                'codec': self.codec,
                'shmPath': self.shm_path,
                'posMs': self.pos_ms,
                'durationMs': self.duration_ms,
                'fps': self.fps,
                'width': self.width,
                'height': self.height,
                'error': self.error,
            }

    def broadcast(self):
        line = (json.dumps(self.snapshot()) + '\n').encode('utf-8')
        dead = []
        for c in list(self.clients):
            try:
                c.sendall(line)
            except OSError:
                dead.append(c)
        for c in dead:
            self.clients.discard(c)

    def stop_playback(self):
        with self.lock:
            self.session_id += 1
            self.stop_ev.set()
            proc = self.proc
            pipe_proc = self.pipe_proc
            self.proc = None
            self.pipe_proc = None
            self.playing = False
            self.paused = False
            self.backend = 'idle'
            self.fps = 0

        for p in (pipe_proc, proc):
            if p is not None:
                try:
                    if p is proc and p.stdin:
                        p.stdin.write(b'quit\n')
                        p.stdin.flush()
                except OSError:
                    pass
                try:
                    p.terminate()
                    p.wait(timeout=1.2)
                except Exception:
                    try:
                        p.kill()
                    except OSError:
                        pass
        self.broadcast()

    def start_playback(self, source, is_live=False):
        self.stop_playback()
        with self.lock:
            self.session_id += 1
            sid = self.session_id
            self.stop_ev = threading.Event()
            stop_ev = self.stop_ev
            self.source = source
            self.is_live = bool(is_live) or source.startswith('rtsp://')
            self.playing = True
            self.paused = False
            self.pos_ms = 0
            self.duration_ms = 0
            self.fps = 0
            self.error = None
            self.backend = 'probing'
        self.broadcast()

        threading.Thread(target=self._playback_worker, args=(sid, source, self.is_live, stop_ev), daemon=True).start()

    def _playback_worker(self, sid, source, is_live, stop_ev):
        try:
            if is_live or source.startswith('rtsp://'):
                self._run_ffmpeg_mgvf(sid, source, True, stop_ev)
                return

            info = inspect_mp4_codec(source)
            codec = info['codec']
            with self.lock:
                if self.session_id != sid:
                    return
                self.codec = codec
                self.width = info['w']
                self.height = info['h']
                self.duration_ms = info['duration_ms']
            self.broadcast()

            if codec in ('avc1', 'avc3') and os.path.isfile(YTDEC_BIN):
                self._run_ytdec_gpu(sid, source, info, stop_ev)
            else:
                self._run_ffmpeg_mgvf(sid, source, False, stop_ev, info=info)
        except Exception as e:
            log(f'playback error ({source}): {e}')
            with self.lock:
                if self.session_id == sid:
                    self.playing = False
                    self.backend = 'error'
                    self.error = str(e)
            self.broadcast()

    def _run_ytdec_gpu(self, sid, source, info, stop_ev):
        """Hardware GPU H.264 playback through RideTube's ytdec -> /dev/shm/mgu-video-ridetube."""
        work_dir = os.path.join(MEDIA_DIR, 'play')
        shutil.rmtree(work_dir, ignore_errors=True)
        os.makedirs(work_dir, exist_ok=True)
        os.makedirs(LOG_DIR, exist_ok=True)

        with self.lock:
            if self.session_id != sid:
                return
            self.backend = 'ytdec-gpu'
            self.shm_path = SHM_YTDEC
        self.broadcast()

        first_ready = threading.Event()
        demux_err = [None]

        def on_prog(count, max_ms):
            with self.lock:
                if self.session_id == sid and max_ms > self.duration_ms:
                    self.duration_ms = max_ms
            if count >= 1:
                first_ready.set()

        def demux_bg():
            try:
                cnt, max_ms = demux_h264_mp4_to_dir(source, work_dir, stop_ev, on_prog)
                if cnt > 0:
                    with self.lock:
                        if self.session_id == sid and max_ms > 0:
                            self.duration_ms = max_ms
                    first_ready.set()
                else:
                    demux_err[0] = 'Nessun fotogramma H.264 valido nel file MP4'
                    first_ready.set()
            except Exception as ex:
                demux_err[0] = str(ex)
                first_ready.set()

        threading.Thread(target=demux_bg, daemon=True).start()
        first_ready.wait(timeout=12.0)
        if stop_event_triggered(stop_ev, self, sid):
            return
        if demux_err[0]:
            raise RuntimeError(demux_err[0])

        cmd = [
            YTDEC_BIN,
            '--dir', work_dir,
            '--rect', '1280x720',
            '--no-upscale',
            '--log', os.path.join(LOG_DIR, 'ytdec.log'),
        ]
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
        with self.lock:
            if self.session_id != sid:
                proc.kill()
                return
            self.proc = proc

        # Make sure /dev/shm/mgu-video-ridetube is readable by mgu-render (ytdec creates it owned by nobody)
        def reader():
            try:
                for raw_line in iter(proc.stdout.readline, b''):
                    if stop_ev.is_set():
                        break
                    try:
                        ev = json.loads(raw_line.decode('utf-8', errors='replace'))
                    except ValueError:
                        continue
                    kind = ev.get('ev')
                    if kind == 'ready':
                        with self.lock:
                            if self.session_id == sid:
                                self.fps = int(round(ev.get('fps') or 30))
                        self.broadcast()
                    elif kind == 'stats':
                        with self.lock:
                            if self.session_id == sid:
                                self.fps = int(round((ev.get('shown') or 0) / 2.0)) or self.fps
                        self.broadcast()
                    elif kind == 'eof':
                        with self.lock:
                            if self.session_id == sid:
                                self.paused = True
                                self.pos_ms = self.duration_ms
                        self.broadcast()
                    elif kind == 'error':
                        with self.lock:
                            if self.session_id == sid:
                                self.error = ev.get('msg') or 'ytdec error'
                                self.playing = False
                        self.broadcast()
            except OSError:
                pass

        threading.Thread(target=reader, daemon=True).start()

        # Clock feeder loop (100 ms ticks)
        last_tick = mono_ms()
        while not stop_ev.is_set() and proc.poll() is None:
            now = mono_ms()
            dt = now - last_tick
            last_tick = now
            send_line = None
            with self.lock:
                if self.session_id != sid:
                    break
                if not self.paused:
                    self.pos_ms = min(self.duration_ms or 36000000, self.pos_ms + dt)
                    send_line = f'clock {self.pos_ms} {now}\n'.encode('ascii')
            if send_line:
                with self.stdin_lock:
                    try:
                        proc.stdin.write(send_line)
                        proc.stdin.flush()
                    except OSError:
                        break
                self.broadcast()
            time.sleep(0.12)

    def _run_ffmpeg_mgvf(self, sid, source, is_live, stop_ev, info=None, start_ms=0):
        """HEVC (H.265 4K) & Live RTSP decoder writing I420 frames into /dev/shm/mgu-video-dashcam."""
        ff = self.find_ffmpeg()
        if not ff:
            codec_lbl = (info and info.get('codec')) or ('RTSP Live' if is_live else 'HEVC/H.265')
            if not self.dl_installing:
                self.install_hevc_addon()
            raise RuntimeError(
                f'Il video usa {codec_lbl} (4K HEVC/RTSP): installazione componente HEVC in corso tramite Wi-Fi MGU Store...'
            )

        is_http_mjpeg = is_live and source.startswith(('http://', 'https://'))
        out_w, out_h = 960, 540
        if is_http_mjpeg:
            # Parse ?w= & ?h= from MJPEG stream URL (e.g. Cloud Browser 1600:520 ultrawide!) so it never stretches to 16:9!
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(source).query)
            qw = int((qs.get('w') or [1200])[0] or 1200)
            qh = int((qs.get('h') or [390])[0] or 390)
            scale = min(1.0, 1280.0 / max(16, qw), 720.0 / max(16, qh))
            out_w = max(16, int(round(qw * scale)) & ~1)
            out_h = max(16, int(round(qh * scale)) & ~1)
        elif info and info.get('w') and info.get('h'):
            iw, ih = info['w'], info['h']
            scale = min(1.0, 960.0 / iw, 540.0 / ih)
            out_w = max(16, int(iw * scale) & ~1)
            out_h = max(16, int(ih * scale) & ~1)

        mgvf = MgvfWriter(SHM_FFMPEG, out_w, out_h, nslot=3)
        with self.lock:
            if self.session_id != sid:
                mgvf.close()
                return
            self.backend = 'ffmpeg-mgvf'
            self.shm_path = SHM_FFMPEG
            self.pos_ms = start_ms
            if not self.codec:
                self.codec = 'RTSP' if is_live else 'HEVC'
        self.broadcast()

        args = [ff, '-nostdin', '-loglevel', 'error']
        pipe_proc = None
        if is_http_mjpeg:
            uid = self.fetch_uid or pick_fetch_uid()
            def drop_privs():
                if uid and hasattr(os, 'geteuid') and os.geteuid() == 0:
                    os.setgroups([])
                    os.setgid(uid)
                    os.setuid(uid)
            pipe_proc = subprocess.Popen(
                [sys.executable, '-u', os.path.abspath(__file__), '--stream-pipe', source],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                preexec_fn=drop_privs if hasattr(os, 'geteuid') else None,
            )
            args += ['-f', 'mpjpeg', '-fflags', 'nobuffer', '-flags', 'low_delay', '-i', 'pipe:0']
        elif is_live:
            args += ['-rtsp_transport', 'tcp', '-fflags', 'nobuffer', '-flags', 'low_delay', '-i', source]
        else:
            if start_ms > 0:
                args += ['-ss', f'{start_ms / 1000.0:.2f}']
            args += ['-re', '-i', source]

        target_fps = 24 if is_live else 24
        scale_alg = 'bilinear' if is_http_mjpeg else 'fast_bilinear'
        args += [
            '-an',
            '-vf', f'fps={target_fps},scale={out_w}:{out_h}:flags={scale_alg}',
            '-pix_fmt', 'yuv420p',
            '-f', 'rawvideo',
            'pipe:1',
        ]

        proc = subprocess.Popen(
            args,
            stdin=pipe_proc.stdout if pipe_proc else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=mgvf.frame_size * 2,
        )
        if pipe_proc and pipe_proc.stdout:
            pipe_proc.stdout.close()
        with self.lock:
            if self.session_id != sid:
                proc.kill()
                if pipe_proc:
                    pipe_proc.kill()
                mgvf.close()
                return
            self.proc = proc
            self.pipe_proc = pipe_proc

        frame_len = mgvf.frame_size
        frames_t = time.monotonic()
        frames_n = 0
        last_bcast = 0.0

        try:
            while not stop_ev.is_set():
                with self.lock:
                    paused = self.paused
                if paused and not is_live:
                    time.sleep(0.1)
                    continue

                buf = bytearray()
                while len(buf) < frame_len and not stop_ev.is_set():
                    chunk = proc.stdout.read(frame_len - len(buf))
                    if not chunk:
                        break
                    buf.extend(chunk)
                if len(buf) < frame_len:
                    break

                mgvf.write_frame(buf)
                frames_n += 1
                now = time.monotonic()
                with self.lock:
                    if self.session_id != sid:
                        break
                    if not is_live:
                        self.pos_ms += int(1000 / target_fps)
                    if now - frames_t >= 1.0:
                        self.fps = int(round(frames_n / (now - frames_t)))
                        frames_n = 0
                        frames_t = now
                if now - last_bcast >= 0.25:
                    last_bcast = now
                    self.broadcast()

            rc = proc.wait(timeout=2)
            if not stop_ev.is_set():
                if rc != 0:
                    err_txt = (proc.stderr.read() or b'').decode('utf-8', errors='replace').strip()
                    raise RuntimeError(err_txt.splitlines()[-1] if err_txt else f'ffmpeg exit {rc}')
                with self.lock:
                    if self.session_id == sid and not is_live:
                        self.paused = True
                        if self.duration_ms:
                            self.pos_ms = self.duration_ms
                self.broadcast()
        finally:
            mgvf.close()

    def pause_or_resume(self, pause_flag):
        with self.lock:
            if not self.playing:
                return
            self.paused = bool(pause_flag)
            backend = self.backend
            proc = self.proc
            pos = self.pos_ms
        if backend == 'ytdec-gpu' and proc and proc.stdin:
            cmd = b'pause\n' if pause_flag else f'resume\nclock {pos} {mono_ms()}\n'.encode('ascii')
            with self.stdin_lock:
                try:
                    proc.stdin.write(cmd)
                    proc.stdin.flush()
                except OSError:
                    pass
        self.broadcast()

    def seek_to(self, target_ms):
        target_ms = max(0, int(target_ms))
        with self.lock:
            if not self.playing or self.is_live:
                return
            if self.duration_ms > 0:
                target_ms = min(target_ms, self.duration_ms)
            self.pos_ms = target_ms
            backend = self.backend
            proc = self.proc
            source = self.source

        if backend == 'ytdec-gpu' and proc and proc.stdin:
            now = mono_ms()
            cmd = f'seek {target_ms}\nclock {target_ms} {now}\n'.encode('ascii')
            with self.stdin_lock:
                try:
                    proc.stdin.write(cmd)
                    proc.stdin.flush()
                except OSError:
                    pass
            self.broadcast()
        elif backend == 'ffmpeg-mgvf':
            # Restart ffmpeg at -ss target_ms
            self.stop_playback()
            with self.lock:
                self.session_id += 1
                sid = self.session_id
                self.stop_ev = threading.Event()
                stop_ev = self.stop_ev
                self.source = source
                self.playing = True
                self.paused = False
            threading.Thread(
                target=lambda: self._run_ffmpeg_mgvf(sid, source, False, stop_ev, inspect_mp4_codec(source), target_ms),
                daemon=True,
            ).start()

    def install_hevc_addon(self):
        if self.find_ffmpeg():
            self.broadcast()
            return
        with self.lock:
            if self.dl_installing:
                return
            self.dl_installing = True
            self.dl_pct = 1
            self.dl_error = None
        self.broadcast()

        def worker():
            os.makedirs(CACHE_DIR, exist_ok=True)
            uid = pick_fetch_uid()
            dst_tmp = os.path.join(CACHE_DIR, 'ffmpeg.part')
            try:
                if os.path.exists(dst_tmp):
                    os.remove(dst_tmp)
            except OSError:
                pass

            fd = os.open(dst_tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
            try:
                if uid and os.geteuid() == 0:
                    os.fchown(fd, uid, uid)
            finally:
                os.close(fd)

            def drop_privs():
                if uid and os.geteuid() == 0:
                    os.setgroups([])
                    os.setgid(uid)
                    os.setuid(uid)

            try:
                # Wait briefly so mgu-uplink picks up /var/opt/mgu-uplink/uids.d/mgu-videodec if freshly created
                time.sleep(1.2)
                proc = subprocess.Popen(
                    [sys.executable, '-u', os.path.abspath(__file__), '--download-ffmpeg', dst_tmp],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    preexec_fn=drop_privs if hasattr(os, 'geteuid') else None,
                )
                err_msg = None
                for raw in iter(proc.stdout.readline, b''):
                    try:
                        ev = json.loads(raw.decode('utf-8', errors='replace'))
                    except ValueError:
                        continue
                    if ev.get('ev') == 'progress':
                        with self.lock:
                            self.dl_pct = int(ev.get('pct') or 1)
                        self.broadcast()
                    elif ev.get('ev') == 'error':
                        err_msg = ev.get('msg')
                rc = proc.wait()
                if rc != 0 or err_msg:
                    raise RuntimeError(err_msg or f'download helper exited with {rc}')

                if os.geteuid() == 0:
                    os.chown(dst_tmp, 0, 0)
                os.chmod(dst_tmp, 0o755)
                os.replace(dst_tmp, FFMPEG_CACHE)
                log('HEVC/RTSP ffmpeg addon installed and verified (SHA-256 OK)')
                with self.lock:
                    self.dl_installing = False
                    self.dl_pct = 100
                    self.dl_error = None
            except Exception as e:
                log(f'HEVC addon install failed: {e}')
                try:
                    if os.path.exists(dst_tmp):
                        os.remove(dst_tmp)
                except OSError:
                    pass
                with self.lock:
                    self.dl_installing = False
                    self.dl_error = str(e)
            self.broadcast()

        threading.Thread(target=worker, daemon=True).start()

    def handle_client(self, conn):
        self.clients.add(conn)
        try:
            conn.sendall((json.dumps(self.snapshot()) + '\n').encode('utf-8'))
            buf = b''
            while True:
                data = conn.recv(4096)
                if not data:
                    break
                buf += data
                while b'\n' in buf:
                    line, buf = buf.split(b'\n', 1)
                    if not line.strip():
                        continue
                    try:
                        req = json.loads(line.decode('utf-8', errors='replace'))
                    except ValueError:
                        continue
                    op = req.get('op')
                    if op == 'status':
                        conn.sendall((json.dumps(self.snapshot()) + '\n').encode('utf-8'))
                    elif op == 'play':
                        src = str(req.get('source') or '').strip()
                        if src:
                            self.start_playback(src, bool(req.get('isLive')))
                    elif op == 'stop':
                        self.stop_playback()
                    elif op == 'pause':
                        self.pause_or_resume(True)
                    elif op == 'resume':
                        self.pause_or_resume(False)
                    elif op == 'toggle_pause':
                        self.pause_or_resume(not self.paused)
                    elif op == 'seek':
                        self.seek_to(req.get('ms') or 0)
                    elif op == 'install_hevc':
                        self.install_hevc_addon()
                    elif op == 'http':
                        self._relay_http(conn, req)
        except OSError:
            pass
        finally:
            self.clients.discard(conn)
            try:
                conn.close()
            except OSError:
                pass

    def _ensure_relay(self):
        if self.relay_proc and self.relay_proc.poll() is None:
            return self.relay_proc
        uid = self.fetch_uid or pick_fetch_uid()
        def drop_privs():
            if uid and hasattr(os, 'geteuid') and os.geteuid() == 0:
                os.setgroups([])
                os.setgid(uid)
                os.setuid(uid)
        proc = subprocess.Popen(
            [sys.executable, '-u', os.path.abspath(__file__), '--http-relay'],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            preexec_fn=drop_privs if hasattr(os, 'geteuid') else None,
        )
        self.relay_proc = proc

        def reader():
            for raw in iter(proc.stdout.readline, b''):
                try:
                    ev = json.loads(raw.decode('utf-8', errors='replace'))
                except ValueError:
                    continue
                target_conn = self.relay_pending.pop(ev.get('id'), None)
                if target_conn:
                    try:
                        target_conn.sendall((json.dumps(ev) + '\n').encode('utf-8'))
                    except OSError:
                        pass

        threading.Thread(target=reader, daemon=True).start()
        return proc

    def _relay_http(self, conn, req):
        rid = req.get('id')
        with self.relay_lock:
            proc = self._ensure_relay()
            self.relay_pending[rid] = conn
            try:
                proc.stdin.write((json.dumps({
                    'id': rid,
                    'method': req.get('method', 'GET'),
                    'url': req.get('url', ''),
                    'body': req.get('body'),
                }) + '\n').encode('utf-8'))
                proc.stdin.flush()
            except OSError:
                self.relay_pending.pop(rid, None)
                self.relay_proc = None

    def serve(self):
        os.makedirs(CACHE_DIR, exist_ok=True)
        os.makedirs(LOG_DIR, exist_ok=True)
        os.makedirs(STATE_DIR, exist_ok=True)
        os.makedirs(MEDIA_DIR, exist_ok=True)
        os.makedirs(os.path.dirname(SOCK_PATH), exist_ok=True)

        self.fetch_uid = pick_fetch_uid()
        log(f'mgu-videodec {VERSION} starting (fetch_uid={self.fetch_uid}, ytdec={os.path.isfile(YTDEC_BIN)}, hevc={bool(self.find_ffmpeg())})')

        try:
            if os.path.exists(SOCK_PATH):
                os.unlink(SOCK_PATH)
        except OSError:
            pass

        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(SOCK_PATH)
        try:
            if grp is not None:
                gid = grp.getgrnam('tm_oap_app').gr_gid
                os.chown(SOCK_PATH, 0, gid)
                os.chmod(SOCK_PATH, 0o660)
            else:
                os.chmod(SOCK_PATH, 0o666)
        except (KeyError, OSError, AttributeError):
            os.chmod(SOCK_PATH, 0o666)
        srv.listen(8)
        log(f'listening on {SOCK_PATH}')

        def on_sig(*_):
            self.stop_playback()
            try:
                srv.close()
            except OSError:
                pass
            sys.exit(0)

        signal.signal(signal.SIGTERM, on_sig)
        signal.signal(signal.SIGINT, on_sig)

        # Auto-install HEVC addon in background whenever mgu-uplink comes online and ffmpeg is not cached yet
        def uplink_watcher():
            while not self.find_ffmpeg():
                if not self.dl_installing and os.path.isfile(LEASE_FILE):
                    lease = _read_json(LEASE_FILE) or {}
                    if lease.get('dns'):
                        log('mgu-uplink online detected: auto-fetching HEVC/RTSP addon in background')
                        self.install_hevc_addon()
                time.sleep(20)

        threading.Thread(target=uplink_watcher, daemon=True).start()

        while True:
            conn, _ = srv.accept()
            threading.Thread(target=self.handle_client, args=(conn,), daemon=True).start()


def stop_event_triggered(stop_ev, daemon, sid):
    if stop_ev.is_set():
        return True
    with daemon.lock:
        return daemon.session_id != sid


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--download-ffmpeg':
        sys.exit(run_download_ffmpeg_child(sys.argv[2]))
    if len(sys.argv) == 3 and sys.argv[1] == '--stream-pipe':
        sys.exit(run_stream_pipe_child(sys.argv[2]))
    if len(sys.argv) == 2 and sys.argv[1] == '--http-relay':
        sys.exit(run_http_relay_child())
    VideoDecDaemon().serve()
