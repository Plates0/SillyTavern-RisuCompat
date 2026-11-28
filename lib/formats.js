// RisuAI binary formats: rpack obfuscation, msgpack, .risum modules and
// .risup presets.

import { inflateRaw } from './zip.js';

const BIN_URL = new URL('./rpack_map.bin', import.meta.url);
let decodeMap = null, encodeMap = null;

export async function initRPack(mapBytes) {
    if (decodeMap) return;
    let data = mapBytes;
    if (!data) {
        const res = await fetch(BIN_URL);
        data = new Uint8Array(await res.arrayBuffer());
    }
    encodeMap = data.slice(0, 256);
    decodeMap = data.slice(256, 512);
}

export async function decodeRPack(data) {
    await initRPack();
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = decodeMap[data[i]];
    return out;
}

export async function encodeRPack(data) {
    await initRPack();
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = encodeMap[data[i]];
    return out;
}

/* ----------------------------- msgpack ----------------------------- */
export function decodeMsgpack(buf) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const td = new TextDecoder();
    let p = 0;
    const str = (n) => { const s = td.decode(buf.subarray(p, p + n)); p += n; return s; };
    const bin = (n) => { const b = buf.slice(p, p + n); p += n; return b; };
    const arr = (n) => { const a = new Array(n); for (let i = 0; i < n; i++) a[i] = read(); return a; };
    const map = (n) => { const o = {}; for (let i = 0; i < n; i++) { const k = read(); o[k] = read(); } return o; };
    const ext = (n) => {
        const type = dv.getInt8(p); p++;
        const data = bin(n);
        if (type === -1) { // timestamp
            const d = new DataView(data.buffer);
            if (n === 4) return new Date(d.getUint32(0) * 1000);
            if (n === 8) { const ns = d.getUint32(0) >>> 2; const s = (d.getUint32(0) & 3) * 2 ** 32 + d.getUint32(4); return new Date(s * 1000 + ns / 1e6); }
            if (n === 12) return new Date(Number(d.getBigInt64(4)) * 1000 + d.getUint32(0) / 1e6);
        }
        return { type, data };
    };
    function read() {
        const b = buf[p++];
        if (b <= 0x7f) return b;
        if (b >= 0x80 && b <= 0x8f) return map(b & 0x0f);
        if (b >= 0x90 && b <= 0x9f) return arr(b & 0x0f);
        if (b >= 0xa0 && b <= 0xbf) return str(b & 0x1f);
        if (b >= 0xe0) return b - 0x100;
        switch (b) {
            case 0xc0: return null;
            case 0xc2: return false;
            case 0xc3: return true;
            case 0xc4: { const n = buf[p]; p += 1; return bin(n); }
            case 0xc5: { const n = dv.getUint16(p); p += 2; return bin(n); }
            case 0xc6: { const n = dv.getUint32(p); p += 4; return bin(n); }
            case 0xc7: { const n = buf[p]; p += 1; return ext(n); }
            case 0xc8: { const n = dv.getUint16(p); p += 2; return ext(n); }
            case 0xc9: { const n = dv.getUint32(p); p += 4; return ext(n); }
            case 0xca: { const v = dv.getFloat32(p); p += 4; return v; }
            case 0xcb: { const v = dv.getFloat64(p); p += 8; return v; }
            case 0xcc: return buf[p++];
            case 0xcd: { const v = dv.getUint16(p); p += 2; return v; }
            case 0xce: { const v = dv.getUint32(p); p += 4; return v; }
            case 0xcf: { const v = Number(dv.getBigUint64(p)); p += 8; return v; }
            case 0xd0: return dv.getInt8(p++);
            case 0xd1: { const v = dv.getInt16(p); p += 2; return v; }
            case 0xd2: { const v = dv.getInt32(p); p += 4; return v; }
            case 0xd3: { const v = Number(dv.getBigInt64(p)); p += 8; return v; }
            case 0xd4: return ext(1);
            case 0xd5: return ext(2);
            case 0xd6: return ext(4);
            case 0xd7: return ext(8);
            case 0xd8: return ext(16);
            case 0xd9: { const n = buf[p]; p += 1; return str(n); }
            case 0xda: { const n = dv.getUint16(p); p += 2; return str(n); }
            case 0xdb: { const n = dv.getUint32(p); p += 4; return str(n); }
            case 0xdc: { const n = dv.getUint16(p); p += 2; return arr(n); }
            case 0xdd: { const n = dv.getUint32(p); p += 4; return arr(n); }
            case 0xde: { const n = dv.getUint16(p); p += 2; return map(n); }
            case 0xdf: { const n = dv.getUint32(p); p += 4; return map(n); }
        }
        throw new Error(`msgpack: unknown byte 0x${b.toString(16)} at ${p - 1}`);
    }
    return read();
}

