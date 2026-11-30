// Shim layer: provides the RisuAI internals (stores, database, utilities,
// alerts, model/request helpers) that the ported Risu modules import, backed
// by SillyTavern. The virtual Risu database itself is built by st/bridge.js.

const ST = () => globalThis.SillyTavern;
const ctx = () => ST().getContext();
const libs = () => ST().libs;

export const EXT_BASE = new URL('../', import.meta.url).href;
export { sha256Hex } from '../lib/crypto.js';
export const luaFileUrl = (name) => EXT_BASE + 'lua/' + name;

/* ------------------------------------------------------------------ */
/* Svelte-store compatible primitives                                 */
/* ------------------------------------------------------------------ */
export function writable(value) {
    const subs = new Set();
    return {
        get value() { return value; },
        set(v) { value = v; for (const f of subs) { try { f(value); } catch (e) { console.error(e); } } },
        update(fn) { this.set(fn(value)); },
        subscribe(f) { subs.add(f); f(value); return () => subs.delete(f); },
    };
}
export function get(store) { return store?.value; }

export const selectedCharID = writable(0);
export const selIdState = { selId: 0 };
export const CharEmotion = writable({});
export const ReloadGUIPointer = writable(0);
/** Timing totals for the performance report: label → { n, total, max }. */
export const perfStats = new Map();
export function perfAdd(label, ms) {
    globalThis.__risuWorkDone?.(label, ms);
    let e = perfStats.get(label);
    if (!e) perfStats.set(label, e = { n: 0, total: 0, max: 0 });
    e.n++; e.total += ms; if (ms > e.max) e.max = ms;
}
/** Bumped when something every render depends on changed (e.g. KaTeX finished loading). */
export const RenderEpoch = writable(0);
export const ReloadChatPointer = writable({});
export const CurrentTriggerIdStore = writable(null);
export const HideIconStore = writable(false);
export const moduleBackgroundEmbedding = writable('');
export const alertStore = writable({ type: 'none', msg: '' });

/** DBState.db is replaced by the bridge every time the ST state is re-synced. */
export const DBState = { db: null };

export const appVer = '2026.11-st';
export const isTauri = false;
export const isNodeServer = false;

/* ------------------------------------------------------------------ */
/* Database accessors                                                  */
/* ------------------------------------------------------------------ */
export const bridgeHooks = {
    /** called whenever Risu code replaces the current character object */
    onCharacterReplaced: () => { },
    onDatabaseReplaced: () => { },
};

export function getDatabase() { return DBState.db; }
export function setDatabase(db) { DBState.db = db; bridgeHooks.onDatabaseReplaced(db); }
export function getCurrentCharacter() { return DBState.db?.characters?.[get(selectedCharID)]; }
export function setCurrentCharacter(char) {
    if (!DBState.db) return;
    DBState.db.characters[get(selectedCharID)] = char;
    bridgeHooks.onCharacterReplaced(char);
}
export function getCurrentChat() {
    const char = getCurrentCharacter();
    return char?.chats?.[char.chatPage];
}
export function setCurrentChat(chat) {
    const char = getCurrentCharacter();
    if (char) char.chats[char.chatPage] = chat;
}

/* ------------------------------------------------------------------ */
/* Generic utilities used by Risu code                                 */
/* ------------------------------------------------------------------ */
export function safeStructuredClone(obj) {
    try { return structuredClone(obj); }
    catch { return JSON.parse(JSON.stringify(obj)); }
}
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const asBuffer = (x) => x;

export function v4() {
    return crypto.randomUUID ? crypto.randomUUID() : ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, c =>
        (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));
}

export function parseKeyValue(template) {
    try {
        if (!template) return [];
        const keyValue = [];
        for (const line of template.split('\n')) {
            const [key, value] = line.split('=');
            if (key && value) keyValue.push([key, value]);
        }
        return keyValue;
    } catch { return []; }
}

