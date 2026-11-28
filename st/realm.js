// RisuRealm browser: search, preview and one-click import of RisuAI bots.
//
// Uses the same endpoints as RisuAI's own client:
//   search     https://sv.risuai.xyz/realm/<query>
//   info       https://sv.risuai.xyz/hub/info/<id>
//   thumbnails https://sv.risuai.xyz/resource/<img>
//   download   https://realm.risuai.net/api/v1/download/dynamic/<id>  (CharX/PNG with assets)
// If the browser blocks a request (CORS), it falls back to SillyTavern's
// server: /api/content/importURL for downloads, /proxy/ for search.

import { importRisuFile } from './importer.js';
import { getSettings, saveSettings } from './settings.js';

const ctx = () => SillyTavern.getContext();
const HUB = 'https://sv.risuai.xyz';
const REALM = 'https://realm.risuai.net';
const SORTS = [['recommended', 'Recommended'], ['', 'Newest'], ['trending', 'Trending'], ['downloads', 'Most downloaded'], ['random', 'Random']];

class RealmError extends Error { }

async function hubFetch(path) {
    const url = HUB + path;
    try {
        const r = await fetch(url);
        if (r.ok) return r;
        throw new RealmError(`RisuRealm returned ${r.status}`);
    } catch (e) {
        if (e instanceof RealmError) throw e;
        // Blocked by CORS or unreachable from the browser: try SillyTavern's CORS proxy.
        let r;
        try { r = await fetch('/proxy/' + url); } catch { throw new RealmError('RisuRealm is unreachable.'); }
        if (r.ok) return r;
        const text = await r.text().catch(() => '');
        if (/CORS proxy is disabled/i.test(text) || r.status === 404) {
            throw new RealmError('Your browser blocked the RisuRealm search request. Turn on SillyTavern\'s CORS proxy (set enableCorsProxy: true in config.yaml, then restart SillyTavern) and try again.');
        }
        throw new RealmError(`RisuRealm returned ${r.status}`);
    }
}

export async function searchRealm({ search = '', page = 0, nsfw = false, sort = 'recommended' } = {}) {
    const q = `search==${search} __shared&&page==${page}&&nsfw==${nsfw}&&sort==${sort}&&web==other`;
    const r = await hubFetch('/realm/' + encodeURIComponent(q) + '?cache=30');
    const j = await r.json();
    return Array.isArray(j) ? j : (j.cards ?? []);
}

export const thumbUrl = (img) => (img ? `${HUB}/resource/${img}` : '');
export const pageUrl = (id) => `${REALM}/character/${id}`;

/** Downloads a RisuRealm bot as a File (CharX when available, else PNG with assets). */
export async function downloadRealm(id, name = 'realm') {
    const safe = String(name).replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'realm';
    // 1. Direct download (keeps CharX format, including module.risum)
    try {
        const r = await fetch(`${REALM}/api/v1/download/dynamic/${encodeURIComponent(id)}?cors=true`, { headers: { 'x-risu-api-version': '4' } });
        const type = r.headers.get('content-type') ?? '';
        if (r.ok && /zip|charx/.test(type)) return new File([await r.arrayBuffer()], `${safe}.charx`);
        if (r.ok && /png/.test(type)) return new File([await r.arrayBuffer()], `${safe}.png`);
    } catch { /* blocked by CORS; use the server below */ }
    // 2. Through SillyTavern's server (PNG card with embedded assets)
    const c = ctx();
    const r = await fetch('/api/content/importURL', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({ url: pageUrl(id) }),
    });
    if (!r.ok) throw new RealmError(`Download failed (${r.status}). The bot may have been removed or made private.`);
    return new File([await r.arrayBuffer()], `${safe}.png`);
}

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */
function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined) e.append(kid instanceof Node ? kid : String(kid));
    return e;
}

async function ensureTerms() {
    const s = getSettings();
    if (s.realmTermsAccepted) return true;
    const c = ctx();
    const r = await c.callGenericPopup(
        `<h3>RisuRealm</h3><p>Bots on RisuRealm are shared by their creators under their own licenses and RisuRealm's rules (see <a href="${REALM}/help" target="_blank" rel="noopener">realm.risuai.net/help</a>). Respect each bot's license, and don't re-upload or sell bots you don't own.</p><p>Downloaded bots can contain scripts; ones that ask for low-level access will still ask you first.</p>`,
        c.POPUP_TYPE.CONFIRM, '', { okButton: 'I understand', cancelButton: 'Cancel' });
    if (r !== c.POPUP_RESULT.AFFIRMATIVE) return false;
    s.realmTermsAccepted = true;
    saveSettings();
    return true;
}

