// RisuAI data editor: everything a RisuAI card (or module) carries, viewable
// and editable from SillyTavern.

import { getCurrentSTCharacter, getRisuData, saveRisuData, markDirty } from './bridge.js';
import { getSettings, saveSettings, getModuleById } from './settings.js';
import { uploadAsset, sniffExt } from './assets.js';
import { rerenderAllSoon, renderBackground, refreshAssetCache } from './render.js';
import { resetScriptCache } from '../risu/scripts.js';
import { copyText } from '../lib/crypto.js';

const ctx = () => SillyTavern.getContext();
const IMG = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg'];
const AUD = ['mp3', 'ogg', 'wav', 'flac', 'm4a', 'aac', 'opus'];
const VID = ['mp4', 'webm', 'avi', 'm4v', 'mov'];

/* ------------------------------------------------------------------ */
/* Model: one shape for characters and modules                         */
/* ------------------------------------------------------------------ */
function charToModel(char) {
    const rd = structuredClone(getRisuData(char) ?? {});
    return {
        kind: 'character', title: char.name, raw: rd,
        assets: rd.assets ?? [], emotions: rd.emotions ?? [], ccAssets: rd.ccAssets ?? [],
        regex: rd.regex ?? [], triggers: rd.triggers ?? [], lorebook: rd.lorebook ?? [],
        loreSettings: rd.loreSettings ?? {}, backgroundHTML: rd.backgroundHTML ?? '',
        defaultVariables: rd.defaultVariables ?? '', toggles: rd.toggles ?? '',
        lowLevelAccess: !!rd.lowLevelAccess, lowLevelAccessApproved: !!rd.lowLevelAccessApproved,
    };
}
function modelToChar(m) {
    return {
        ...m.raw, assets: m.assets, emotions: m.emotions, ccAssets: m.ccAssets, regex: m.regex, triggers: m.triggers,
        lorebook: m.lorebook, loreSettings: m.loreSettings, backgroundHTML: m.backgroundHTML,
        defaultVariables: m.defaultVariables, toggles: m.toggles, lowLevelAccess: m.lowLevelAccess,
        lowLevelAccessApproved: m.lowLevelAccessApproved,
    };
}
function moduleToModel(mod) {
    const raw = structuredClone(mod);
    return {
        kind: 'module', title: raw.name, raw,
        assets: raw.assets ?? [], emotions: [], ccAssets: [], regex: raw.regex ?? [], triggers: raw.trigger ?? [],
        lorebook: raw.lorebook ?? [], loreSettings: null, backgroundHTML: raw.backgroundEmbedding ?? '',
        defaultVariables: null, toggles: raw.customModuleToggle ?? '',
        lowLevelAccess: !!raw.lowLevelAccess, lowLevelAccessApproved: !!raw.lowLevelAccess,
    };
}
function modelToModule(m) {
    return {
        ...m.raw, assets: m.assets, regex: m.regex, trigger: m.triggers, lorebook: m.lorebook,
        backgroundEmbedding: m.backgroundHTML, customModuleToggle: m.toggles,
        lowLevelAccess: m.lowLevelAccessApproved,
    };
}

/* ------------------------------------------------------------------ */
/* DOM helpers                                                         */
/* ------------------------------------------------------------------ */
function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else if (k === 'style') e.style.cssText = v;
        else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined) e.append(kid instanceof Node ? kid : String(kid));
    return e;
}
const btn = (label, icon, onclick, title) => el('div', { class: 'menu_button menu_button_icon', title, onclick }, icon ? el('i', { class: 'fa-solid ' + icon }) : null, label ? el('span', { text: label }) : null);

/** Input bound to obj[key]. */
function bind(obj, key, { type = 'text', rows = 3, label, options, mono, placeholder, onchange } = {}) {
    let input;
    const set = (v) => { obj[key] = v; onchange?.(v); state.dirty = true; };
    if (type === 'textarea') {
        input = el('textarea', { class: 'text_pole' + (mono ? ' risu-mono' : ''), rows, placeholder, spellcheck: mono ? 'false' : null });
        input.value = obj[key] ?? '';
        input.addEventListener('input', () => set(input.value));
    } else if (type === 'checkbox') {
        input = el('input', { type: 'checkbox' });
        input.checked = !!obj[key];
        input.addEventListener('change', () => set(input.checked));
        return el('label', { class: 'checkbox_label' }, input, el('span', { text: label }));
    } else if (type === 'select') {
        input = el('select', { class: 'text_pole' }, options.map(o => el('option', { value: o[0], text: o[1] })));
        input.value = obj[key] ?? options[0][0];
        input.addEventListener('change', () => set(input.value));
    } else if (type === 'number') {
        input = el('input', { type: 'number', class: 'text_pole', placeholder });
        input.value = obj[key] ?? '';
        input.addEventListener('input', () => set(input.value === '' ? undefined : Number(input.value)));
    } else {
        input = el('input', { type: 'text', class: 'text_pole' + (mono ? ' risu-mono' : ''), placeholder });
        input.value = obj[key] ?? '';
        input.addEventListener('input', () => set(input.value));
    }
    return label ? el('label', { class: 'risu-ed-field' }, el('span', { text: label }), input) : input;
}

