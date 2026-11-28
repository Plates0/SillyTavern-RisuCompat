// PNG chunk reading/writing for character cards.

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
    let c = 0xFFFFFFFF;
    for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
export function isPng(buf) { return SIG.every((v, i) => buf[i] === v); }

/**
 * Iterates PNG chunks.
 * @param {Uint8Array} buf
 * @returns {{type:string, data:Uint8Array, start:number, end:number}[]}
 */
export function readChunks(buf) {
    if (!isPng(buf)) throw new Error('Not a PNG file');
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const chunks = [];
    let p = 8;
    while (p + 8 <= buf.length) {
        const len = dv.getUint32(p);
        const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
        const data = buf.subarray(p + 8, p + 8 + len);
        chunks.push({ type, data, start: p, end: p + 12 + len });
        p += 12 + len;
        if (type === 'IEND') break;
    }
    return chunks;
}

const latin1 = new TextDecoder('latin1');

/** Returns tEXt chunks as [{key, value}] (value is the raw latin1 text). */
export function readTextChunks(buf) {
    const out = [];
    for (const c of readChunks(buf)) {
        if (c.type !== 'tEXt') continue;
        const zero = c.data.indexOf(0);
        if (zero < 0) continue;
        out.push({ key: latin1.decode(c.data.subarray(0, zero)), value: latin1.decode(c.data.subarray(zero + 1)) });
    }
    return out;
}

function makeChunk(type, data) {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
    return out;
}

function textChunk(key, value) {
    const k = new TextEncoder().encode(key);
    // value is ASCII (base64), safe to encode byte-per-char
    const v = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) v[i] = value.charCodeAt(i) & 0xFF;
    const data = new Uint8Array(k.length + 1 + v.length);
    data.set(k, 0); data.set(v, k.length + 1);
    return makeChunk('tEXt', data);
}

/**
 * Rebuilds a PNG keeping only image chunks, then adds the given tEXt chunks.
 * @param {Uint8Array} buf
 * @param {{key:string, value:string}[]} texts
 */
export function rewritePngText(buf, texts) {
    const keep = readChunks(buf).filter(c => c.type !== 'tEXt' && c.type !== 'iTXt' && c.type !== 'zTXt');
    const iend = keep.findIndex(c => c.type === 'IEND');
    const pieces = [new Uint8Array(SIG)];
    keep.forEach((c, i) => {
        if (i === iend) for (const t of texts) pieces.push(textChunk(t.key, t.value));
        pieces.push(buf.subarray(c.start, c.end));
    });
    const total = pieces.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let p = 0; for (const x of pieces) { out.set(x, p); p += x.length; }
    return out;
}

/** UTF-8 JSON → base64 (for card chunks). */
export function jsonToBase64(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

/** base64 → UTF-8 string. */
export function base64ToUtf8(b64) {
    return new TextDecoder().decode(base64ToBytes(b64));
}

export function base64ToBytes(b64) {
    const bin = atob(b64.replace(/[^A-Za-z0-9+/=]/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

export function bytesToBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
}