export function encodeMsgpack(value) {
    const chunks = [];
    const te = new TextEncoder();
    const push = (...bytes) => chunks.push(new Uint8Array(bytes));
    const u16 = (n) => [(n >> 8) & 0xff, n & 0xff];
    const u32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    function w(v) {
        if (v === null || v === undefined) return push(0xc0);
        if (v === false) return push(0xc2);
        if (v === true) return push(0xc3);
        if (typeof v === 'number') {
            if (Number.isInteger(v) && v >= 0 && v < 2 ** 32) {
                if (v <= 0x7f) return push(v);
                if (v <= 0xff) return push(0xcc, v);
                if (v <= 0xffff) return push(0xcd, ...u16(v));
                return push(0xce, ...u32(v));
            }
            if (Number.isInteger(v) && v < 0 && v >= -(2 ** 31)) {
                if (v >= -32) return push(v & 0xff);
                const b = new Uint8Array(5); b[0] = 0xd2; new DataView(b.buffer).setInt32(1, v); return chunks.push(b);
            }
            const b = new Uint8Array(9); b[0] = 0xcb; new DataView(b.buffer).setFloat64(1, v); return chunks.push(b);
        }
        if (typeof v === 'string') {
            const s = te.encode(v);
            if (s.length < 32) push(0xa0 | s.length); else if (s.length <= 0xff) push(0xd9, s.length); else if (s.length <= 0xffff) push(0xda, ...u16(s.length)); else push(0xdb, ...u32(s.length));
            return chunks.push(s);
        }
        if (v instanceof Uint8Array || v instanceof ArrayBuffer) {
            const b = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
            if (b.length <= 0xff) push(0xc4, b.length); else if (b.length <= 0xffff) push(0xc5, ...u16(b.length)); else push(0xc6, ...u32(b.length));
            return chunks.push(b);
        }
        if (Array.isArray(v)) {
            if (v.length < 16) push(0x90 | v.length); else if (v.length <= 0xffff) push(0xdc, ...u16(v.length)); else push(0xdd, ...u32(v.length));
            return v.forEach(w);
        }
        const keys = Object.keys(v).filter(k => v[k] !== undefined);
        if (keys.length < 16) push(0x80 | keys.length); else if (keys.length <= 0xffff) push(0xde, ...u16(keys.length)); else push(0xdf, ...u32(keys.length));
        for (const k of keys) { w(k); w(v[k]); }
    }
    w(value);
    const total = chunks.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let p = 0; for (const c of chunks) { out.set(c, p); p += c.length; }
    return out;
}

/* ----------------------------- crypto ------------------------------ */
import { decryptWithPassphrase, encryptWithPassphrase } from './crypto.js';
export const decryptBuffer = (data, keys) => decryptWithPassphrase(data, keys);
export const encryptBuffer = (data, keys) => encryptWithPassphrase(data, keys);

/* ----------------------------- gzip/zlib --------------------------- */
async function streamThrough(data, format, compress) {
    const s = compress ? new CompressionStream(format) : new DecompressionStream(format);
    const stream = new Blob([data]).stream().pipeThrough(s);
    return new Uint8Array(await new Response(stream).arrayBuffer());
}
/** Auto-detects gzip / zlib / raw deflate, like fflate.decompressSync. */
export async function decompressAuto(data) {
    const isGzip = data[0] === 0x1f && data[1] === 0x8b;
    const isZlib = !isGzip && (data[0] & 0x0f) === 8 && ((data[0] << 8) | data[1]) % 31 === 0;
    if (typeof DecompressionStream !== 'undefined') {
        return streamThrough(data, isGzip ? 'gzip' : isZlib ? 'deflate' : 'deflate-raw');
    }
    // Old browsers: strip the container header and inflate the raw stream.
    let start = 0, size;
    if (isGzip) {
        size = new DataView(data.buffer, data.byteOffset + data.length - 4, 4).getUint32(0, true);
        const flg = data[3];
        start = 10;
        if (flg & 4) start += 2 + (data[start] | (data[start + 1] << 8));
        if (flg & 8) { while (data[start++] !== 0); }
        if (flg & 16) { while (data[start++] !== 0); }
        if (flg & 2) start += 2;
    } else if (isZlib) {
        start = 2;
    }
    return inflateRaw(data.subarray(start, isGzip ? data.length - 8 : data.length), size);
}
export const gzip = (data) => streamThrough(data, 'gzip', true);

/* ------------------------------ .risum ----------------------------- */
/**
 * Parses a legacy RisuAI module (.risum).
 * @returns {Promise<{module:object, assets:Uint8Array[]}>}
 */
export async function readRisum(buf) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let p = 0;
    const byte = () => buf[p++];
    const len = () => { const v = dv.getUint32(p, true); p += 4; return v; };
    if (byte() !== 111) throw new Error('Invalid .risum magic number');
    if (byte() !== 0) throw new Error('Unsupported .risum version');
    const mainLen = len();
    const main = JSON.parse(new TextDecoder().decode(await decodeRPack(buf.subarray(p, p + mainLen))));
    p += mainLen;
    if (main.type !== 'risuModule') throw new Error('Not a RisuAI module');
    const assets = [];
    while (p < buf.length) {
        const mark = byte();
        if (mark === 0) break;
        if (mark !== 1) throw new Error('Corrupted .risum asset table');
        const n = len();
        assets.push(await decodeRPack(buf.subarray(p, p + n)));
        p += n;
    }
    return { module: main.module, assets };
}

export async function writeRisum(module, assets) {
    const mainbuf = await encodeRPack(new TextEncoder().encode(JSON.stringify({ module, type: 'risuModule' })));
    const parts = [new Uint8Array([111, 0])];
    const lenb = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
    parts.push(lenb(mainbuf.length), mainbuf);
    for (const a of assets) {
        const e = await encodeRPack(a);
        parts.push(new Uint8Array([1]), lenb(e.length), e);
    }
    parts.push(new Uint8Array([0]));
    const total = parts.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let q = 0; for (const x of parts) { out.set(x, q); q += x.length; }
    return out;
}

/* ------------------------------ .risup ----------------------------- */
/** Decodes .risup / .risupreset preset files into the Risu preset object. */
export async function readRisup(buf, name = '') {
    let data = buf;
    if (name.endsWith('.risup')) data = await decodeRPack(buf);
    const decoded = decodeMsgpack(await decompressAuto(data));
    if ((decoded.presetVersion === 0 || decoded.presetVersion === 2) && decoded.type === 'preset') {
        const enc = decoded.preset ?? decoded.pres;
        return decodeMsgpack(await decryptBuffer(enc, 'risupreset'));
    }
    throw new Error('Unsupported RisuAI preset version');
}