function copy(text) {
    copyText(text).then((ok) => ok && globalThis.toastr?.info(`Copied ${text}`, '', { timeOut: 1500 }));
}

const state = { dirty: false, errors: new Set() };

/* ------------------------------------------------------------------ */
/* Sections                                                            */
/* ------------------------------------------------------------------ */
function overviewTab(m) {
    const r = m.raw;
    const count = (a) => (Array.isArray(a) ? a.length : 0);
    const lua = m.triggers.filter(t => t?.effect?.[0]?.type === 'triggerlua').length;
    const rows = [
        ['Type', m.kind === 'module' ? 'RisuAI module' : `RisuAI character (imported from ${r.importedFrom ?? '?'})`],
        r.importedAt ? ['Imported', new Date(r.importedAt).toLocaleString()] : null,
        ['Assets', `${count(m.assets)} additional, ${count(m.emotions)} emotions, ${count(m.ccAssets)} other`],
        ['Regex scripts', count(m.regex)],
        ['Triggers', `${count(m.triggers)} (${lua} Lua)`],
        ['Lorebook entries', count(m.lorebook)],
        ['Background embedding', m.backgroundHTML ? `${m.backgroundHTML.length} characters` : 'none'],
        ['Toggles', m.toggles ? m.toggles.split('\n').filter(Boolean).length + ' lines' : 'none'],
        r.license ? ['License', r.license] : null,
        r.moduleNamespace || r.namespace ? ['Module namespace', r.moduleNamespace || r.namespace] : null,
    ].filter(Boolean);
    const box = el('div', { class: 'risu-ed-section' },
        el('table', { class: 'risu-var-table' }, rows.map(([k, v]) => el('tr', {}, el('td', { text: k }), el('td', { text: String(v) })))));
    if (m.lowLevelAccess || m.kind === 'module') {
        box.append(el('h4', { text: 'Permissions' }),
            bind(m, 'lowLevelAccessApproved', { type: 'checkbox', label: 'Allow low-level access (network requests, direct LLM calls, image generation from scripts)' }));
    }
    if (m.kind === 'module') {
        box.append(el('h4', { text: 'Module' }), bind(m.raw, 'name', { label: 'Name' }), bind(m.raw, 'description', { label: 'Description', type: 'textarea', rows: 2 }),
            bind(m.raw, 'namespace', { label: 'Namespace' }));
    } else {
        box.append(el('h4', { text: 'Other RisuAI settings' }),
            bind(r, 'viewScreen', { label: 'View screen', type: 'select', options: [['none', 'None'], ['emotion', 'Emotion images'], ['imggen', 'Image generation']] }),
            bind(r, 'additionalText', { label: 'Additional text', type: 'textarea', rows: 2 }),
            bind(r, 'utilityBot', { type: 'checkbox', label: 'Utility bot' }),
            bind(r, 'lorePlus', { type: 'checkbox', label: 'Lorebook plus' }),
            bind(r, 'hideChatIcon', { type: 'checkbox', label: 'Hide chat icon' }));
    }
    return box;
}

/* Card text fields: written through SillyTavern's own character form so its
   autosave persists them (and the open form never saves stale copies). */
const CARD_FIELDS = [
    ['description', 'Description', '#description_textarea', 10],
    ['personality', 'Personality', '#personality_textarea', 3],
    ['scenario', 'Scenario', '#scenario_pole', 3],
    ['first_mes', 'First message', '#firstmessage_textarea', 8],
    ['mes_example', 'Example messages', '#mes_example_textarea', 6],
    ['system_prompt', 'System prompt', '#system_prompt_textarea', 4],
    ['post_history_instructions', 'Post-history instructions (RisuAI global note)', '#post_history_instructions_textarea', 4],
    ['creator_notes', 'Creator notes', '#creator_notes_textarea', 3],
    ['depth_prompt', 'Depth prompt', '#depth_prompt_prompt', 3],
];

function readCard(char) {
    const d = char?.data ?? {};
    const card = {};
    for (const [k] of CARD_FIELDS) {
        if (k === 'depth_prompt') card[k] = d.extensions?.depth_prompt?.prompt ?? '';
        else card[k] = char?.[k] ?? d[k] ?? '';
    }
    card.depth_prompt_depth = d.extensions?.depth_prompt?.depth ?? 4;
    card.alternate_greetings = [...(d.alternate_greetings ?? [])];
    return card;
}