export async function openRealmBrowser(initialQuery = '') {
    if (!(await ensureTerms())) return;
    const c = ctx();
    const s = getSettings();
    const st = { search: initialQuery, page: 0, sort: s.realmSort ?? 'recommended', nsfw: !!s.realmNsfw, seq: 0 };

    const input = el('input', { type: 'search', class: 'text_pole', placeholder: 'Search RisuRealm (try tag:romance)…' });
    input.value = st.search;
    const sortSel = el('select', { class: 'text_pole' }, SORTS.map(([v, l]) => el('option', { value: v, text: l })));
    sortSel.value = st.sort;
    const nsfw = el('input', { type: 'checkbox' });
    nsfw.checked = st.nsfw;
    const grid = el('div', { class: 'risu-realm-grid' });
    const status = el('div', { class: 'risu-realm-status' });
    const pageLabel = el('span', { class: 'risu-realm-page' });
    const prev = el('div', { class: 'menu_button', text: '‹ Prev' });
    const next = el('div', { class: 'menu_button', text: 'Next ›' });
    const detail = el('div', { class: 'risu-realm-detail', hidden: true });

    async function load() {
        const seq = ++st.seq;
        status.textContent = 'Loading…';
        grid.innerHTML = '';
        pageLabel.textContent = `Page ${st.page + 1}`;
        try {
            const cards = await searchRealm(st);
            if (seq !== st.seq) return;
            status.textContent = cards.length ? '' : 'No bots found.';
            for (const card of cards) grid.append(cardTile(card));
            next.classList.toggle('disabled', cards.length === 0);
        } catch (e) {
            if (seq !== st.seq) return;
            status.textContent = e.message;
        }
    }

    function badges(card) {
        return [card.hasAsset && '🖼 assets', card.hasEmotion && '😊 emotions', card.hasLore && '📖 lorebook', card.type === 'module' && '🧩 module']
            .filter(Boolean).map(t => el('span', { class: 'risu-realm-badge', text: t }));
    }

    function cardTile(card) {
        const tile = el('div', { class: 'risu-realm-card', title: card.name, onclick: () => showDetail(card) },
            el('img', { src: thumbUrl(card.img), loading: 'lazy', alt: '' }),
            el('div', { class: 'risu-realm-name', text: card.name }),
            el('div', { class: 'risu-realm-creator', text: card.authorname || card.creatorName || '' }),
            el('div', { class: 'risu-realm-tags' }, (card.tags ?? []).slice(0, 4).map(t => el('span', { text: t }))),
            el('div', {}, badges(card)));
        return tile;
    }

    function showDetail(card) {
        detail.hidden = false;
        detail.innerHTML = '';
        const dl = el('div', { class: 'menu_button menu_button_icon' }, el('i', { class: 'fa-solid fa-download' }), el('span', { text: 'Import' }));
        dl.addEventListener('click', async () => {
            if (dl.classList.contains('disabled')) return;
            dl.classList.add('disabled');
            dl.lastChild.textContent = 'Downloading…';
            try {
                const file = await downloadRealm(card.id, card.name);
                dl.lastChild.textContent = 'Importing…';
                await importRisuFile(file);
                dl.lastChild.textContent = 'Imported';
            } catch (e) {
                console.error('[RisuCompat] realm import failed', e);
                globalThis.toastr?.error(e.message ?? String(e), 'RisuRealm');
                dl.lastChild.textContent = 'Import';
                dl.classList.remove('disabled');
            }
        });
        detail.append(
            el('div', { class: 'risu-realm-detail-head' },
                el('img', { src: thumbUrl(card.img), alt: '' }),
                el('div', {},
                    el('h3', { text: card.name }),
                    el('div', { class: 'risu-realm-creator', text: [card.authorname || card.creatorName, card.license && `License: ${card.license}`, card.hot !== undefined && `🔥 ${card.hot}`].filter(Boolean).join(' · ') }),
                    el('div', { class: 'risu-realm-tags' }, (card.tags ?? []).map(t => el('span', { text: t, onclick: () => { input.value = `tag:${t}`; st.search = input.value; st.page = 0; load(); } }))),
                    el('div', {}, badges(card)),
                    el('div', { class: 'risu-realm-actions' }, dl,
                        el('a', { class: 'menu_button menu_button_icon', href: pageUrl(card.id), target: '_blank', rel: 'noopener' }, el('i', { class: 'fa-solid fa-up-right-from-square' }), el('span', { text: 'Open on RisuRealm' })),
                        el('div', { class: 'menu_button', text: 'Close', onclick: () => { detail.hidden = true; } })))),
            el('div', { class: 'risu-realm-desc', text: card.desc ?? '' }));
        detail.scrollIntoView({ block: 'nearest' });
    }

    const go = () => { st.search = input.value.trim(); st.page = 0; load(); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); go(); } });
    sortSel.addEventListener('change', () => { st.sort = sortSel.value; s.realmSort = st.sort; saveSettings(); st.page = 0; load(); });
    nsfw.addEventListener('change', () => { st.nsfw = nsfw.checked; s.realmNsfw = st.nsfw; saveSettings(); st.page = 0; load(); });
    prev.addEventListener('click', () => { if (st.page > 0) { st.page--; load(); } });
    next.addEventListener('click', () => { if (!next.classList.contains('disabled')) { st.page++; load(); } });

    const root = el('div', { class: 'risu-realm' },
        el('div', { class: 'risu-realm-bar' }, input,
            el('div', { class: 'menu_button menu_button_icon', onclick: go }, el('i', { class: 'fa-solid fa-magnifying-glass' })),
            sortSel,
            el('label', { class: 'checkbox_label' }, nsfw, el('span', { text: 'NSFW' }))),
        detail, status, grid,
        el('div', { class: 'risu-realm-pager' }, prev, pageLabel, next));
    load();
    await c.callGenericPopup(root, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'Close' });
}