function sfc32(a, b, c, d) {
    return function () {
        a |= 0; b |= 0; c |= 0; d |= 0;
        let t = (a + b | 0) + d | 0;
        d = d + 1 | 0;
        a = b ^ b >>> 9;
        b = c + (c << 3) | 0;
        c = c << 21 | c >>> 11;
        c = c + t | 0;
        return (t >>> 0) / 4294967296;
    };
}
export function pickHashRand(cid, word) {
    let hashAddress = 5515;
    const rand = (w) => {
        for (let counter = 0; counter < w.length; counter++) {
            hashAddress = (hashAddress << 5) + hashAddress + w.charCodeAt(counter);
        }
        return hashAddress;
    };
    const randF = sfc32(rand(word), rand(word), rand(word), rand(word));
    const v = cid % 1000;
    for (let i = 0; i < v; i++) randF();
    return randF();
}

export async function replaceAsync(string, regexp, replacerFunction) {
    const replacements = await Promise.all(Array.from(string.matchAll(regexp), (match) => replacerFunction(...match)));
    let i = 0;
    return string.replace(regexp, () => replacements[i++]);
}

export function getUserName() { return DBState.db?.username ?? 'User'; }
export function getPersonaPrompt() { return DBState.db?.personaPrompt ?? ''; }
export function getUserIcon() { return DBState.db?.userIcon ?? ''; }
export function findCharacterbyId(id) {
    for (const char of DBState.db?.characters ?? []) {
        if (char.type !== 'group' && char.chaId === id) return char;
    }
    return { type: 'character', name: 'Unknown Character', chaId: '', customscript: [], triggerscript: [], globalLore: [], additionalAssets: [], emotionImages: [], chats: [{ message: [], localLore: [] }], chatPage: 0 };
}
export function checkPersonaBinded() { return null; }

export async function selectSingleFile(exts) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = exts.map(e => '.' + e).join(',');
        input.onchange = async () => {
            const f = input.files?.[0];
            if (!f) return resolve(null);
            resolve({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
        };
        input.click();
    });
}