function cardTab(m) {
    const card = m.card;
    const root = el('div', { class: 'risu-ed-section' },
        el('p', { class: 'risu-ed-note', text: 'The normal SillyTavern card fields. Changes are saved through SillyTavern\'s character panel; RisuAI scripts read them live. The post-history instructions only replace your preset\'s version when "Prefer Char. Instructions" is on.' }));
    const mark = () => { state.cardDirty = true; };
    for (const [k, label, , rows] of CARD_FIELDS) {
        root.append(bind(card, k, { label, type: 'textarea', rows, onchange: mark }));
        if (k === 'depth_prompt') root.append(bind(card, 'depth_prompt_depth', { label: 'Depth prompt depth', type: 'number', onchange: mark }));
    }
    const list = el('div');
    const render = () => {
        list.innerHTML = '';
        card.alternate_greetings.forEach((g, i) => {
            list.append(el('div', { class: 'risu-ed-item risu-ed-body' },
                el('div', { class: 'risu-ed-row' }, el('b', { text: `Alternate greeting ${i + 1}` }), el('span', { style: 'flex:1' }),
                    btn('', 'fa-trash-can', () => { card.alternate_greetings.splice(i, 1); mark(); state.dirty = true; render(); }, 'Delete')),
                bind(card.alternate_greetings, i, { type: 'textarea', rows: 6, onchange: mark })));
        });
    };
    render();
    root.append(el('h4', { text: 'Alternate greetings' }), list,
        btn('Add greeting', 'fa-plus', () => { card.alternate_greetings.push(''); mark(); state.dirty = true; render(); }));
    return root;
}

async function saveCard(m, characterId) {
    const c = ctx();
    const char = c.characters[characterId];
    if (!char) return;
    const card = m.card;
    const before = readCard(char);
    const $ = globalThis.jQuery;
    const isCurrent = Number(characterId) === Number(c.characterId);
    let touched = null;
    const fallback = {};
    for (const [k, , sel] of CARD_FIELDS) {
        if (card[k] === before[k]) continue;
        // keep the in-memory character in sync for the bridge
        char.data ??= {};
        if (k === 'depth_prompt') {
            char.data.extensions ??= {};
            char.data.extensions.depth_prompt = { ...(char.data.extensions.depth_prompt ?? { role: 'system' }), prompt: card[k], depth: Number(card.depth_prompt_depth) || 0 };
        } else {
            char[k] = card[k];
            char.data[k] = card[k];
        }
        const field = isCurrent && $ ? $(sel) : null;
        if (field?.length) { field.val(card[k]); touched = field; }
        else if (k !== 'depth_prompt') fallback[k] = card[k];
    }
    if (card.depth_prompt_depth !== before.depth_prompt_depth) {
        const f = isCurrent && $ ? $('#depth_prompt_depth') : null;
        if (f?.length) { f.val(card.depth_prompt_depth); touched = f; }
    }
    const greetingsChanged = JSON.stringify(card.alternate_greetings) !== JSON.stringify(before.alternate_greetings);
    if (greetingsChanged) {
        char.data.alternate_greetings = [...card.alternate_greetings];
        if (!touched && isCurrent && $?.('#description_textarea').length) touched = $('#description_textarea');
        if (!touched) fallback.alternate_greetings = card.alternate_greetings;
    }
    // One input event schedules SillyTavern's own save of the whole form.
    if (touched) touched.trigger('input');
    if (Object.keys(fallback).length) {
        const { mergeAttributes } = await import('./bridge.js');
        const data = { ...fallback };
        const top = {};
        for (const k of ['description', 'personality', 'scenario', 'first_mes', 'mes_example']) if (k in fallback) top[k] = fallback[k];
        await mergeAttributes(char.avatar, { ...top, data });
    }
}

function assetPreview(url, ext) {
    const e = String(ext || url.split('.').pop() || '').toLowerCase();
    if (IMG.includes(e)) return el('img', { src: url, loading: 'lazy', class: 'risu-ed-thumb' });
    if (AUD.includes(e)) return el('audio', { src: url, controls: true, preload: 'none', class: 'risu-ed-audio' });
    if (VID.includes(e)) return el('video', { src: url, controls: true, muted: true, preload: 'metadata', class: 'risu-ed-thumb' });
    return el('a', { href: url, target: '_blank', class: 'risu-ed-file', text: e ? `.${e} file` : 'file' });
}

function pickFiles(multiple, cb) {
    const input = el('input', { type: 'file', style: 'display:none' });
    input.multiple = multiple;
    document.body.append(input);
    input.addEventListener('change', async () => { const f = [...input.files]; input.remove(); await cb(f); });
    input.click();
}

