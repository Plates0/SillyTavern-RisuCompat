// Uploading Risu assets to SillyTavern's user file storage (/user/files).

import { bytesToBase64 } from '../lib/png.js';
import { sha256 } from '../lib/crypto.js';

const ctx = () => SillyTavern.getContext();

const SIGS = [
    ['png', [0x89, 0x50, 0x4e, 0x47]],
    ['jpg', [0xff, 0xd8, 0xff]],
    ['gif', [0x47, 0x49, 0x46, 0x38]],
    ['webp', [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50]],
    ['wav', [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x41, 0x56, 0x45]],
    ['avi', [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x41, 0x56, 0x49, 0x20]],
    ['ogg', [0x4f, 0x67, 0x67, 0x53]],
    ['mp3', [0x49, 0x44, 0x33]],
    ['mp3', [0xff, 0xfb]],
    ['mp3', [0xff, 0xf3]],
    ['flac', [0x66, 0x4c, 0x61, 0x43]],
    ['webm', [0x1a, 0x45, 0xdf, 0xa3]],
    ['woff2', [0x77, 0x4f, 0x46, 0x32]],
    ['woff', [0x77, 0x4f, 0x46, 0x46]],
    ['ttf', [0x00, 0x01, 0x00, 0x00]],
    ['otf', [0x4f, 0x54, 0x54, 0x4f]],
    ['avif', [null, null, null, null, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]],
    ['mp4', [null, null, null, null, 0x66, 0x74, 0x79, 0x70]],
];

export function sniffExt(bytes, fallback = 'bin') {
    for (const [ext, sig] of SIGS) {
        if (sig.every((b, i) => b === null || bytes[i] === b)) return ext;
    }
    const head = new TextDecoder().decode(bytes.subarray(0, 256)).trimStart().toLowerCase();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
    return fallback;
}

const SAFE_EXT = /^[a-z0-9]{1,8}$/;
function cleanExt(ext) {
    ext = String(ext ?? '').toLowerCase().replace(/^\./, '');
    if (ext === 'jpeg') ext = 'jpg';
    return SAFE_EXT.test(ext) ? ext : 'bin';
}

export async function hashBytes(bytes) {
    const d = await sha256(bytes);
    return Array.from(d.subarray(0, 12), b => b.toString(16).padStart(2, '0')).join('');
}

const knownUrls = new Set();
/** Called after files were deleted: re-check before assuming an upload exists. */
export function forgetUploadedUrls() { knownUrls.clear(); }

/**
 * Uploads bytes to /user/files, deduplicated by content hash.
 * @param {Uint8Array} bytes
 * @param {string} [extHint] extension declared by the card
 * @returns {Promise<string>} URL path
 */
/** Base64 by the browser (FileReader), without building a binary string first. */
function base64Native(bytes) {
    return new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => { const r = String(fr.result); resolve(r.slice(r.indexOf(',') + 1)); };
        fr.onerror = () => reject(fr.error ?? new Error('Couldn\'t read the picture'));
        fr.readAsDataURL(new Blob([bytes]));
    });
}

export async function uploadAsset(bytes, extHint) {
    const sniffed = sniffExt(bytes, '');
    let ext = cleanExt(sniffed || extHint || 'bin');
    // ST refuses some extensions outright; store those as .bin
    if (['html', 'htm', 'js', 'pdf', 'php', 'sh', 'py', 'exe'].includes(ext)) ext = 'bin';
    const name = `risu_${await hashBytes(bytes)}.${ext}`;
    const url = `/user/files/${name}`;
    if (knownUrls.has(url)) return url;
    const c = ctx();
    try {
        const v = await fetch('/api/files/verify', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ urls: [url] }) });
        if (v.ok) {
            const j = await v.json();
            if (j[url]) { knownUrls.add(url); return url; }
        }
    } catch { /* fall through to upload */ }
    // big pictures: the browser makes the base64 itself and the body is sent
    // as a Blob, so the picture isn't copied into several huge strings
    const big = bytes.length > (1 << 20) && typeof FileReader !== 'undefined' && typeof Blob !== 'undefined';
    const body = big
        ? new Blob([`{"name":${JSON.stringify(name)},"data":"`, await base64Native(bytes), '"}'], { type: 'application/json' })
        : JSON.stringify({ name, data: bytesToBase64(bytes) });
    const res = await fetch('/api/files/upload', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body,
    });
    if (!res.ok) throw new Error(`Asset upload failed (${res.status}): ${await res.text()}`);
    const j = await res.json();
    knownUrls.add(j.path ? '/' + j.path.replace(/^\//, '') : url);
    return j.path ? '/' + j.path.replace(/^\//, '') : url;
}

/** Uploads many assets with limited concurrency, reporting progress. */
export async function uploadMany(items, onProgress, concurrency = 4) {
    const out = new Array(items.length);
    let next = 0, done = 0;
    async function worker() {
        while (next < items.length) {
            const i = next++;
            const it = items[i];
            try {
                out[i] = await uploadAsset(it.bytes, it.ext);
            } catch (e) {
                console.warn('[RisuCompat] asset failed', it.name, e);
                out[i] = null;
            }
            done++;
            onProgress?.(done, items.length);
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return out;
}

/** Registers an image as a SillyTavern expression sprite for a character. */
export async function uploadSprite(characterName, label, bytes, ext) {
    const c = ctx();
    const form = new FormData();
    form.append('name', characterName);
    form.append('label', label);
    form.append('avatar', new Blob([bytes]), `${label}.${cleanExt(ext || sniffExt(bytes, 'png'))}`);
    const res = await fetch('/api/sprites/upload', { method: 'POST', headers: c.getRequestHeaders({ omitContentType: true }), body: form });
    return res.ok;
}