export function downloadFile(name, data) {
    const blob = new Blob([data]);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const HEX_VAL = new Uint8Array(128);
for (let i = 0; i < 16; i++) { HEX_VAL['0123456789abcdef'.charCodeAt(i)] = i; HEX_VAL['0123456789ABCDEF'.charCodeAt(i)] = i; }
/* Minimal Node Buffer replacement covering what the ported code uses. */
export class Buffer extends Uint8Array {
    static from(src, enc) {
        if (typeof src === 'string') {
            if (enc === 'hex') {
                const out = new Buffer(src.length >> 1);
                for (let i = 0, j = 0; i < out.length; i++, j += 2) out[i] = (HEX_VAL[src.charCodeAt(j)] << 4) | HEX_VAL[src.charCodeAt(j + 1)];
                return out;
            }
            if (enc === 'base64') {
                const bin = atob(src.replace(/[^A-Za-z0-9+/=]/g, ''));
                const out = new Buffer(bin.length);
                for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
                return out;
            }
            const u = new TextEncoder().encode(src);
            const out = new Buffer(u.length); out.set(u); return out;
        }
        if (src instanceof ArrayBuffer) { const u = new Uint8Array(src); const out = new Buffer(u.length); out.set(u); return out; }
        if (ArrayBuffer.isView(src)) { const u = new Uint8Array(src.buffer, src.byteOffset, src.byteLength); const out = new Buffer(u.length); out.set(u); return out; }
        return new Buffer(0);
    }
    toString(enc = 'utf-8') {
        if (enc === 'hex') {
            // Used for every <style> block on every render: keep it fast.
            let s = '';
            for (let i = 0; i < this.length; i += 0x4000) {
                const end = Math.min(this.length, i + 0x4000);
                const parts = new Array(end - i);
                for (let k = i; k < end; k++) parts[k - i] = HEX_BYTE[this[k]];
                s += parts.join('');
            }
            return s;
        }
        if (enc === 'base64') {
            let s = '';
            for (let i = 0; i < this.length; i += 0x8000) s += String.fromCharCode.apply(null, this.subarray(i, i + 0x8000));
            return btoa(s);
        }
        return new TextDecoder().decode(this);
    }
}

/* ------------------------------------------------------------------ */
/* Language strings used by the parser                                 */
/* ------------------------------------------------------------------ */
export const language = new Proxy({
    cot: 'Thoughts',
    toolCalled: 'Tool {{tool}} called',
    error: 'Error',
    successExport: 'Exported',
    errors: { noData: 'No data' },
}, { get: (t, k) => (k in t ? t[k] : String(k)) });

/* ------------------------------------------------------------------ */
/* Alerts → SillyTavern popups / toasts                                */
/* ------------------------------------------------------------------ */
const toast = () => globalThis.toastr;
export function alertError(msg) {
    console.error('[RisuCompat]', msg);
    toast()?.error(String(msg?.message ?? msg), 'RisuAI');
}
export function alertNormal(msg) {
    const c = ctx();
    if (c?.callGenericPopup) c.callGenericPopup(escapeHtml(String(msg)).replace(/\n/g, '<br>'), c.POPUP_TYPE.TEXT);
    else toast()?.info(String(msg));
}
export const alertMd = alertNormal;
export function alertWait(msg) { toast()?.info(String(msg), 'RisuAI', { timeOut: 1500 }); }
export function alertClear() { }
export async function alertInput(msg, datalist, defaultValue) {
    const c = ctx();
    const res = await c.callGenericPopup(escapeHtml(String(msg)), c.POPUP_TYPE.INPUT, defaultValue ?? '');
    return typeof res === 'string' ? res : '';
}
export async function alertConfirm(msg) {
    const c = ctx();
    const res = await c.callGenericPopup(escapeHtml(String(msg)), c.POPUP_TYPE.CONFIRM);
    return res === c.POPUP_RESULT.AFFIRMATIVE;
}
/** RisuAI's choice popup: a stack of full-width buttons, one per option. */
export async function alertSelect(options, display) {
    const c = ctx();
    return new Promise((resolve) => {
        const wrap = document.createElement('div');
        wrap.className = 'risu-compat-select';
        if (display) {
            const d = document.createElement('div');
            d.className = 'risu-compat-select-display';
            d.textContent = display;
            wrap.append(d);
        }
        let popup;
        let chosen = false;
        options.forEach((opt, i) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'risu-compat-select-option';
            b.textContent = opt;
            b.addEventListener('click', () => { chosen = true; resolve(i.toString()); popup?.complete(c.POPUP_RESULT.AFFIRMATIVE); });
            wrap.append(b);
        });
        // Like RisuAI there are no extra buttons; Escape still closes it.
        popup = new c.Popup(wrap, c.POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: false, allowVerticalScrolling: true });
        popup.show().then(() => { if (!chosen) resolve(''); });
    });
}
function escapeHtml(s) {
    return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------------------------------------------ */
/* Files & assets                                                      */
/* ------------------------------------------------------------------ */
/** Risu stores asset ids; on SillyTavern every asset is already a URL. */
export async function getFileSrc(path) { return path ?? ''; }
export async function readImage(path) {
    if (!path) return null;
    const res = await fetch(path);
    return new Uint8Array(await res.arrayBuffer());
}
/** Lua request(): direct fetch, falling back to SillyTavern's CORS proxy (/proxy/, if enabled in config.yaml). */
export async function fetchNative(url, init) {
    try { return await fetch(url, init); }
    catch (e) {
        const r = await fetch('/proxy/' + url, init);
        if (r.status === 404) throw e;
        return r;
    }
}
export function aiWatermarkingLawApplies() { return false; }
export async function saveAsset(data) {
    const { uploadAsset } = await import('../st/assets.js');
    return uploadAsset(data, 'bin');
}

/* Inlay (generated image) storage, kept in the browser like Risu does. */
let inlayStore = null;
function inlays() {
    if (!inlayStore) inlayStore = libs().localforage.createInstance({ name: 'RisuCompatInlays' });
    return inlayStore;
}
export async function writeInlayImage(imgObj, arg = {}) {
    if (!imgObj.complete) await new Promise((r, j) => { imgObj.onload = r; imgObj.onerror = j; });
    const canvas = document.createElement('canvas');
    let w = imgObj.naturalWidth || imgObj.width, h = imgObj.naturalHeight || imgObj.height;
    const max = 1024 * 1024;
    if (w * h > max) { const s = Math.sqrt(max / (w * h)); w = Math.floor(w * s); h = Math.floor(h * s); }
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(imgObj, 0, 0, w, h);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    const id = arg.id ?? v4();
    await inlays().setItem(id, { name: arg.name ?? id, data: blob, ext: 'png', type: 'image', width: w, height: h });
    return id;
}
export async function getInlayAssetBlob(id) {
    const v = await inlays().getItem(id);
    return v ?? null;
}
export async function getInlayAsset(id) {
    const v = await inlays().getItem(id);
    if (!v) return null;
    const data = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(v.data); });
    return { ...v, data };
}