function assetsTab(m) {
    const root = el('div', { class: 'risu-ed-section' });
    const filter = el('input', { type: 'search', class: 'text_pole', placeholder: 'Filter by name…' });
    root.append(el('p', { class: 'risu-ed-note', text: 'Use assets in messages, regex and HTML with {{img::name}}, {{raw::name}} (URL only), {{asset::name}}, {{audio::name}}, {{bgm::name}}, {{video::name}} or {{emotion::name}}. Removing an asset only removes the reference; the file stays in user/files.' }), filter);
    const groups = [
        { title: 'Additional assets', list: m.assets, tag: 'img', make: (name, url, ext) => [name, url, ext] },
        { title: 'Emotion images', list: m.emotions, tag: 'emotion', make: (name, url) => [name, url] },
    ];
    if (m.kind === 'module') groups.pop();
    const body = el('div');
    root.append(body);
    const render = () => {
        body.innerHTML = '';
        const q = filter.value.toLowerCase();
        for (const g of groups) {
            const grid = el('div', { class: 'risu-ed-grid' });
            g.list.forEach((a, i) => {
                if (q && !String(a[0]).toLowerCase().includes(q)) return;
                const ext = a[2] || String(a[1]).split('.').pop();
                const name = el('input', { type: 'text', class: 'text_pole' });
                name.value = a[0];
                name.addEventListener('input', () => { a[0] = name.value; state.dirty = true; });
                grid.append(el('div', { class: 'risu-ed-card' },
                    assetPreview(a[1], ext), name,
                    el('div', { class: 'risu-ed-row' },
                        btn('', 'fa-copy', () => copy(`{{${g.tag === 'img' && (AUD.includes(ext) || VID.includes(ext)) ? (AUD.includes(ext) ? 'audio' : 'video') : g.tag}::${a[0]}}}`), 'Copy CBS tag'),
                        btn('', 'fa-link', () => copy(a[1]), 'Copy URL'),
                        btn('', 'fa-file-arrow-up', () => pickFiles(false, async ([f]) => {
                            if (!f) return;
                            const bytes = new Uint8Array(await f.arrayBuffer());
                            a[1] = await uploadAsset(bytes, f.name.split('.').pop());
                            if (g.list === m.assets) a[2] = sniffExt(bytes, f.name.split('.').pop());
                            state.dirty = true; render();
                        }), 'Replace file'),
                        btn('', 'fa-trash-can', () => { g.list.splice(i, 1); state.dirty = true; render(); }, 'Remove'))));
            });
            body.append(el('h4', { text: `${g.title} (${g.list.length})` }),
                btn('Add files', 'fa-plus', () => pickFiles(true, async (files) => {
                    for (const f of files) {
                        const bytes = new Uint8Array(await f.arrayBuffer());
                        const ext = sniffExt(bytes, f.name.split('.').pop());
                        const url = await uploadAsset(bytes, ext);
                        g.list.push(g.make(f.name.replace(/\.[^.]+$/, ''), url, ext));
                    }
                    state.dirty = true; render();
                })), grid);
        }
        if (m.ccAssets?.length) {
            body.append(el('h4', { text: `Other card assets (${m.ccAssets.length})` }),
                el('div', { class: 'risu-ed-grid' }, m.ccAssets.map(a => el('div', { class: 'risu-ed-card' }, assetPreview(a.uri, a.ext), el('small', { text: `${a.type}: ${a.name}` })))));
        }
    };
    filter.addEventListener('input', render);
    render();
    return root;
}

function backgroundTab(m) {
    return el('div', { class: 'risu-ed-section' },
        el('p', { class: 'risu-ed-note', text: 'HTML drawn behind the chat. <style> blocks here style every message (selectors are scoped to messages automatically). CBS and asset tags work.' }),
        bind(m, 'backgroundHTML', { type: 'textarea', rows: 22, mono: true }));
}

