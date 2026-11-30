// Cleanup of files RisuAI bots leave behind when they are deleted.
//
// SillyTavern deletes a character's card (which holds its lorebook, scripts,
// background…) and optionally its chats, but not:
//  - asset files the extension uploaded to user files (risu_<hash>.<ext>),
//  - expression sprites registered in characters/<name>/.
// Asset names are content hashes, so two bots with the same image share one
// file: a file is only "unused" when no remaining character or module refers
// to it. SillyTavern has no file listing API, so the list of user files comes
// from its Data Maid report (which lists every user file no chat or Data Bank
// entry refers to — all RisuAI assets are among those).

import { getSettings, saveSettings } from './settings.js';
import { forgetUploadedUrls } from './assets.js';
import { busy, paintFrame } from './perf.js';

const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ASSET_RE = /risu_[0-9a-f]{24}\.[a-z0-9]{1,8}/gi;
const ASSET_NAME = /^risu_[0-9a-f]{24}\.[a-z0-9]{1,8}$/i;

function headers() { return ctx().getRequestHeaders(); }

/** Every user file that no chat or Data Bank entry refers to (SillyTavern's Data Maid report). */
async function listLooseUserFiles() {
    const res = await fetch('/api/data-maid/report', { method: 'POST', headers: headers(), body: '{}' });
    if (!res.ok) throw new Error(res.status === 404 ? 'This SillyTavern version has no Data Maid, so files can\'t be listed. Update SillyTavern to use the cleanup.' : `Data Maid report failed (${res.status})`);
    const { report, token } = await res.json();
    // Release the report's delete token right away; files are deleted through /api/files/delete.
    fetch('/api/data-maid/finalize', { method: 'POST', headers: headers(), body: JSON.stringify({ token }) }).catch(() => { });
    return { files: report?.files ?? [], chats: report?.chats ?? [] };
}

async function fullCharacter(ch) {
    if (!ch?.shallow && ch?.data) return ch;
    try {
        const r = await fetch('/api/characters/get', { method: 'POST', headers: headers(), body: JSON.stringify({ avatar_url: ch.avatar }) });
        if (r.ok) return await r.json();
    } catch { }
    return null;
}

/** Asset file names still referenced by any character (full card) or module. */
async function referencedAssets(onProgress) {
    const refs = new Set();
    const add = (obj) => {
        let s = '';
        try { s = typeof obj === 'string' ? obj : JSON.stringify(obj); } catch { return; }
        for (const m of s.matchAll(ASSET_RE)) refs.add(m[0].toLowerCase());
    };
    const chars = ctx().characters ?? [];
    let unknown = 0;
    let i = 0;
    const queue = [...chars];
    const worker = async () => {
        while (queue.length) {
            const ch = queue.shift();
            const full = await fullCharacter(ch);
            if (full) add(full); else unknown++;
            onProgress?.(++i, chars.length);
        }
    };
    await Promise.all(Array.from({ length: Math.min(4, chars.length || 1) }, worker));
    add(getSettings().modules ?? []);
    return { refs, unknown };
}

async function listSprites(folder) {
    try {
        const r = await fetch(`/api/sprites/get?name=${encodeURIComponent(folder)}`, { headers: headers() });
        if (!r.ok) return [];
        const list = await r.json();
        return Array.isArray(list) ? list.map(s => ({ label: s.label, spriteName: decodeURIComponent(String(s.path).split('/').pop().split('?')[0]).replace(/\.[^.]+$/, '') })) : [];
    } catch { return []; }
}

/**
 * Finds leftovers: unused asset files, and expression folders of characters
 * that no longer exist.
 * @param {{ deletedNames?: string[], onProgress?: (text: string) => void }} opts
 */
