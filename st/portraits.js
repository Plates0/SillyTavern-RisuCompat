// Portraits: bots that ship several avatar images (CharX "icon" assets).
// Pick one and it becomes the character's avatar in SillyTavern; the
// original is kept so it can be switched back.

import { getCurrentSTCharacter, getRisuData, saveRisuData } from './bridge.js';
import { uploadAsset } from './assets.js';

const ctx = () => SillyTavern.getContext();
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

/** The bot's avatar images: the original first, then the card's other icons. */
export function portraitsOf(rd) {
    const icons = (rd?.ccAssets ?? []).filter(a => a?.type === 'icon' && a.uri);
    const main = icons.filter(a => a.main);
    const rest = icons.filter(a => !a.main);
    return [...main, ...rest];
}

/** Saves the current avatar as the "original" portrait, once. */
async function keepOriginal(char, rd) {
    if ((rd.ccAssets ?? []).some(a => a?.type === 'icon' && a.main)) return;
    const r = await fetch(`/characters/${encodeURIComponent(char.avatar)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`Couldn't read the current avatar (${r.status})`);
    const uri = await uploadAsset(new Uint8Array(await r.arrayBuffer()), 'png');
    rd.ccAssets = [{ type: 'icon', name: 'original', ext: 'png', uri, main: true }, ...(rd.ccAssets ?? [])];
}

/** Makes one of the bot's portraits the character's avatar. */
export async function setPortrait(uri, characterId = ctx().characterId) {
    const c = ctx();
    const char = c.characters[characterId];
    const rd = structuredClone(getRisuData(char) ?? {});
    if (!char || !rd) throw new Error('Open a chat with a RisuAI bot first.');
    await keepOriginal(char, rd);
    const img = await fetch(uri);
    if (!img.ok) throw new Error(`Couldn't load that image (${img.status})`);
    const blob = await img.blob();
    const form = new FormData();
    form.append('avatar', new File([blob], 'avatar.png', { type: blob.type || 'image/png' }));
    form.append('avatar_url', char.avatar);
    // SillyTavern keeps the card data and only replaces the picture
    const res = await fetch('/api/characters/edit-avatar', { method: 'POST', headers: c.getRequestHeaders({ omitContentType: true }), body: form });
    if (!res.ok) throw new Error(`SillyTavern didn't accept the new avatar (${res.status})`);
    rd.currentPortrait = uri;
    await saveRisuData(rd, characterId);
    await refreshAvatarImages(char.avatar);
}

/** Avatars are cached by the browser: reload every picture of this character. */
async function refreshAvatarImages(avatar) {
    const stamp = Date.now();
    const urls = new Set();
    for (const img of document.querySelectorAll('img')) {
        const src = img.getAttribute('src') ?? '';
        if (!src.includes(encodeURIComponent(avatar)) && !src.includes(avatar)) continue;
        const clean = src.replace(/([?&])_risu=\d+/, '').replace(/[?&]$/, '');
        urls.add(clean);
        img.src = `${clean}${clean.includes('?') ? '&' : '?'}_risu=${stamp}`;
    }
    // refresh the browser's cached copies too, so new messages show the new one
    await Promise.all([...urls, `/characters/${encodeURIComponent(avatar)}`].map(u => fetch(u, { cache: 'reload' }).catch(() => { })));
    try { await ctx().getCharacters?.(); } catch { }
}

export async function openPortraits() {
    const c = ctx();
    const char = getCurrentSTCharacter();
    const rd = getRisuData(char);
    if (!char || !rd) { globalThis.toastr?.info('Open a chat with a RisuAI bot first.'); return; }
    const wrap = document.createElement('div');
    wrap.className = 'risu-portraits';
    const draw = () => {
        const now = getRisuData(c.characters[c.characterId]) ?? rd;
        let list = portraitsOf(now);
        const cur = now.currentPortrait;
        if (!list.some(a => !a.main)) {
            wrap.innerHTML = `<h3>Portraits · ${esc(char.name)}</h3><p>This bot has only one avatar image.</p>
<small>Bots made in RisuAI can come with several (as extra "icon" images in a .charx).</small>`;
            return;
        }
        // not switched yet: the original is simply the current avatar
        if (!list.some(a => a.main)) list = [{ type: 'icon', name: 'original', uri: `/characters/${encodeURIComponent(char.avatar)}`, main: true }, ...list];
        wrap.innerHTML = `<h3>Portraits · ${esc(char.name)}</h3><p>Tap an image to make it the avatar. The original is kept, so you can switch back.</p>
<div class="risu-portrait-grid">${list.map(a => {
            const isCur = cur ? cur === a.uri : a.main;
            return `<div class="risu-portrait${isCur ? ' risu-portrait-cur' : ''}" data-uri="${esc(a.uri)}" tabindex="0" title="${esc(a.main ? 'Original' : a.name)}">
  <img src="${esc(a.uri)}" alt="" loading="lazy"><span>${esc(a.main ? 'Original' : a.name || 'image')}${isCur ? ' · current' : ''}</span></div>`;
        }).join('')}</div>`;
    };
    draw();
    wrap.addEventListener('click', async (e) => {
        const tile = e.target.closest('.risu-portrait');
        if (!tile || tile.classList.contains('risu-portrait-busy') || tile.classList.contains('risu-portrait-cur')) return;
        tile.classList.add('risu-portrait-busy');
        try {
            await setPortrait(tile.dataset.uri);
            globalThis.toastr?.success('Avatar changed.', 'RisuAI');
        } catch (err) {
            globalThis.toastr?.error(err.message ?? String(err), 'RisuAI portraits');
        }
        draw();
    });
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close', allowVerticalScrolling: true });
}