function variablesTab(m) {
    const root = el('div', { class: 'risu-ed-section' });
    if (m.defaultVariables !== null) {
        root.append(el('h4', { text: 'Default variables' }),
            el('p', { class: 'risu-ed-note', text: 'One key=value per line. Used when a chat hasn\'t set the variable yet.' }),
            bind(m, 'defaultVariables', { type: 'textarea', rows: 6, mono: true }));
    }
    const meta = ctx().chatMetadata ?? {};
    const st = (state.chatVars = structuredClone(meta.risu_scriptstate ?? {}));
    const table = el('table', { class: 'risu-var-table' });
    const render = () => {
        table.innerHTML = '';
        table.append(el('tr', {}, el('th', { text: 'Variable' }), el('th', { text: 'Value (this chat)' }), el('th')));
        Object.keys(st).filter(k => k.startsWith('$')).sort().forEach(k => {
            const v = el('input', { type: 'text', class: 'text_pole risu-mono' });
            v.value = st[k];
            v.addEventListener('input', () => { st[k] = v.value; state.chatVarsDirty = true; });
            table.append(el('tr', {}, el('td', { text: k.slice(1) }), el('td', {}, v),
                el('td', {}, btn('', 'fa-trash-can', () => { delete st[k]; state.chatVarsDirty = true; render(); }, 'Delete'))));
        });
    };
    render();
    const newKey = el('input', { type: 'text', class: 'text_pole', placeholder: 'new variable name' });
    root.append(el('h4', { text: 'Current chat variables' }), table,
        el('div', { class: 'risu-ed-row' }, newKey, btn('Add', 'fa-plus', () => {
            const k = newKey.value.trim(); if (!k) return;
            st['$' + k] ??= ''; state.chatVarsDirty = true; newKey.value = ''; render();
        })));
    return root;
}

function togglesTab(m) {
    return el('div', { class: 'risu-ed-section' },
        el('p', { class: 'risu-ed-note', text: 'One toggle per line: key=Label (checkbox), key=Label=select=A,B,C, key=Label=text, key=Label=textarea, =Group name=group, ==groupEnd, ==divider, =Caption text=caption. Scripts read them as {{getglobalvar::toggle_key}} or {{#when::key::tis::1}}.' }),
        bind(m, 'toggles', { type: 'textarea', rows: 14, mono: true }));
}

/** Searchable list of collapsible items. */
function listEditor({ items, summary, renderItem, makeNew, newLabel, search }) {
    const root = el('div', { class: 'risu-ed-section' });
    const filter = el('input', { type: 'search', class: 'text_pole', placeholder: 'Search…' });
    const list = el('div');
    const render = () => {
        list.innerHTML = '';
        const q = filter.value.toLowerCase();
        items.forEach((it, i) => {
            if (q && !search(it).toLowerCase().includes(q)) return;
            const det = el('details', { class: 'risu-ed-item' });
            const sum = el('summary', {}, el('span', { class: 'risu-ed-sum', text: summary(it, i) }),
                el('span', { class: 'risu-ed-tools' },
                    btn('', 'fa-arrow-up', (e) => { e.preventDefault(); if (i > 0) { [items[i - 1], items[i]] = [items[i], items[i - 1]]; state.dirty = true; render(); } }, 'Move up'),
                    btn('', 'fa-arrow-down', (e) => { e.preventDefault(); if (i < items.length - 1) { [items[i + 1], items[i]] = [items[i], items[i + 1]]; state.dirty = true; render(); } }, 'Move down'),
                    btn('', 'fa-clone', (e) => { e.preventDefault(); items.splice(i + 1, 0, structuredClone(it)); state.dirty = true; render(); }, 'Duplicate'),
                    btn('', 'fa-trash-can', (e) => { e.preventDefault(); items.splice(i, 1); state.dirty = true; render(); }, 'Delete')));
            det.append(sum);
            let built = false;
            det.addEventListener('toggle', () => {
                if (det.open && !built) { built = true; det.append(renderItem(it, () => { sum.firstChild.textContent = summary(it, i); })); }
            });
            list.append(det);
        });
    };
    filter.addEventListener('input', render);
    root.append(el('div', { class: 'risu-ed-row' }, filter, ...newLabel.map(([label, f]) => btn(label, 'fa-plus', () => { items.push(f()); state.dirty = true; filter.value = ''; render(); list.lastElementChild?.setAttribute('open', ''); }))), list);
    render();
    return root;
}

const REGEX_TYPES = [['editinput', 'Modify input (your message)'], ['editoutput', 'Modify output (AI reply, stored)'], ['editprocess', 'Modify request (prompt only)'], ['editdisplay', 'Modify display (screen only)']];

function regexTab(m) {
    return listEditor({
        items: m.regex,
        search: (r) => `${r.comment} ${r.in} ${r.out}`,
        summary: (r) => `${r.comment || '(no name)'} — ${REGEX_TYPES.find(t => t[0] === r.type)?.[1] ?? r.type}`,
        newLabel: [['New regex', () => ({ comment: 'New script', in: '', out: '', type: 'editdisplay', ableFlag: false, flag: 'g' })]],
        renderItem: (r, refresh) => el('div', { class: 'risu-ed-body' },
            bind(r, 'comment', { label: 'Name', onchange: refresh }),
            bind(r, 'type', { label: 'Type', type: 'select', options: REGEX_TYPES, onchange: refresh }),
            bind(r, 'in', { label: 'Find (regular expression)', type: 'textarea', rows: 2, mono: true }),
            bind(r, 'out', { label: 'Replace with (supports $1, CBS, @@emo, @@move_top…)', type: 'textarea', rows: 4, mono: true }),
            bind(r, 'ableFlag', { type: 'checkbox', label: 'Custom flags' }),
            bind(r, 'flag', { label: 'Flags (e.g. g, gi, g<order 5>, <cbs>, <move_top>)', mono: true })),
    });
}