/* ------------------------------------------------------------------ */
/* Modules                                                             */
/* ------------------------------------------------------------------ */
export function getModules() { return DBState.db?.__activeModules ?? []; }
export function getModuleLorebooks() { return getModules().flatMap(m => m?.lorebook ?? []); }
export function getModuleAssets() { return getModules().flatMap(m => m?.assets ?? []); }
export function getModuleRegexScripts() { return getModules().flatMap(m => m?.regex ?? []); }
export function getModuleTriggers() {
    return getModules().flatMap(m => (m?.trigger ?? []).map(t => { t.lowLevelAccess = m.lowLevelAccess; return t; }));
}
export function getModuleToggles() {
    return getModules().map(m => m?.customModuleToggle ?? '').filter(Boolean).join('\n');
}

export const pluginV2 = {
    editinput: new Set(), editoutput: new Set(), editprocess: new Set(), editdisplay: new Set(),
};

/* ------------------------------------------------------------------ */
/* Model / tokenizer / requests                                        */
/* ------------------------------------------------------------------ */
export function getModelInfo(model) {
    const c = ctx();
    const name = (() => { try { return c.getChatCompletionModel?.() || c.mainApi || model; } catch { return model; } })() || 'unknown';
    const src = c.chatCompletionSettings?.chat_completion_source ?? '';
    const format = src === 'claude' ? 2 : src === 'makersuite' ? 5 : src === 'vertexai' ? 6 : src === 'mistralai' ? 4 : src === 'cohere' ? 8 : 0;
    return { id: name, name, shortName: name, internalID: name, format, provider: 4, tokenizer: 0, flags: format === 2 ? [4] : [] };
}

export async function tokenize(text) {
    try { return await ctx().getTokenCountAsync(String(text ?? '')); }
    catch { return Math.ceil(String(text ?? '').length / 4); }
}

/**
 * Risu's requestChatData. The main slot ('model') uses SillyTavern's current
 * connection; auxiliary slots can be routed to Connection Manager profiles.
 */
