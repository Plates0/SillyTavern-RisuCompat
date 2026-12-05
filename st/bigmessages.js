// Huge messages: some RisuAI bots put every scenario and language into one
// greeting (hundreds of thousands of characters) and show only one part,
// picked by macros and variables. SillyTavern formats the whole text
// (markdown, macros, sanitizing) before this extension replaces it with the
// RisuAI rendering, which can take seconds, or much longer on a phone.
//
// For RisuAI bots, every bot message (it used to be only messages that big)
// gets a tiny placeholder as its display text while the chat is loaded, so
// SillyTavern formats that instead. The
// extension renders them from the real text as usual. The placeholder is
// only in memory: it's taken out again before the chat is saved, so chat
// files never contain it and stay readable without the extension.

import { isPaused } from './freeze.js';
import { getSettings } from './settings.js';
import { getRisuData, isRisuBot } from './bridge.js';

export const HIDDEN = '​';
export const BIG = 20000;
const HIDDEN_JSON = `"display_text":"${HIDDEN}"`;

const ctx = () => SillyTavern.getContext();

/** The text to render for a message (SillyTavern's display text, unless it's the placeholder). */
export const rawText = (m) => {
    const d = m?.extra?.display_text;
    return d && d !== HIDDEN ? d : (m?.mes ?? '');
};

const enabled = () => { const s = getSettings(); return s.enabled !== false && s.renderMessages !== false; };

function isRisuAvatar(avatar) {
    if (isPaused(avatar)) return false;
    try { return isRisuBot(ctx().characters.find(ch => ch?.avatar === avatar)); } catch { return false; }
}

/**
 * Puts the placeholder on the bot's messages; returns how many. SillyTavern's
 * own formatting (markdown, macros, sanitizing) of RisuAI messages is wasted
 * work, since the extension draws them itself, and on some bots it can take
 * minutes in Safari / on iPads. Only messages over BIG characters got it before.
 */
export function hideBig(messages) {
    let n = 0;
    for (const m of messages ?? []) {
        if (!m || typeof m.mes !== 'string' || !m.mes.trim() || m.is_user || m.is_system) continue;
        m.extra ??= {};
        if (m.extra.display_text) continue; // a translation or another extension's text: leave it
        m.extra.display_text = HIDDEN;
        n++;
    }
    return n;
}

/** Takes every placeholder out (before saving, or when the extension is turned off). */
export function unhideAll(messages) {
    let n = 0;
    for (const m of messages ?? []) {
        if (m?.extra?.display_text === HIDDEN) { delete m.extra.display_text; n++; }
        for (const sw of m?.swipe_info ?? []) if (sw?.extra?.display_text === HIDDEN) { delete sw.extra.display_text; n++; }
    }
    return n;
}

let installed = false;
export function installBigMessageHandling() {
    if (installed || typeof globalThis.fetch !== 'function') return;
    installed = true;
    const orig = globalThis.fetch;
    globalThis.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : input?.url ?? '';
        const post = (init?.method ?? 'GET').toUpperCase() === 'POST';
        // saving: never write the placeholder into the chat file
        if (post && (url === '/api/chats/save' || url === '/api/chats/group/save') && typeof init?.body === 'string' && init.body.includes(HIDDEN_JSON)) {
            // plain text replacement: no need to parse the whole chat on every save
            init = { ...init, body: init.body.split(`,${HIDDEN_JSON}`).join('').split(`${HIDDEN_JSON},`).join('').split(HIDDEN_JSON).join('') };
        }
        const res = await orig.call(this, input, init);
        // loading a RisuAI bot's chat: big messages get the placeholder before SillyTavern formats them
        if (post && url === '/api/chats/get' && res.ok && enabled()) {
            try {
                const req = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
                if (req?.avatar_url && isRisuAvatar(req.avatar_url)) {
                    const data = JSON.parse(await res.clone().text());
                    if (Array.isArray(data) && hideBig(data.slice(1))) {
                        return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers: res.headers });
                    }
                }
            } catch { /* give SillyTavern the original */ }
        }
        return res;
    };
}
