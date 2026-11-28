// Risu-style message rendering inside SillyTavern's chat, plus the background
// embedding layer and the interactive bits (risu-btn / risu-trigger / forms /
// bgm controls).

import { ParseMarkdown, risuChatParser, resetAssetsCache } from '../risu/parser.js';
import { resetScriptCache } from '../risu/scripts.js';
import { getModuleAssets, ReloadGUIPointer, ReloadChatPointer, getCurrentCharacter } from '../risu/shim.js';
import { isActive, sync, greetingOffset, withRisu, markDirty, commitSoon } from './bridge.js';
import { getSettings, debug } from './settings.js';

const ctx = () => SillyTavern.getContext();
const RENDER_ATTR = 'data-risu-rendered';
let renderSeq = 0;
const pending = new Map();
let observer = null;
let suspended = 0;

/** Signature of what a message element currently shows. */
function signatureFor(mesId) {
    const m = ctx().chat[mesId];
    if (!m) return '';
    const text = m.extra?.display_text ?? m.mes ?? '';
    return `${text.length}:${hash(text)}:${renderSeq}`;
}

function hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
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
    const raw = msg.extra?.display_text ?? msg.mes ?? '';
    let html;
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
    }
    // The message might have changed while we were rendering.
    if (signatureFor(mesId) !== sig && !force) return schedule(mesId);
    suspended++;
    try {
        textEl.innerHTML = `<div class="chattext risu-chattext">${html}</div>`;
        textEl.setAttribute(RENDER_ATTR, sig);
        textEl.classList.add('risu-rendered');
        activateControls(textEl);
        commitSoon();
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

/** Re-renders every visible message (e.g. after variables changed). */
export async function rerenderAll() {
    renderSeq++;
    resetScriptCache();
    const ids = [...document.querySelectorAll('#chat .mes[mesid]')].map(e => Number(e.getAttribute('mesid')));
    for (const id of ids) await renderMessage(id);
    await renderBackground();
}

let rerenderTimer = null;
export function rerenderAllSoon(delay = 30) {
    clearTimeout(rerenderTimer);
    rerenderTimer = setTimeout(() => rerenderAll().catch(console.error), delay);
}

/** Watches #chat for messages that SillyTavern (re)renders. */
export function startObserver() {
    const chat = document.getElementById('chat');
    if (!chat || observer) return;
    observer = new MutationObserver((mutations) => {
        if (suspended > 0 || !isActive() || !getSettings().renderMessages) return;
        const ids = new Set();
        for (const m of mutations) {
            const target = m.target instanceof Element ? m.target : m.target.parentElement;
            const mes = target?.closest?.('.mes[mesid]');
            if (mes) ids.add(Number(mes.getAttribute('mesid')));
            for (const n of m.addedNodes) {
                if (n instanceof Element) {
                    if (n.matches('.mes[mesid]')) ids.add(Number(n.getAttribute('mesid')));
                    n.querySelectorAll?.('.mes[mesid]').forEach(e => ids.add(Number(e.getAttribute('mesid'))));
                }
            }
        }
        if (ids.size) markDirty();
        for (const id of ids) {
            const el = document.querySelector(`#chat .mes[mesid="${id}"] .mes_text`);
            if (el && needsRender(el, id)) schedule(id);
        }
    });
    observer.observe(chat, { childList: true, subtree: true, characterData: true });
}

/* ------------------------------------------------------------------ */
/* Background embedding                                                */
/* ------------------------------------------------------------------ */
export async function renderBackground() {
    const s = getSettings();
    let layer = document.getElementById('risu-compat-bg');
    const sheld = document.getElementById('sheld');
    if (!sheld) return;
    if (!s.backgroundEmbedding || !isActive()) { layer?.remove(); return; }
    const db = sync();
    const char = db.characters[0];
    const modBg = (db.__activeModules ?? []).map(m => m.backgroundEmbedding ?? '').filter(Boolean).join('\n');
    const src = [char.backgroundHTML || '', modBg].join('\n').trim();
    if (!src) { layer?.remove(); return; }
    if (!layer) {
        layer = document.createElement('div');
        layer.id = 'risu-compat-bg';
        layer.className = 'chattext risu-chattext risu-compat-bg';
        sheld.prepend(layer);
    }
    try {
        const html = await ParseMarkdown(risuChatParser(src, { chara: char }), char, 'back');
        layer.innerHTML = html;
        activateControls(layer);
    } catch (e) {
        console.error('[RisuCompat] background render failed', e);
    }
}

export function refreshAssetCache() {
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

export function installInteractionHandlers() {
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
        const { runTrigger } = await import('../risu/triggers.js');
        const { runLuaInteractionTrigger } = await import('../risu/scriptings.js');
        const { CurrentTriggerIdStore, setCurrentChat } = await import('../risu/shim.js');
        await withRisu(async (db) => {
            const char = db.characters[0];
            const chat = char.chats[char.chatPage];
            const r = triggerName
                ? await runTrigger(char, 'manual', { chat, manualName: triggerName, triggerId: triggerId || undefined })
                : btnEvent ? await runLuaInteractionTrigger('button', char, btnEvent) : null;
            if (r?.chat) setCurrentChat(r.chat);
        });
        if (triggerName && triggerId) setTimeout(() => CurrentTriggerIdStore.set(null), 100);
        rerenderAllSoon();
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
    ReloadChatPointer.subscribe((v) => {
        const off = greetingOffset();
        for (const k of Object.keys(v ?? {})) renderMessage(Number(k) + off, { force: true }).catch(() => { });
    });
    debug('interaction handlers installed');
}