export async function requestChatData(arg, mode) {
    try {
        const prompt = (arg.formated ?? []).map(m => ({ role: m.role, content: m.content }));
        const stack = globalThis.__risuRunStack ?? [];
        const via = stack.at(-1) ?? 'a trigger';
        const { noteRequest, noteOutcome } = await import('../st/requestlog.js');
        // the start of what the script asks, so you can tell its requests apart
        const asked = String([...prompt].reverse().find(m => m.role === 'user')?.content ?? prompt.at(-1)?.content ?? '').replace(/\s+/g, ' ').trim();
        const entry = noteRequest('the bot\'s scripts', via, mode ?? 'model', asked.length > 90 ? asked.slice(0, 90) + '…' : asked);
        const { requestStarted } = await import('../st/requestpill.js');
        const { profileForMode } = await import('../st/auxmodels.js');
        const where = mode && mode !== 'model' ? (profileForMode(mode) ? `${mode} model` : `${mode}, main connection`) : 'main connection';
        const done = requestStarted(`${via} (${where})`);
        try {
            const { sendRisuRequest } = await import('../st/auxmodels.js');
            const result = await sendRisuRequest(prompt, mode ?? 'model', {
                onRetry: (n, of) => done.relabel?.(`${via} (${where}, retry ${n} of ${of})`),
                onFallback: () => done.relabel?.(`${via} (${mode}: aux model failed, main connection)`),
            });
            done(true);
            noteOutcome(entry, true);
            return { type: 'success', result: String(result ?? '') };
        } catch (e) {
            done(false, e?.message ?? e);
            noteOutcome(entry, false, e?.message ?? e);
            throw e;
        }
    } catch (e) {
        return { type: 'fail', result: String(e?.message ?? e) };
    }
}

/** Image generation through the Image Generation extension (/sd). */
export async function generateAIImage(prompt, char, neg, returnType) {
    try {
        const c = ctx();
        const res = await c.executeSlashCommandsWithOptions(`/sd quiet=true ${neg ? `negative="${String(neg).replace(/"/g, '\\"')}" ` : ''}${prompt}`, { handleParserErrors: false, handleExecutionErrors: false });
        const url = res?.pipe;
        if (!url) return false;
        return url;
    } catch (e) {
        console.warn('[RisuCompat] image generation failed', e);
        return false;
    }
}
export function isNAICharacterList(v) { return v === undefined || Array.isArray(v); }

/** Risu chat commands map closely onto STscript (/send, /sendas, /cut, /setvar ...). */
export async function processMultiCommand(command) {
    try {
        const c = ctx();
        const res = await c.executeSlashCommandsWithOptions(String(command), { handleParserErrors: true, handleExecutionErrors: true });
        return res?.pipe ?? '';
    } catch (e) {
        console.warn('[RisuCompat] command failed', e);
        return false;
    }
}

/* Very small replacement for Risu's embedding-based HypaProcesser. */
export class HypaProcesser {
    constructor() { this.texts = []; }
    async addText(texts) { this.texts.push(...texts); }
    async similaritySearch(query) {
        const vec = (s) => { const m = new Map(); for (const w of String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) m.set(w, (m.get(w) ?? 0) + 1); return m; };
        const q = vec(query);
        const score = (t) => {
            const v = vec(t); let dot = 0, a = 0, b = 0;
            for (const [k, x] of q) { a += x * x; dot += x * (v.get(k) ?? 0); }
            for (const x of v.values()) b += x * x;
            const cos = a && b ? dot / Math.sqrt(a * b) : 0;
            // character n-gram fallback for short asset names
            const s1 = String(query).toLowerCase(), s2 = String(t).toLowerCase();
            const grams = (s) => { const g = new Set(); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); return g; };
            const g1 = grams(s1), g2 = grams(s2); let inter = 0; for (const g of g1) if (g2.has(g)) inter++;
            const dice = (g1.size + g2.size) ? (2 * inter) / (g1.size + g2.size) : 0;
            return Math.max(cos, dice);
        };
        return [...this.texts].sort((x, y) => score(y) - score(x));
    }
}

export class Mutex {
    constructor() { this.p = Promise.resolve(); }
    async runExclusive(fn) {
        const run = this.p.then(() => fn());
        this.p = run.catch(() => { });
        return run;
    }
}