export async function findLeftovers({ deletedNames = [], onProgress } = {}) {
    onProgress?.('Listing files…');
    const loose = await listLooseUserFiles();
    const candidates = loose.files.filter(f => ASSET_NAME.test(f.name));
    let refs = new Set(), unknown = 0;
    if (candidates.length) {
        onProgress?.('Checking which characters still use them…');
        ({ refs, unknown } = await referencedAssets((n, t) => onProgress?.(`Checking characters ${n}/${t}…`)));
    }
    // A card we couldn't read might use any of them: don't offer deletion then.
    const files = unknown ? [] : candidates.filter(f => !refs.has(f.name.toLowerCase()));
    // bot assistant histories of characters that no longer exist
    try {
        const { HISTORY_NAME, liveHistoryNames } = await import('./assisthistory.js');
        const histories = loose.files.filter(f => HISTORY_NAME.test(f.name));
        if (histories.length) {
            const live = await liveHistoryNames();
            for (const f of histories) if (!live.has(f.name.toLowerCase())) files.push(f);
        }
    } catch { /* keep them */ }

    onProgress?.('Looking for expression folders…');
    const s = getSettings();
    const existing = new Set((ctx().characters ?? []).map(ch => ch.name));
    // Folders a living character uses through Character Expressions' folder override.
    for (const o of ctx().extensionSettings?.expressionOverrides ?? []) {
        if (o?.path) { existing.add(String(o.path)); existing.add(String(o.path).split('/')[0]); }
    }
    const names = new Set([
        ...deletedNames,
        ...(s.risuSpriteFolders ?? []),
        ...(s.knownRisuAvatars ?? []).map(a => a.replace(/\.[^.]+$/, '')),
        ...loose.chats.map(c => c.parent).filter(Boolean), // chats of deleted characters
    ].filter(n => n && !existing.has(n)));
    const spriteFolders = [];
    for (const name of names) {
        const sprites = await listSprites(name);
        if (sprites.length) spriteFolders.push({ name, sprites });
    }
    return { files, spriteFolders, unreadable: unknown, scanned: candidates.length };
}

async function deleteLeftovers(files, spriteFolders, onProgress) {
    let ok = 0, failed = 0, n = 0;
    const total = files.length + spriteFolders.reduce((a, f) => a + f.sprites.length, 0);
    for (const f of files) {
        onProgress?.(`Deleting ${++n}/${total}…`);
        const r = await fetch('/api/files/delete', { method: 'POST', headers: headers(), body: JSON.stringify({ path: `user/files/${f.name}` }) }).catch(() => null);
        r?.ok ? ok++ : failed++;
    }
    for (const folder of spriteFolders) {
        for (const sp of folder.sprites) {
            onProgress?.(`Deleting ${++n}/${total}…`);
            const r = await fetch('/api/sprites/delete', { method: 'POST', headers: headers(), body: JSON.stringify({ name: folder.name, label: sp.label, spriteName: sp.spriteName }) }).catch(() => null);
            r?.ok ? ok++ : failed++;
        }
    }
    forgetUploadedUrls();
    // Forget folders that are now empty.
    const s = getSettings();
    const gone = new Set(spriteFolders.map(f => f.name));
    if (s.risuSpriteFolders?.length) { s.risuSpriteFolders = s.risuSpriteFolders.filter(n => !gone.has(n)); saveSettings(); }
    return { ok, failed };
}

const mb = (bytes) => bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';

/**
 * Scans, shows what was found and deletes what the user keeps ticked.
 * @param {{ deletedNames?: string[], intro?: string }} opts
 */
