// SillyTavern keeps a Prompt Itemization entry for every reply in the
// browser's storage (IndexedDB), each with several full copies of the prompt
// (the raw prompt, the history text, the card text, the lorebook text…).
// With big prompts that's tens of MB per chat, read when the chat opens and
// written again on every save, and Safari (iPhone, iPad, Mac) takes minutes
// over it. For RisuAI bots only the last few replies keep the full texts;
// older ones keep their token counts, so their itemization still adds up.

import { getSettings } from './settings.js';
import { isActive, getRisuData, getCurrentSTCharacter, isRisuBot } from './bridge.js';
import { itemized, counter } from './promptsize.js';

const ctx = () => SillyTavern.getContext();
const BIG = 2000;                       // texts longer than this are dropped from old entries
const COUNTED = ['worldInfoString', 'beforeScenarioAnchor', 'afterScenarioAnchor']; // in SillyTavern's Chat Completion total
const NOTE = '(RisuAI Compatibility: the full prompt of older replies isn\'t kept, so the chat stays fast. Their token counts are kept.)';

/** About how big the stored itemization of this chat is. */
export function itemizationSize(list) {
    let chars = 0;
    const walk = (v, depth = 0) => {
        if (typeof v === 'string') chars += v.length;
        else if (v && typeof v === 'object' && depth < 6) for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
    };
    for (const e of list ?? []) walk(e);
    return { entries: list?.length ?? 0, chars, slim: (list ?? []).filter(e => e?.__risuSlim).length };
}

/**
 * Drops the long texts from all but the last `keep` entries. Returns how many
 * entries changed. Token counts that came from dropped texts move into the
 * prompt count, so the old entries' totals stay the same.
 */
export async function slimEntries(list, keep) {
    if (!Array.isArray(list) || list.length <= keep) return 0;
    const order = [...list].sort((a, b) => Number(a?.mesId) - Number(b?.mesId));
    const old = order.slice(0, Math.max(0, order.length - keep));
    let count = null;
    let changed = 0;
    for (const e of old) {
        if (!e || e.__risuSlim) continue;
        let did = false;
        for (const k of COUNTED) {
            if (typeof e[k] === 'string' && e[k].length > BIG) {
                count ??= await counter();
                const n = await count(e[k]);
                if (typeof e.oaiPromptTokens === 'number') e.oaiPromptTokens += n;
                e[k] = '';
                did = true;
            }
        }
        for (const [k, v] of Object.entries(e)) {
            if (k === 'rawPrompt' || COUNTED.includes(k)) continue;
            if (typeof v === 'string' && v.length > BIG) { e[k] = ''; did = true; }
            else if (k === 'allAnchors' && v && JSON.stringify(v).length > BIG) { e[k] = typeof v === 'string' ? '' : {}; did = true; }
        }
        const raw = e.rawPrompt;
        const rawLen = typeof raw === 'string' ? raw.length : Array.isArray(raw) ? raw.reduce((n, m) => n + String(m?.content ?? '').length, 0) : 0;
        if (rawLen > BIG) { e.rawPrompt = Array.isArray(raw) ? [{ role: 'system', content: NOTE }] : NOTE; did = true; }
        e.__risuSlim = true;
        if (did) changed++;
    }
    return changed;
}

let busy = false;
/** Slims the open chat's itemization and saves it if anything changed. */
export async function slimItemization({ save = true } = {}) {
    const s = getSettings();
    if (!s.enabled || s.slimItemization === false || busy) return 0;
    if (!isActive()) return 0;
    // normal bots (on only because of a module or "apply to all") keep their full itemization unless asked
    if (!s.slimItemizationAll && !isRisuBot(getCurrentSTCharacter())) return 0;
    busy = true;
    try {
        const m = await itemized();
        if (!m) return 0;
        const changed = await slimEntries(m.itemizedPrompts, Math.max(1, Number(s.itemizationKeep) || 2));
        if (changed && save) await m.saveItemizedPrompts?.(ctx().getCurrentChatId?.());
        return changed;
    } catch (e) {
        console.warn('[RisuCompat] slimming prompt itemization', e);
        return 0;
    } finally {
        busy = false;
    }
}

export function installItemizationSlimming() {
    const c = ctx();
    const E = c.eventTypes ?? c.event_types ?? {};
    const on = (ev, fn) => { if (ev) c.eventSource.on(ev, fn); };
    // after the chat's itemization is read: slim it once, so the next open is quick
    on(E.ITEMIZED_PROMPTS_LOADED, () => { slimItemization(); });
    // a new reply made one more full entry: slim the oldest before SillyTavern saves again
    on(E.MESSAGE_RECEIVED, () => { slimItemization({ save: false }); });
}

/** A line for the Performance report: how much itemization the chat stores. */
export async function itemizationLines() {
    try {
        const m = await itemized();
        if (!m) return [];
        const z = itemizationSize(m.itemizedPrompts);
        const mb = (z.chars * 2 / 1048576).toFixed(1);
        const s = getSettings();
        return [`Prompt Itemization stored for this chat: ${z.entries} replies, about ${mb} MB of text${z.slim ? ` (${z.slim} older ones slimmed)` : ''}${s.slimItemization === false ? ' · slimming is off' : ''}`];
    } catch { return []; }
}

/**
 * Clears what SillyTavern keeps in this browser for speed only: its token
 * count cache and the Prompt Itemization of every chat. Both are rebuilt as
 * you chat; chats, characters and settings are on the server and untouched.
 * The page reloads right away, before SillyTavern writes its copies back.
 */
export async function clearBrowserCaches() {
    const c = ctx();
    let usage = '';
    try { const e = await navigator.storage?.estimate?.(); if (e?.usage) usage = ` This browser holds about ${(e.usage / 1048576).toFixed(0)} MB for SillyTavern right now.`; } catch { }
    const ok = await c.callGenericPopup(`<h3>Clear SillyTavern's browser caches?</h3>
<p>Removes the token count cache and the Prompt Itemization of every chat that this browser keeps. SillyTavern reads and rewrites them on every chat open and save; when they grow big, that alone can take minutes in Safari (iPhone, iPad, Mac).${usage}</p>
<p>Your chats, characters and settings are on the server and stay as they are. Old replies lose their itemization popup; token counts are recounted as needed. The page reloads.</p>`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Clear and reload', cancelButton: 'Cancel' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return false;
    // the stores SillyTavern uses (localforage databases)
    const names = ['SillyTavern_ChatCompletions', 'SillyTavern_Prompts'];
    let lf = null;
    try { lf = (await import('/lib.js')).localforage; } catch { }
    for (const name of names) {
        try {
            if (lf?.createInstance) await lf.createInstance({ name }).clear();
            else await new Promise((res) => { const q = indexedDB.deleteDatabase(name); q.onsuccess = q.onerror = q.onblocked = () => res(); });
        } catch (e) { console.warn('[RisuCompat] clearing', name, e); }
    }
    location.reload();
    return true;
}