/* Decorator parser from @risuai/ccardlib (MIT) — used by the lorebook engine. */
function parseDecorators(data, hook) {
    const lines = String(data ?? '').trim().split('\n');
    let fallback = false;
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i].trim();
        if (line === '@@@end') line = '@@end';
        if (line.startsWith('@@')) {
            if (line.startsWith('@@@') && !fallback) continue;
            let firstSpace = line.indexOf(' ');
            if (firstSpace === -1) firstSpace = line.length;
            const name = line.slice(line.startsWith('@@@') ? 3 : 2, firstSpace);
            const args = line.slice(firstSpace).split(',').map(a => a.trim()).filter(a => a !== '');
            if (name !== '') fallback = hook(name, args) === false;
            else fallback = false;
        } else {
            return lines.slice(i).join('\n').trim();
        }
    }
    return '';
}
export const CCardLib = { character: { convert: (x) => x }, decorator: { parse: parseDecorators } };

/* ------------------------------------------------------------------ */
/* Third-party libraries                                               */
/* ------------------------------------------------------------------ */
// A private DOMPurify instance so Risu's hooks never touch SillyTavern's.
export const DOMPurify = libs().DOMPurify(window);
export const css = libs().css;
export const hljs = libs().hljs;

const CDN = 'https://cdn.jsdelivr.net/npm/';
async function importFirst(urls) {
    let lastErr;
    for (const u of urls) {
        try { return await import(/* webpackIgnore: true */ u); } catch (e) { lastErr = e; }
    }
    throw lastErr;
}

/* markdown-it: loaded asynchronously; wrapper falls back to showdown. */
let MarkdownItCtor = null;
export async function loadMarkdownIt() {
    if (MarkdownItCtor) return true;
    try {
        const mod = await importFirst([EXT_BASE + 'vendor/markdown-it.mjs', CDN + 'markdown-it@14.2.0/+esm']);
        MarkdownItCtor = mod.default ?? mod.markdownit ?? mod;
        return true;
    } catch (e) {
        console.warn('[RisuCompat] markdown-it unavailable, falling back to showdown', e);
        return false;
    }
}
export function markdownit(options) {
    let inst = null;
    const disabled = [];
    let fallback = null;
    const ensure = () => {
        if (inst) return inst;
        if (MarkdownItCtor) {
            inst = MarkdownItCtor(options);
            if (disabled.length) inst.disable(disabled.flat());
        }
        return inst;
    };
    return {
        disable(rules) { disabled.push(rules); if (inst) inst.disable(rules); return this; },
        render(src) {
            const m = ensure();
            if (m) return m.render(src);
            if (!fallback) {
                fallback = new (libs().showdown.Converter)({ simpleLineBreaks: true, strikethrough: true, tables: true, noHeaderId: true, literalMidWordUnderscores: true });
            }
            return fallback.makeHtml(src);
        },
        utils: { escapeHtml: (s) => escapeHtml(String(s)) },
    };
}

/* KaTeX is optional; until loaded, $$…$$ is left untouched. */
let katexMod = null, katexLoading = false;
export const katex = {
    renderToString(src, opts) {
        if (katexMod) return katexMod.renderToString(src, opts);
        if (!katexLoading) {
            katexLoading = true;
            importFirst([EXT_BASE + 'vendor/katex.mjs', CDN + 'katex@0.16.47/+esm'])
                .then(m => { katexMod = m.default ?? m; RenderEpoch.set(get(RenderEpoch) + 1); })
                .catch(() => { });
        }
        throw new Error('katex not loaded');
    },
};