function loreTab(m) {
    const root = el('div');
    if (m.loreSettings) {
        root.append(el('div', { class: 'risu-ed-section risu-ed-row risu-ed-wrap' },
            bind(m.loreSettings, 'scanDepth', { label: 'Scan depth', type: 'number', placeholder: `empty = extension setting (${getSettings().loreBookDepth ?? 5})` }),
            bind(m.loreSettings, 'tokenBudget', { label: 'Token budget', type: 'number', placeholder: `empty = extension setting (${(getSettings().loreBookToken ?? 800) === 0 ? 'no limit' : getSettings().loreBookToken ?? 800})` }),
            bind(m.loreSettings, 'recursiveScanning', { type: 'checkbox', label: 'Recursive scanning' }),
            bind(m.loreSettings, 'fullWordMatching', { type: 'checkbox', label: 'Full word matching' })));
    }
    root.append(el('p', { class: 'risu-ed-note', text: 'Decorators go at the top of the content, one per line: @@depth 2, @@role user, @@position pt_name, @@probability 50, @@activate_only_after 3, @@exclude_keys word, @@dont_activate, @@activate …' }));
    root.append(listEditor({
        items: m.lorebook,
        search: (l) => `${l.comment} ${l.key} ${l.content}`,
        summary: (l) => `${l.mode === 'folder' ? '📁 ' : ''}${l.comment || '(no name)'}${l.alwaysActive ? ' · always' : l.key ? ' · ' + String(l.key).slice(0, 60) : ''}`,
        newLabel: [['New entry', () => ({ key: '', secondkey: '', insertorder: 100, comment: 'New entry', content: '', mode: 'normal', alwaysActive: false, selective: false, useRegex: false })]],
        renderItem: (l, refresh) => el('div', { class: 'risu-ed-body' },
            bind(l, 'comment', { label: 'Name', onchange: refresh }),
            bind(l, 'key', { label: 'Keys (comma separated)', onchange: refresh }),
            bind(l, 'selective', { type: 'checkbox', label: 'Also require secondary keys' }),
            bind(l, 'secondkey', { label: 'Secondary keys' }),
            bind(l, 'content', { label: 'Content', type: 'textarea', rows: 10 }),
            el('div', { class: 'risu-ed-row risu-ed-wrap' },
                bind(l, 'insertorder', { label: 'Insertion order', type: 'number' }),
                bind(l, 'mode', { label: 'Mode', type: 'select', options: [['normal', 'Normal'], ['constant', 'Constant'], ['multiple', 'Multiple keys'], ['child', 'Child'], ['folder', 'Folder']] }),
                bind(l, 'folder', { label: 'Folder id' })),
            bind(l, 'alwaysActive', { type: 'checkbox', label: 'Always active', onchange: refresh }),
            bind(l, 'useRegex', { type: 'checkbox', label: 'Keys are regular expressions (/pattern/flags)' })),
    }));
    return root;
}

const TRIGGER_TYPES = [['start', 'Request (start)'], ['input', 'Input (on send)'], ['output', 'Output (after reply)'], ['manual', 'Manual (button / call)'], ['display', 'Display'], ['request', 'Request (API)']];

