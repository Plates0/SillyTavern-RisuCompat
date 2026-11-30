// Risu-style message rendering inside SillyTavern's chat, plus the background
// embedding layer and the interactive bits (risu-btn / risu-trigger / forms /
// bgm controls).

import { rawText } from './bigmessages.js';
import { ParseMarkdown, risuChatParser, resetAssetsCache } from '../risu/parser.js';
import { resetScriptCache } from '../risu/scripts.js';
import { getModuleAssets, ReloadGUIPointer, ReloadChatPointer, RenderEpoch, getCurrentCharacter } from '../risu/shim.js';
import { isActive, sync, greetingOffset, withRisu, markDirty, commitSoon, stageWho } from './bridge.js';
import { stageStart, noteDraw } from './freeze.js';
import { getSettings, debug } from './settings.js';
import { busyStart, perfAdd } from './perf.js';
import { ensureLoreButton } from './loreview.js';

const ctx = () => SillyTavern.getContext();
const RENDER_ATTR = 'data-risu-rendered';
const pending = new Map();
let observer = null;
let suspended = 0;

/*
 * Performance model (RisuAI itself only renders the last ~30 messages):
 *  - Only messages near the viewport are rendered. The rest keep what they
 *    show and are (re)rendered when they scroll into range.
 *  - A message is re-rendered only when its text, its position in the chat,
 *    the chat variables or the render "epoch" (card/settings/chat changes)
 *    differ from what it was last rendered with.
 *  - Renders yield to the browser between messages so taps stay responsive.
 */
let epoch = 0;
let stateFp = '';
export function bumpRenderEpoch() { epoch++; refreshStateFp(); }

/** Fingerprint of everything chat-wide a render can depend on. */
function computeStateFp() {
    const c = ctx();
    let vars = '';
    try {
        vars = JSON.stringify(c.chatMetadata?.risu_scriptstate ?? {}) + JSON.stringify(c.extensionSettings?.variables?.global ?? {}) + JSON.stringify(c.chatMetadata?.variables ?? {});
    } catch { vars = String(Math.random()); }
    return hash(vars) + '.' + vars.length + '.' + (c.name1 ?? '') + '.' + (c.chat?.length ?? 0);
}
function refreshStateFp() {
    const before = stateFp;
    stateFp = computeStateFp();
    return before !== stateFp;
}

/** Signature of what a message element currently shows. */
function signatureFor(mesId) {
    const m = ctx().chat[mesId];
    if (!m) return '';
    const text = rawText(m);
    return `${mesId}:${text.length}:${hash(text)}:${stateFp}:${epoch}`;
}

/**
 * "100vh" is the whole window, including what SillyTavern's top bar, its
 * input bar and (on phones) the browser's toolbars cover, so bot UI sized or
 * placed with vh ends up partly hidden. vh in the bot's CSS becomes
 * --risu-vh: the visible part of the screen (dvh), and on phones and tablets
 * the height of the chat area itself (see style.css). Only CSS is changed:
 * style blocks and style attributes.
 */
const VH_RE = /(-?)(\d*\.?\d+)vh\b/g;
const toVar = (css) => css.replace(VH_RE, (m, sign, n) => `calc(${sign}${n} * var(--risu-vh, 1vh))`);
export function fitUnits(html) {
    if (!getSettings().fitScreen || !html.includes('vh')) return html;
    return html
        .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, css, b) => a + toVar(css) + b)
        .replace(/(\sstyle\s*=\s*)("[^"]*"|'[^']*')/gi, (m, a, v) => a + toVar(v));
}

/** Keeps --risu-chat-vh at 1% of the chat area's height. */
let chatObserver = null;
export function watchChatHeight() {
    const chat = document.getElementById('chat');
    if (!chat || typeof ResizeObserver !== 'function' || chatObserver) return;
    chatObserver = new ResizeObserver(() => {
        const h = chat.clientHeight;
        if (h > 0) document.body.style.setProperty('--risu-chat-vh', `${(h / 100).toFixed(3)}px`);
    });
    chatObserver.observe(chat);
}

function hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
}

const yieldToMain = () => (globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise(r => setTimeout(r, 0)));