/* Selector class prefixer (replaces postcss-selector-parser). */
export function prefixSelectorClasses(sel) {
    let out = '', i = 0, bracket = 0, quote = '';
    const identStart = /[A-Za-z_\-\\ -￿]/;
    while (i < sel.length) {
        const ch = sel[i];
        if (quote) { out += ch; if (ch === '\\') { out += sel[i + 1] ?? ''; i += 2; continue; } if (ch === quote) quote = ''; i++; continue; }
        if (ch === '"' || ch === "'") { quote = ch; out += ch; i++; continue; }
        if (ch === '\\') { out += ch + (sel[i + 1] ?? ''); i += 2; continue; }
        if (ch === '[') bracket++;
        if (ch === ']') bracket = Math.max(0, bracket - 1);
        if (ch === '.' && bracket === 0 && identStart.test(sel[i + 1] ?? '')) {
            let j = i + 1, name = '';
            while (j < sel.length && /[A-Za-z0-9_\-\\ -￿]/.test(sel[j])) {
                if (sel[j] === '\\') { name += sel[j] + (sel[j + 1] ?? ''); j += 2; continue; }
                name += sel[j++];
            }
            out += '.' + (name.startsWith('x-risu-') ? name : 'x-risu-' + name);
            i = j;
            continue;
        }
        out += ch; i++;
    }
    return out;
}
export function cssSelectorParser() {
    return { processSync: (sel) => prefixSelectorClasses(String(sel)) };
}

/* wasmoon (Lua 5.4 in WebAssembly), loaded on first use. Risu uses the same engine. */
const WASMOON_VER = '1.16.0';
let wasmoonMod = null;
let wasmoonFailedAt = 0;
let wasmoonError = null;
async function exists(url) {
    try { const r = await fetch(url, { method: 'HEAD' }); return r.ok; } catch { return false; }
}
async function loadWasmoon() {
    if (wasmoonMod) return wasmoonMod;
    if (globalThis.wasmoon?.LuaFactory) return (wasmoonMod = globalThis.wasmoon);
    if (wasmoonError && Date.now() - wasmoonFailedAt < 60000) throw wasmoonError;
    const settings = ctx().extensionSettings?.risuCompat ?? {};
    const urls = [];
    if (settings.wasmoonUrl) urls.push(settings.wasmoonUrl);
    if (await exists(EXT_BASE + 'vendor/wasmoon/index.js')) urls.push(EXT_BASE + 'vendor/wasmoon/index.js');
    urls.push(CDN + `wasmoon@${WASMOON_VER}/dist/index.js`, `https://unpkg.com/wasmoon@${WASMOON_VER}/dist/index.js`);
    let lastErr;
    for (const u of urls) {
        try {
            // dist/index.js is UMD: imported as a module it registers globalThis.wasmoon
            const m = await import(/* webpackIgnore: true */ u);
            const mod = m?.LuaFactory ? m : m?.default?.LuaFactory ? m.default : globalThis.wasmoon;
            if (mod?.LuaFactory) { wasmoonMod = mod; return mod; }
        } catch (e) { lastErr = e; }
    }
    const firstFailure = !wasmoonError;
    wasmoonError = new Error('Could not load the Lua engine (wasmoon). Check your internet connection or put wasmoon\'s dist files in the extension\'s vendor/wasmoon folder. ' + (lastErr?.message ?? ''));
    wasmoonFailedAt = Date.now();
    if (firstFailure) toast()?.error(wasmoonError.message, 'RisuAI Lua');
    throw wasmoonError;
}
async function wasmUrl() {
    const local = EXT_BASE + 'vendor/wasmoon/glue.wasm';
    if (await exists(local)) return local;
    return CDN + `wasmoon@${WASMOON_VER}/dist/glue.wasm`;
}
export class LuaFactory {
    constructor() {
        this._ready = (async () => {
            const m = await loadWasmoon();
            this._f = new m.LuaFactory(await wasmUrl());
        })();
        // Failures surface when mountFile/createEngine await this; avoid an
        // "unhandled rejection" while nothing is waiting yet.
        this._ready.catch(() => { });
    }
    async mountFile(name, code) { await this._ready; return this._f.mountFile(name, code); }
    async createEngine(opts) { await this._ready; return this._f.createEngine(opts); }
}
export const LuaEngine = null;