function triggersTab(m) {
    return el('div', {},
        el('p', { class: 'risu-ed-note', text: 'Lua triggers run every mode (functions onInput, onOutput, onStart, onButtonClick, listenEdit…). Other triggers run for their type; manual triggers run from risu-trigger buttons by name. Effects are shown as JSON.' }),
        listEditor({
            items: m.triggers,
            search: (t) => `${t.comment} ${JSON.stringify(t.effect)}`,
            summary: (t) => {
                const lua = t?.effect?.[0]?.type === 'triggerlua';
                const v2 = t?.effect?.some?.(e => String(e.type).startsWith('v2'));
                return `${t.comment || '(no name)'} — ${lua ? 'Lua' : (TRIGGER_TYPES.find(x => x[0] === t.type)?.[1] ?? t.type) + (v2 ? ' · V2' : '') + ` · ${t.effect?.length ?? 0} effects`}`;
            },
            newLabel: [
                ['New Lua script', () => ({ comment: 'Lua', type: 'start', conditions: [], effect: [{ type: 'triggerlua', code: 'function onOutput(id)\n    -- runs after every AI reply\nend\n' }] })],
                ['New trigger', () => ({ comment: 'New trigger', type: 'output', conditions: [], effect: [] })],
            ],
            renderItem: (t, refresh) => {
                const body = el('div', { class: 'risu-ed-body' }, bind(t, 'comment', { label: 'Name (manual triggers are called by this name)', onchange: refresh }));
                const first = t.effect?.[0];
                if (first?.type === 'triggerlua' || first?.type === 'triggercode') {
                    body.append(el('label', { class: 'risu-ed-field' }, el('span', { text: first.type === 'triggerlua' ? 'Lua code' : 'Trigger code' }),
                        bind(first, 'code', { type: 'textarea', rows: 26, mono: true })));
                    const ta = body.querySelector('textarea');
                    ta.addEventListener('keydown', (e) => {
                        if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('    ', s, ta.selectionEnd, 'end'); ta.dispatchEvent(new Event('input')); }
                    });
                } else {
                    body.append(bind(t, 'type', { label: 'Runs on', type: 'select', options: TRIGGER_TYPES, onchange: refresh }));
                    const id = Symbol('trigger');
                    const json = el('textarea', { class: 'text_pole risu-mono', rows: 18, spellcheck: 'false' });
                    json.value = JSON.stringify({ conditions: t.conditions ?? [], effect: t.effect ?? [] }, null, 2);
                    const err = el('small', { class: 'risu-ed-error' });
                    json.addEventListener('input', () => {
                        try {
                            const v = JSON.parse(json.value);
                            if (!Array.isArray(v.effect)) throw new Error('"effect" must be an array');
                            t.conditions = Array.isArray(v.conditions) ? v.conditions : [];
                            t.effect = v.effect;
                            err.textContent = ''; state.errors.delete(id); json.classList.remove('risu-ed-invalid');
                            state.dirty = true; refresh();
                        } catch (e) {
                            err.textContent = 'Invalid JSON: ' + e.message; state.errors.add(id); json.classList.add('risu-ed-invalid');
                        }
                    });
                    body.append(el('label', { class: 'risu-ed-field' }, el('span', { text: 'Conditions and effects' }), json), err,
                        el('div', { class: 'risu-ed-note', text: 'Effects: ' + (t.effect ?? []).map(e => e.type).join(' → ') }));
                }
                return body;
            },
        }));
}

function rawTab(m, reopen) {
    const ta = el('textarea', { class: 'text_pole risu-mono', rows: 28, spellcheck: 'false' });
    const out = () => (m.kind === 'module' ? modelToModule(m) : modelToChar(m));
    ta.value = JSON.stringify(out(), null, 2);
    const err = el('small', { class: 'risu-ed-error' });
    return el('div', { class: 'risu-ed-section' },
        el('p', { class: 'risu-ed-note', text: 'Everything stored for this card, as JSON. Edit and press Apply to load it into the other tabs.' }),
        ta, err,
        el('div', { class: 'risu-ed-row' },
            btn('Apply JSON', 'fa-check', () => {
                try {
                    const v = JSON.parse(ta.value);
                    const next = m.kind === 'module' ? moduleToModel(v) : charToModel({ name: m.title, data: { extensions: { risu_st: v } } });
                    Object.assign(m, next);
                    state.dirty = true; err.textContent = '';
                    reopen();
                } catch (e) { err.textContent = 'Invalid JSON: ' + e.message; }
            }),
            btn('Copy', 'fa-copy', () => copyText(ta.value)),
            btn('Download', 'fa-download', () => {
                const a = el('a', { href: URL.createObjectURL(new Blob([ta.value], { type: 'application/json' })), download: `${m.title || 'risu'}-data.json` });
                a.click();
            })));
}

