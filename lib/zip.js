// Minimal ZIP reader (stored + deflate) using the browser's DecompressionStream.
// Handles archives with data prepended (CharX embedded after a JPEG).

const dec = new TextDecoder();

function u16(b, o) { return b[o] | (b[o + 1] << 8); }
function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

function findEOCD(buf) {
    const min = Math.max(0, buf.length - 0xFFFF - 22);
    for (let i = buf.length - 22; i >= min; i--) {
        if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) return i;
    }
    return -1;
}

/** Returns true when the buffer contains a ZIP end-of-central-directory record. */
export function isZip(buf) { return findEOCD(buf) !== -1; }

/**
 * Lists entries of a ZIP archive.
 * @param {Uint8Array} buf
 * @returns {{name:string, method:number, compSize:number, size:number, offset:number}[]}
 */
export function listZip(buf) {
    const eocd = findEOCD(buf);
    if (eocd < 0) throw new Error('Not a ZIP archive');
    let count = u16(buf, eocd + 10);
    let cdSize = u32(buf, eocd + 12);
    let cdOffset = u32(buf, eocd + 16);
    // ZIP64 locator
    if (cdOffset === 0xFFFFFFFF || count === 0xFFFF) {
        const loc = eocd - 20;
        if (loc >= 0 && u32(buf, loc) === 0x07064b50) {
            const z64 = Number(new DataView(buf.buffer, buf.byteOffset).getBigUint64(loc + 8, true));
            const rel = z64;
            const dv = new DataView(buf.buffer, buf.byteOffset);
            // offset may need shift; locate actual record by signature search backwards
            let rec = rel;
            if (u32(buf, rec) !== 0x06064b50) {
                for (let i = loc - 56; i >= 0; i--) { if (u32(buf, i) === 0x06064b50) { rec = i; break; } }
            }
            count = Number(dv.getBigUint64(rec + 32, true));
            cdSize = Number(dv.getBigUint64(rec + 40, true));
            cdOffset = Number(dv.getBigUint64(rec + 48, true));
        }
    }
    // Data may be prepended (e.g. JPEG + ZIP): the real CD sits right before EOCD.
    let actualCd = eocd - cdSize;
    if (u32(buf, actualCd) !== 0x02014b50) {
        // zip64 end record sits between CD and EOCD
        for (let i = eocd - cdSize - 76; i <= eocd - cdSize; i++) {
            if (i >= 0 && u32(buf, i) === 0x02014b50) { actualCd = i; break; }
        }
    }
    const shift = actualCd - cdOffset;
    const entries = [];
    let p = actualCd;
    for (let n = 0; n < count && p < buf.length; n++) {
        if (u32(buf, p) !== 0x02014b50) break;
        const flags = u16(buf, p + 8);
        const method = u16(buf, p + 10);
        let compSize = u32(buf, p + 20);
        let size = u32(buf, p + 24);
        const nameLen = u16(buf, p + 28);
        const extraLen = u16(buf, p + 30);
        const commentLen = u16(buf, p + 32);
        let localOffset = u32(buf, p + 42);
        const nameBytes = buf.subarray(p + 46, p + 46 + nameLen);
        const name = (flags & 0x800) ? dec.decode(nameBytes) : dec.decode(nameBytes);
        // zip64 extra field
        let e = p + 46 + nameLen;
        const eEnd = e + extraLen;
        while (e + 4 <= eEnd) {
            const id = u16(buf, e), len = u16(buf, e + 2);
            if (id === 0x0001) {
                const dv = new DataView(buf.buffer, buf.byteOffset);
                let q = e + 4;
                if (size === 0xFFFFFFFF) { size = Number(dv.getBigUint64(q, true)); q += 8; }
                if (compSize === 0xFFFFFFFF) { compSize = Number(dv.getBigUint64(q, true)); q += 8; }
                if (localOffset === 0xFFFFFFFF) { localOffset = Number(dv.getBigUint64(q, true)); q += 8; }
            }
            e += 4 + len;
        }
        const lh = localOffset + shift;
        if (u32(buf, lh) !== 0x04034b50) { p += 46 + nameLen + extraLen + commentLen; continue; }
        const offset = lh + 30 + u16(buf, lh + 26) + u16(buf, lh + 28);
        entries.push({ name, method, compSize, size, offset });
        p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

/** Raw DEFLATE decompression; falls back to SillyTavern's bundled JSZip on old browsers. */
export async function inflateRaw(data, size) {
    if (typeof DecompressionStream !== 'undefined') {
        try {
            const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
            return new Uint8Array(await new Response(stream).arrayBuffer());
        } catch (e) {
            if (!/deflate-raw|not supported|Unsupported/i.test(String(e?.message))) throw e;
        }
    }
    const JSZip = await loadJSZip();
    // Wrap the raw stream in a one-entry ZIP so JSZip's inflater can read it.
    if (typeof size !== 'number') throw new Error('Cannot decompress this data in this browser (unknown size)');
    const zip = await JSZip.loadAsync(singleEntryZip(data, size));
    return new Uint8Array(await zip.file('x').async('uint8array'));
}

let jszipPromise = null;
function loadJSZip() {
    if (globalThis.JSZip) return Promise.resolve(globalThis.JSZip);
    jszipPromise ??= new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = '/lib/jszip.min.js';
        sc.onload = () => (globalThis.JSZip ? resolve(globalThis.JSZip) : reject(new Error('JSZip failed to load')));
        sc.onerror = () => reject(new Error('This browser cannot decompress ZIP data, and /lib/jszip.min.js is unavailable'));
        document.head.append(sc);
    });
    return jszipPromise;
}