/* ---- which messages are near the viewport ---- */
const near = new Set();
let io = null;
const NEAR_MARGIN = '1200px 0px';
function ensureIO() {
    if (io || typeof IntersectionObserver === 'undefined') return io;
    const chat = document.getElementById('chat');
    if (!chat) return null;
    io = new IntersectionObserver((entries) => {
        for (const e of entries) {
            if (e.isIntersecting) {
                near.add(e.target);
                ensureLoreButton(e.target);
                const id = Number(e.target.getAttribute('mesid'));
                const textEl = e.target.querySelector('.mes_text');
                if (textEl && needsRender(textEl, id)) schedule(id);
            } else near.delete(e.target);
        }
    }, { root: chat, rootMargin: NEAR_MARGIN });
    chat.querySelectorAll('.mes[mesid]').forEach(el => io.observe(el));
    return io;
}
function isNear(mesEl) {
    if (!io) return true;
    return near.has(mesEl);
}
/** Near messages, visible ones first, bottom-up. */
function nearMessages() {
    const chat = document.getElementById('chat');
    const all = io ? [...near].filter(el => el.isConnected) : [...document.querySelectorAll('#chat .mes[mesid]')];
    if (!chat) return all;
    const view = chat.getBoundingClientRect();
    const score = (el) => {
        const r = el.getBoundingClientRect();
        const visible = r.bottom > view.top && r.top < view.bottom;
        return (visible ? 0 : 1e7) - Number(el.getAttribute('mesid'));
    };
    return all.map(el => [score(el), el]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
}

function isStreamingMessage(mesId) {
    const c = ctx();
    const sp = c.streamingProcessor;
    return !!(sp && !sp.isFinished && Number(sp.messageId) === Number(mesId));
}

function isEditing(mesEl) {
    return !!mesEl.querySelector('.edit_textarea, textarea.mes_textarea, #curEditTextarea');
}

/** Renders one ST message with the Risu pipeline. */
export async function renderMessage(mesId, { force = false } = {}) {
    const s = getSettings();
    if (!s.renderMessages || !isActive()) return;
    const c = ctx();
    const msg = c.chat[mesId];
    if (!msg || msg.is_system && msg.extra?.type === 'narrator') return;
    const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
    ensureLoreButton(mesEl);
    const textEl = mesEl?.querySelector('.mes_text');
    if (!textEl || isEditing(mesEl) || isStreamingMessage(mesId)) return;
    const sig = signatureFor(mesId);
    if (!force && !needsRender(textEl, mesId, sig)) return;

    const db = sync();
    const char = db.characters[0];
    const off = greetingOffset(c.chat);
    const idx = mesId - off;
    const role = msg.is_user ? 'user' : 'char';
    const cbsConditions = { firstmsg: idx === -1, chatRole: role };
    const raw = rawText(msg);
    let html;
    const t0 = performance.now();
    const endStage = stageStart(`rendering message #${mesId}`, stageWho());
    try {
        if ((raw === '{{none}}' || raw === '{{blank}}') && idx === -1) {
            html = '';
        } else {
            const display = risuChatParser(raw, { chara: msg.is_user ? db.username : char.name, chatID: idx, rmVar: true, visualize: true, cbsConditions });
            html = await ParseMarkdown(display, char, 'normal', idx, cbsConditions);
        }
    } catch (e) {
        console.error('[RisuCompat] render failed', e);
        return;
    } finally {
        endStage();
        perfAdd('render message', performance.now() - t0);
    }
    // The message might have changed while we were rendering.
    if (signatureFor(mesId) !== sig && !force) return schedule(mesId);
    suspended++;
    try {
        const wrapper = textEl.firstElementChild;
        const unchanged = textEl.__risuHtml === html && wrapper?.classList.contains('risu-chattext') && textEl.childElementCount === 1;
        if (!unchanged) {
            textEl.innerHTML = `<div class="chattext risu-chattext">${fitUnits(html)}</div>`;
            textEl.__risuHtml = html;
            noteDraw(`message #${mesId}`);
        }
        textEl.setAttribute(RENDER_ATTR, sig);
        textEl.classList.add('risu-rendered');
        if (!unchanged) activateControls(textEl);
        commitSoon();
    } finally {
        queueMicrotask(() => { suspended--; });
    }
}

let luaTrace = null;
/** Collects the names of the RisuAI Lua functions scripts call (for the inspector). */
export function traceLua(list) { luaTrace = list; }

let rebuildAll = false;
const rebuildIds = new Set();
let rebuildTimer = 0;
function rebuildSoon(mesId) {
    if (mesId === null) rebuildAll = true; else if (Number.isFinite(mesId)) rebuildIds.add(mesId);
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(rebuildDom, 0);
}
/** Puts fresh copies of the rendered HTML in place (no re-parsing). */
export function rebuildDom() {
    const all = rebuildAll, ids = new Set(rebuildIds);
    rebuildAll = false; rebuildIds.clear();
    suspended++;
    try {
        for (const textEl of document.querySelectorAll('#chat .mes .mes_text.risu-rendered')) {
            const mesId = Number(textEl.closest('.mes')?.getAttribute('mesid'));
            if (!all && !ids.has(mesId)) continue;
            if (typeof textEl.__risuHtml !== 'string') continue;
            textEl.innerHTML = `<div class="chattext risu-chattext">${fitUnits(textEl.__risuHtml)}</div>`;
            activateControls(textEl);
            noteDraw(`message #${mesId} (redrawn)`);
        }
    } finally {
        queueMicrotask(() => { suspended--; });
    }
}

function needsRender(textEl, mesId, sig = signatureFor(mesId)) {
    if (textEl.getAttribute(RENDER_ATTR) !== sig) return true;
    // SillyTavern replaced the content (re-render, edit cancel, swipe...)
    const first = textEl.firstElementChild;
    return !(first && first.classList.contains('risu-chattext') && textEl.childElementCount === 1);
}

function schedule(mesId) {
    if (pending.has(mesId)) return;
    pending.set(mesId, setTimeout(async () => {
        pending.delete(mesId);
        try { await renderMessage(mesId); } catch (e) { console.error(e); }
    }, 16));
}

/**
 * Re-renders the messages near the viewport (others re-render when they
 * scroll into view) and the background. `hard` also invalidates everything
 * rendered so far (card, settings or chat changed).
 */
let rerenderGen = 0;
export async function rerenderAll({ hard = false, _bumped = false } = {}) {
    const gen = ++rerenderGen;
    if (hard) { if (!_bumped) epoch++; resetScriptCache(); }
    sync();
    if (refreshStateFp() && !hard) resetScriptCache();
    ensureIO();
    let end = null;
    try {
        await renderBackground();
        for (const el of nearMessages()) {
            if (gen !== rerenderGen) return; // superseded by a newer rerender
            if (!el.isConnected) continue;
            const id = Number(el.getAttribute('mesid'));
            const textEl = el.querySelector('.mes_text');
            if (!textEl || !needsRender(textEl, id)) continue;
            end ??= busyStart('RisuAI: rendering…');
            await renderMessage(id);
            await yieldToMain();
        }
    } finally {
        end?.();
    }
}

let rerenderTimer = null;
let pendingHard = false;
export function rerenderAllSoon(delay = 30, { hard = false } = {}) {
    if (hard) { pendingHard = true; epoch++; }
    clearTimeout(rerenderTimer);
    rerenderTimer = setTimeout(() => {
        const h = pendingHard; pendingHard = false;
        rerenderAll({ hard: h, _bumped: h }).catch(console.error);
    }, delay);
}

/** Watches #chat for messages that SillyTavern (re)renders. */
export function startObserver() {
    const chat = document.getElementById('chat');
    if (!chat || observer) return;
    ensureIO();
    observer = new MutationObserver((mutations) => {
        if (!isActive() || !getSettings().renderMessages) return;
        const ids = new Set();
        for (const m of mutations) {
            if (io) {
                for (const n of m.addedNodes) {
                    if (!(n instanceof Element)) continue;
                    if (n.matches('.mes[mesid]')) io.observe(n);
                    n.querySelectorAll?.('.mes[mesid]').forEach(e => io.observe(e));
                }
                for (const n of m.removedNodes) {
                    if (!(n instanceof Element)) continue;
                    if (n.matches('.mes[mesid]')) { io.unobserve(n); near.delete(n); }
                    n.querySelectorAll?.('.mes[mesid]').forEach(e => { io.unobserve(e); near.delete(e); });
                }
            }
            if (suspended > 0) continue;
            const target = m.target instanceof Element ? m.target : m.target.parentElement;
            const mes = target?.closest?.('.mes[mesid]');
            if (mes) ids.add(mes);
        }
        let changed = false;
        for (const mes of ids) {
            if (!mes.isConnected || !isNear(mes)) continue;
            const id = Number(mes.getAttribute('mesid'));
            const el = mes.querySelector('.mes_text');
            if (el && needsRender(el, id)) { changed = true; schedule(id); }
        }
        if (changed) markDirty();
    });
    observer.observe(chat, { childList: true, subtree: true, characterData: true });
}

/* ------------------------------------------------------------------ */
/* Background embedding                                                */
/* ------------------------------------------------------------------ */
let bgKey = null;
let bgHtml = null;
export async function renderBackground({ force = false } = {}) {
    const s = getSettings();
    let layer = document.getElementById('risu-compat-bg');
    const sheld = document.getElementById('sheld');
    if (!sheld) return;
    if (!s.backgroundEmbedding || !isActive()) { layer?.remove(); bgKey = null; return; }
    const db = sync();
    const char = db.characters[0];
    const modBg = (db.__activeModules ?? []).map(m => m.backgroundEmbedding ?? '').filter(Boolean).join('\n');
    const src = [char.backgroundHTML || '', modBg].join('\n').trim();
    if (!src) { layer?.remove(); bgKey = null; return; }
    const c = ctx();
    const last = c.chat?.at(-1);
    const fp = computeStateFp();
    const key = `${src.length}:${hash(src)}:${fp}:${epoch}:${hash(last?.mes ?? '')}`;
    if (!force && layer && key === bgKey) return;
    bgKey = key;
    const end = busyStart('RisuAI: rendering background…');
    const endStage = stageStart('drawing the background', stageWho());
    const t0 = performance.now();
    if (!layer) {
        layer = document.createElement('div');
        layer.id = 'risu-compat-bg';
        layer.className = 'chattext risu-chattext risu-compat-bg';
        sheld.prepend(layer);
    }
    try {
        const html = await ParseMarkdown(risuChatParser(src, { chara: char }), char, 'back');
        if (bgKey !== key) return; // a newer render started meanwhile
        // Rebuilding a large background (often thousands of CSS rules) is
        // expensive, especially on phones: skip it when nothing changed.
        if (html === bgHtml && layer.isConnected && layer.childNodes.length) return;
        bgHtml = html;
        layer.innerHTML = fitUnits(html);
        noteDraw('the background');
        activateControls(layer);
    } catch (e) {
        bgKey = null;
        console.error('[RisuCompat] background render failed', e);
    } finally {
        perfAdd('render background', performance.now() - t0);
        endStage();
        end();
    }
}

export function refreshAssetCache() {
    if (!isActive()) return;
    sync(); // modules may just have been turned on or off
    const char = getCurrentCharacter();
    if (!char) return;
    resetAssetsCache(char.additionalAssets ?? [], char.emotionImages ?? [], getModuleAssets());
}

/* ------------------------------------------------------------------ */
/* Interactivity                                                       */
/* ------------------------------------------------------------------ */
let bgm = null;
function activateControls(root) {
    root.querySelectorAll('[risu-ctrl]').forEach((node) => {
        const [kind, vol, src] = String(node.getAttribute('risu-ctrl')).split('___');
        if (kind === 'bgm' && src && !bgm) {
            bgm = new Audio(src);
            bgm.volume = vol === 'auto' ? 0.5 : parseFloat(vol) || 0.5;
            bgm.addEventListener('ended', () => { bgm = null; });
            bgm.play().catch(() => { bgm = null; });
        }
    });
    root.querySelectorAll('pre code').forEach(el => el.classList.add('hljs'));
}

export function stopBgm() { if (bgm) { bgm.pause(); bgm = null; } }

/**
 * RisuAI renders messages with Tailwind's `prose`, where <hr> is a thin 1px
 * rule. Many SillyTavern themes draw hr as a thick accent line, which turns a
 * bot's section dividers into heavy colored bars. This reset sits at the end
 * of <head> (after the theme's custom CSS) so it wins over themes, while a
 * bot's own scoped <style> inside the message still wins over it.
 */
export function installStyleResets() {
    let el = document.getElementById('risu-compat-resets');
    if (!el) {
        el = document.createElement('style');
        el.id = 'risu-compat-resets';
        el.textContent = `
.risu-chattext hr {
    border: 0;
    border-top: 1px solid var(--tw-prose-hr, #e5e7eb);
    background: none;
    background-image: none;
    height: 0;
    min-height: 0;
    opacity: 1;
    margin: 3em 0;
}`;
    }
    document.head.append(el); // (re)move to the end
}

const runningButtons = new Set();
export function installInteractionHandlers() {
    watchChatHeight();
    const handler = async (event) => {
        if (!isActive()) return;
        const target = event.target instanceof Element ? event.target : null;
        const origin = target?.closest('[risu-trigger], [risu-btn]');
        if (!origin || !origin.closest('#chat, #risu-compat-bg')) return;
        event.preventDefault();
        event.stopPropagation();
        const triggerName = origin.getAttribute('risu-trigger');
        const triggerId = origin.getAttribute('risu-id');
        const btnEvent = origin.getAttribute('risu-btn');
        // a second tap while the same button is still working (often waiting
        // for the AI) would run it, and its requests, twice
        const key = `${triggerName ?? ''}|${btnEvent ?? ''}|${triggerId ?? ''}`;
        if (runningButtons.has(key)) { globalThis.toastr?.info('Still working on that one…', 'RisuAI', { timeOut: 1500, preventDuplicates: true }); return; }
        runningButtons.add(key);
        const { runTrigger } = await import('../risu/triggers.js');
        const { runLuaInteractionTrigger } = await import('../risu/scriptings.js');
        const { CurrentTriggerIdStore, setCurrentChat } = await import('../risu/shim.js');
        const end = busyStart('RisuAI: running…');
        const endStage = stageStart(`running the button "${triggerName ?? btnEvent ?? ''}"`, stageWho());
        try {
            await withRisu(async (db) => {
                const char = db.characters[0];
                const chat = char.chats[char.chatPage];
                const r = triggerName
                    ? await runTrigger(char, 'manual', { chat, manualName: triggerName, triggerId: triggerId || undefined })
                    : btnEvent ? await runLuaInteractionTrigger('button', char, btnEvent) : null;
                if (r?.chat) setCurrentChat(r.chat);
            });
        } finally {
            endStage();
            end();
            runningButtons.delete(key);
        }
        if (triggerName && triggerId) setTimeout(() => CurrentTriggerIdStore.set(null), 100);
        rerenderAllSoon(0);
    };
    document.addEventListener('click', handler, true);

    document.addEventListener('submit', async (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.closest('#chat, #risu-compat-bg')) return;
        if (!form.closest('.risu-chattext')) return;
        event.preventDefault();
        const formEvent = form.getAttribute('risu-form');
        if (!formEvent || !isActive()) return;
        const data = Object.create(null);
        for (const [k, v] of new FormData(form, event.submitter)) {
            if (Object.hasOwn(data, k)) data[k] = Array.isArray(data[k]) ? [...data[k], v] : [data[k], v];
            else data[k] = v;
        }
        const { runLuaInteractionTrigger } = await import('../risu/scriptings.js');
        const { setCurrentChat } = await import('../risu/shim.js');
        await withRisu(async (db) => {
            const r = await runLuaInteractionTrigger('form', db.characters[0], formEvent, { data });
            if (r?.chat) setCurrentChat(r.chat);
        });
        rerenderAllSoon();
    }, true);

    ReloadGUIPointer.subscribe(() => rerenderAllSoon());
    // RisuAI rebuilds the messages when a script asks for a reload: things
    // kept only in the page (checked boxes, open <details>, which CSS tricks
    // use to open shops, menus and tabs) go back to how the HTML has them.
    // A normal re-render keeps the page as it is when the HTML didn't change.
    globalThis.__risuLuaApi = (name, args) => {
        luaTrace?.push(name);
        if (name === 'reloadDisplay') rebuildSoon(null);
        else if (name === 'reloadChat') rebuildSoon(Number(args?.[1]) + greetingOffset());
    };
    RenderEpoch.subscribe((v) => { if (v) rerenderAllSoon(30, { hard: true }); });
    ReloadChatPointer.subscribe((v) => {
        const off = greetingOffset();
        for (const k of Object.keys(v ?? {})) renderMessage(Number(k) + off, { force: true }).catch(() => { });
    });
    debug('interaction handlers installed');
}
