// Crypto helpers that also work outside secure contexts.
//
// `crypto.subtle` only exists on HTTPS pages and on localhost. When
// SillyTavern is opened from another device over the LAN
// (http://192.168.x.x:8000) it is undefined, so SHA-256 and AES-GCM fall back
// to the small pure-JS implementations below.

const subtle = () => (globalThis.crypto && globalThis.crypto.subtle) || null;

/* ------------------------------ SHA-256 ------------------------------ */
const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Sync(bytes) {
    const len = bytes.length;
    const total = ((len + 9 + 63) >> 6) << 6;
    const m = new Uint8Array(total);
    m.set(bytes);
    m[len] = 0x80;
    const dv = new DataView(m.buffer);
    dv.setUint32(total - 4, (len * 8) >>> 0);
    dv.setUint32(total - 8, Math.floor(len / 0x20000000));
    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    for (let off = 0; off < total; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
        for (let i = 16; i < 64; i++) {
            const a = w[i - 15], b = w[i - 2];
            const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
            const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, hh] = h;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }
    const out = new Uint8Array(32);
    const ov = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]);
    return out;
}

/** SHA-256 digest as Uint8Array. */
export async function sha256(bytes) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    const s = subtle();
    if (s) {
        try { return new Uint8Array(await s.digest('SHA-256', bytes)); } catch { /* fall through */ }
    }
    const lib = globalThis.SillyTavern?.libs?.sha256;
    if (lib?.arrayBuffer) {
        try { return new Uint8Array(lib.arrayBuffer(bytes)); } catch { /* fall through */ }
    }
    return sha256Sync(bytes);
}

export async function sha256Hex(bytes) {
    return Array.from(await sha256(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------ AES-256 ------------------------------ */
const SBOX = (() => {
    const s = new Uint8Array(256);
    let p = 1, q = 1;
    do {
        p = p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0); p &= 0xff;
        q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;
        const x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
        s[p] = (x ^ 0x63) & 0xff;
    } while (p !== 1);
    s[0] = 0x63;
    return s;
})();
const xtime = (b) => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff;

function expandKey(key) {
    const nk = key.length / 4, nr = nk + 6;
    const w = new Uint8Array(16 * (nr + 1));
    w.set(key);
    let rcon = 1;
    for (let i = nk; i < 4 * (nr + 1); i++) {
        let t = w.slice((i - 1) * 4, i * 4);
        if (i % nk === 0) {
            t = new Uint8Array([SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]]);
            rcon = xtime(rcon);
        } else if (nk > 6 && i % nk === 4) {
            t = t.map(b => SBOX[b]);
        }
        for (let j = 0; j < 4; j++) w[i * 4 + j] = w[(i - nk) * 4 + j] ^ t[j];
    }
    return { w, nr };
}

function encryptBlock({ w, nr }, input) {
    const s = new Uint8Array(16);
    for (let i = 0; i < 16; i++) s[i] = input[i] ^ w[i];
    for (let r = 1; r <= nr; r++) {
        for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
        // ShiftRows (column-major state)
        let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
        t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
        t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
        if (r !== nr) {
            for (let c = 0; c < 4; c++) {
                const a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
                const all = a0 ^ a1 ^ a2 ^ a3;
                s[c * 4] ^= all ^ xtime(a0 ^ a1);
                s[c * 4 + 1] ^= all ^ xtime(a1 ^ a2);
                s[c * 4 + 2] ^= all ^ xtime(a2 ^ a3);
                s[c * 4 + 3] ^= all ^ xtime(a3 ^ a0);
            }
        }
        for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i];
    }
    return s;
}

/** AES-GCM decryption without tag verification (96-bit IV). */
function aesGcmDecryptJS(key, iv, data) {
    if (data.length < 16) throw new Error('Ciphertext too short');
    const ks = expandKey(key);
    const ct = data.subarray(0, data.length - 16);
    const out = new Uint8Array(ct.length);
    const ctr = new Uint8Array(16);
    ctr.set(iv);
    let counter = 2; // J0 = IV || 1; encryption starts at inc32(J0)
    for (let off = 0; off < ct.length; off += 16) {
        new DataView(ctr.buffer).setUint32(12, counter++);
        const ksb = encryptBlock(ks, ctr);
        const n = Math.min(16, ct.length - off);
        for (let i = 0; i < n; i++) out[off + i] = ct[off + i] ^ ksb[i];
    }
    return out;
}

/** AES-GCM decrypt with a SHA-256 derived key, like RisuAI's decryptBuffer. */
export async function decryptWithPassphrase(data, passphrase, iv = new Uint8Array(12)) {
    if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
    const keyBytes = await sha256(new TextEncoder().encode(passphrase));
    const s = subtle();
    if (s) {
        const key = await s.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
        return new Uint8Array(await s.decrypt({ name: 'AES-GCM', iv }, key, data));
    }
    return aesGcmDecryptJS(keyBytes, iv, data);
}

export async function encryptWithPassphrase(data, passphrase, iv = new Uint8Array(12)) {
    const s = subtle();
    if (!s) throw new Error('Encryption needs a secure context (HTTPS or localhost)');
    const keyBytes = await sha256(new TextEncoder().encode(passphrase));
    const key = await s.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
    return new Uint8Array(await s.encrypt({ name: 'AES-GCM', iv }, key, data));
}

export const _internals = { aesGcmDecryptJS, encryptBlock, expandKey };

/* ------------------------------ Clipboard ------------------------------ */
export async function copyText(text) {
    try {
        if (navigator.clipboard && globalThis.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* fall back */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
    // An open modal dialog makes the rest of the page inert, so the helper must live inside it.
    const host = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;
    host.append(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    try { ta.setSelectionRange(0, text.length); } catch { }
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { }
    ta.remove();
    return ok;
}