function singleEntryZip(comp, size) {
    const name = new TextEncoder().encode('x');
    const lh = new Uint8Array(30 + name.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(8, 8, true);
    lv.setUint32(18, comp.length, true); lv.setUint32(22, size >>> 0, true); lv.setUint16(26, name.length, true);
    lh.set(name, 30);
    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(10, 8, true);
    cv.setUint32(20, comp.length, true); cv.setUint32(24, size >>> 0, true); cv.setUint16(28, name.length, true);
    cd.set(name, 46);
    const e = new Uint8Array(22);
    const ev = new DataView(e.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, 1, true); ev.setUint16(10, 1, true);
    ev.setUint32(12, cd.length, true); ev.setUint32(16, lh.length + comp.length, true);
    const out = new Uint8Array(lh.length + comp.length + cd.length + e.length);
    out.set(lh, 0); out.set(comp, lh.length); out.set(cd, lh.length + comp.length); out.set(e, lh.length + comp.length + cd.length);
    return out;
}

/** Extracts one entry. */
export async function readEntry(buf, entry) {
    const raw = buf.subarray(entry.offset, entry.offset + entry.compSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return inflateRaw(raw, entry.size);
    throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

/** Extracts every entry into a Map(name → Uint8Array). */
export async function unzip(buf) {
    const out = new Map();
    for (const e of listZip(buf)) {
        if (e.name.endsWith('/')) continue;
        out.set(e.name, await readEntry(buf, e));
    }
    return out;
}

/* ---------- tiny ZIP writer (stored), used by tests and exports ---------- */
import { crc32 } from './png.js';
export function zipStore(files) {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;
    for (const [name, data] of files) {
        const nb = enc.encode(name);
        const crc = crc32(data);
        const lh = new Uint8Array(30 + nb.length);
        const dv = new DataView(lh.buffer);
        dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0x800, true);
        dv.setUint16(8, 0, true); dv.setUint32(14, crc, true); dv.setUint32(18, data.length, true);
        dv.setUint32(22, data.length, true); dv.setUint16(26, nb.length, true);
        lh.set(nb, 30);
        parts.push(lh, data);
        const ch = new Uint8Array(46 + nb.length);
        const cv = new DataView(ch.buffer);
        cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x800, true);
        cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
        cv.setUint16(28, nb.length, true); cv.setUint32(42, offset, true);
        ch.set(nb, 46);
        central.push(ch);
        offset += lh.length + data.length;
    }
    const cdSize = central.reduce((a, b) => a + b.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
    const all = [...parts, ...central, eocd];
    const total = all.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
    return out;
}