export async function runCleanup({ deletedNames = [], intro = '' } = {}) {
    const c = ctx();
    let found;
    const toast = globalThis.toastr?.info('Looking for unused RisuAI files…', 'RisuAI cleanup', { timeOut: 0, extendedTimeOut: 0 });
    try {
        found = await busy('RisuAI: looking for unused files…', async () => { await paintFrame(); return findLeftovers({ deletedNames }); });
    } catch (e) {
        globalThis.toastr?.clear?.(toast);
        globalThis.toastr?.error(e.message, 'RisuAI cleanup');
        return null;
    }
    globalThis.toastr?.clear?.(toast);
    const { files, spriteFolders, unreadable } = found;
    if (!files.length && !spriteFolders.length) {
        globalThis.toastr?.success(unreadable ? `Nothing to delete. ${unreadable} character(s) couldn't be read, so asset files were left alone.` : 'No unused RisuAI files found.', 'RisuAI cleanup');
        return { ok: 0, failed: 0 };
    }
    const size = files.reduce((a, f) => a + (f.size ?? 0), 0);
    const wrap = document.createElement('div');
    wrap.className = 'risu-cleanup';
    wrap.innerHTML = `<h3>Clean up RisuAI leftovers</h3>
${intro ? `<p>${esc(intro)}</p>` : ''}
${files.length ? `<label class="checkbox_label"><input type="checkbox" data-kind="files" checked><span><b>${files.length} asset file${files.length === 1 ? '' : 's'}</b> (${mb(size)}) that no remaining character or module uses</span></label>` : ''}
${spriteFolders.map((f, i) => `<label class="checkbox_label"><input type="checkbox" data-kind="sprites" data-i="${i}" checked><span>Expressions of <b>${esc(f.name)}</b> (${f.sprites.length} image${f.sprites.length === 1 ? '' : 's'}), no character with that name exists</span></label>`).join('')}
${unreadable ? `<p><small>${unreadable} character card(s) couldn't be read, so asset files were not offered.</small></p>` : ''}
<p><small>Asset files are shared between bots with the same image, so only files nothing uses anymore are listed. Deleted files can't be restored.</small></p>`;
    const result = await c.callGenericPopup(wrap, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Delete', cancelButton: 'Keep' });
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) return null;
    const pickFiles = wrap.querySelector('[data-kind="files"]')?.checked ? files : [];
    const pickSprites = [...wrap.querySelectorAll('[data-kind="sprites"]')].filter(x => x.checked).map(x => spriteFolders[Number(x.dataset.i)]);
    if (!pickFiles.length && !pickSprites.length) return null;
    const res = await busy('RisuAI: deleting…', () => deleteLeftovers(pickFiles, pickSprites));
    if (res.failed) globalThis.toastr?.warning(`Deleted ${res.ok}, ${res.failed} failed.`, 'RisuAI cleanup');
    else globalThis.toastr?.success(`Deleted ${res.ok} file${res.ok === 1 ? '' : 's'}.`, 'RisuAI cleanup');
    return res;
}

/* ------------------------------------------------------------------ */
/* On character deletion                                               */
/* ------------------------------------------------------------------ */
let pendingDeleted = [];
let deleteTimer = null;

function wasRisuBot(ch) {
    if (!ch) return false;
    if (ch.data?.extensions?.risu_st) return true;
    const s = getSettings();
    return (s.knownRisuAvatars ?? []).includes(ch.avatar) || (s.risuSpriteFolders ?? []).includes(ch.name);
}

/** CHARACTER_DELETED: after a (bulk) delete of RisuAI bots, offer the cleanup once. */
export function onCharacterDeleted(data) {
    const ch = data?.character;
    const s = getSettings();
    if (!wasRisuBot(ch) || s.cleanupOnDelete === false) return;
    pendingDeleted.push(ch);
    clearTimeout(deleteTimer);
    deleteTimer = setTimeout(() => {
        const gone = pendingDeleted; pendingDeleted = [];
        const avatars = new Set(gone.map(x => x.avatar));
        if (s.knownRisuAvatars?.length) { s.knownRisuAvatars = s.knownRisuAvatars.filter(a => !avatars.has(a)); saveSettings(); }
        const names = gone.map(x => x.name);
        runCleanup({
            deletedNames: names,
            intro: `${names.length === 1 ? `"${names[0]}" was` : `${names.length} RisuAI bots were`} deleted. SillyTavern doesn't remove the asset files and expressions RisuAI bots bring along. These are unused now (this can include leftovers of bots deleted earlier):`,
        }).catch(e => console.error('[RisuCompat] cleanup', e));
    }, 800);
}

/** Remembers which expression folders the extension filled (for later cleanup). */
export function rememberSpriteFolder(name) {
    if (!name) return;
    const s = getSettings();
    const list = s.risuSpriteFolders ?? [];
    if (list.includes(name)) return;
    s.risuSpriteFolders = [...list, name].slice(-1000);
    saveSettings();
}