/* ------------------------------------------------------------------ */
/* Popup                                                               */
/* ------------------------------------------------------------------ */
function buildEditor(m, startTab = 'overview') {
    const tabs = [
        ['overview', 'Overview', 'fa-circle-info', () => overviewTab(m)],
        m.kind === 'character' ? ['card', 'Card', 'fa-id-card', () => cardTab(m)] : null,
        ['assets', 'Assets', 'fa-images', () => assetsTab(m)],
        ['background', 'Background', 'fa-panorama', () => backgroundTab(m)],
        ['variables', 'Variables', 'fa-table-list', () => variablesTab(m)],
        ['toggles', 'Toggles', 'fa-sliders', () => togglesTab(m)],
        ['regex', `Regex (${m.regex.length})`, 'fa-code', () => regexTab(m)],
        ['lorebook', `Lorebook (${m.lorebook.length})`, 'fa-book', () => loreTab(m)],
        ['triggers', `Triggers (${m.triggers.length})`, 'fa-bolt', () => triggersTab(m)],
        ['raw', 'Raw JSON', 'fa-file-code', null],
    ].filter(Boolean);
    if (m.kind === 'module') tabs.splice(tabs.findIndex(t => t[0] === 'variables'), 1);
    const wrap = el('div', { class: 'risu-editor' });
    const bar = el('div', { class: 'risu-ed-tabs' });
    const pane = el('div', { class: 'risu-ed-pane' });
    const cache = new Map();
    const show = (id) => {
        bar.querySelectorAll('.risu-ed-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === id));
        pane.innerHTML = '';
        const t = tabs.find(x => x[0] === id);
        // Raw JSON is always rebuilt so it reflects edits made in other tabs.
        if (id === 'raw') { pane.append(rawTab(m, () => { cache.clear(); show('overview'); })); return; }
        if (!cache.has(id)) cache.set(id, t[3]());
        pane.append(cache.get(id));
    };
    for (const [id, label, icon] of tabs) {
        bar.append(el('div', { class: 'risu-ed-tab menu_button', 'data-tab': id, onclick: () => show(id) }, el('i', { class: 'fa-solid ' + icon }), el('span', { text: label })));
    }
    wrap.append(el('h3', { text: `${m.kind === 'module' ? 'Module' : 'RisuAI data'}: ${m.title}` }), bar, pane);
    show(startTab);
    return wrap;
}

async function runEditor(m, save) {
    const c = ctx();
    state.dirty = false; state.errors = new Set(); state.chatVarsDirty = false; state.chatVars = null; state.cardDirty = false;
    const popup = new c.Popup(buildEditor(m), c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, okButton: 'Save', cancelButton: 'Close', allowEscapeClose: false,
        onClosing: async (p) => {
            if (p.result === c.POPUP_RESULT.AFFIRMATIVE) {
                if (state.errors.size) { globalThis.toastr?.error('Fix the invalid JSON in the Triggers tab first.', 'RisuAI editor'); return false; }
                return true;
            }
            if (!state.dirty && !state.chatVarsDirty && !state.cardDirty) return true;
            const r = await c.callGenericPopup('Discard your unsaved changes?', c.POPUP_TYPE.CONFIRM);
            return r === c.POPUP_RESULT.AFFIRMATIVE;
        },
    });
    const result = await popup.show();
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) return false;
    await save();
    resetScriptCache();
    markDirty();
    refreshAssetCache();
    rerenderAllSoon(30, { hard: true });
    await renderBackground();
    globalThis.toastr?.success('Saved', 'RisuAI editor');
    return true;
}

/** Opens the editor for the current character. */
export async function openCharacterEditor() {
    const c = ctx();
    const char = getCurrentSTCharacter();
    if (!char) { globalThis.toastr?.info('Open a character chat first.'); return; }
    const m = charToModel(char);
    m.card = readCard(char);
    const characterId = c.characterId;
    // a SillyTavern bot only gets RisuAI data if something RisuAI-only was changed in the editor
    const hadRisu = !!getRisuData(char);
    const baseline = JSON.stringify(modelToChar(charToModel(char)));
    return runEditor(m, async () => {
        const next = modelToChar(m);
        if (hadRisu || JSON.stringify(next) !== baseline) await saveRisuData(next, characterId);
        if (state.cardDirty) await saveCard(m, characterId);
        if (state.chatVarsDirty && state.chatVars) {
            const meta = c.chatMetadata;
            meta.risu_scriptstate = state.chatVars;
            meta.variables ??= {};
            meta.risu_var_mirror ??= {};
            for (const k of Object.keys(meta.variables)) {
                if (meta.risu_var_mirror[k] !== undefined && !(('$' + k) in state.chatVars)) { delete meta.variables[k]; delete meta.risu_var_mirror[k]; }
            }
            for (const [k, v] of Object.entries(state.chatVars)) {
                if (!k.startsWith('$')) continue;
                meta.variables[k.slice(1)] = v;
                meta.risu_var_mirror[k.slice(1)] = String(v);
            }
            c.saveMetadataDebounced();
        }
    });
}

/** Opens the editor for an imported module. */
export async function openModuleEditor(id) {
    const s = getSettings();
    const mod = getModuleById(id);
    if (!mod) return;
    const m = moduleToModel(mod);
    return runEditor(m, async () => {
        const idx = s.modules.findIndex(x => x.id === id);
        if (idx >= 0) s.modules[idx] = modelToModule(m);
        saveSettings();
    });
}

/* Exposed for tests */
/** Saves some card fields (description, first_mes, alternate_greetings…) of a character. */
export async function saveCardFields(characterId, changes) {
    const char = ctx().characters[characterId];
    if (!char) return;
    await saveCard({ card: { ...readCard(char), ...changes } }, characterId);
}

/** Card fields as the editor sees them. */
export function readCardFields(char) { return readCard(char); }

export const _internals = { charToModel, modelToChar, moduleToModel, modelToModule };
