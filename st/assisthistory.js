// Bot assistant history: each bot's assistant conversation is kept in a small
// file among SillyTavern's user files (risuassistant_<hash>.json), so it
// survives reloads and updates and is the same on every device. Cleanup
// removes the file of a deleted bot.

import { hashBytes } from './assets.js';
import { bytesToBase64 } from '../lib/png.js';

const ctx = () => SillyTavern.getContext();
export const HISTORY_NAME = /^risuassistant_[0-9a-f]{24}\.json$/i;
const MAX_BYTES = 2_000_000;

export async function historyFileName(avatar) {
    return `risuassistant_${await hashBytes(new TextEncoder().encode(String(avatar)))}.json`;
}

/** What is kept: the model's messages and what the panel shows (no functions, no page elements). */
function serialize(avatar, s) {
    const strip = (v) => {
        const out = { ...v };
        if (v.edits) out.edits = v.edits.map(({ undo, ...e }) => e);
        return out;
    };
    let messages = (s.messages ?? []).map(({ role, content, tool }) => ({ role, content, ...(tool ? { tool: true } : {}) }));
    let view = (s.view ?? []).map(strip);
    const make = () => JSON.stringify({ v: 1, avatar, savedAt: Date.now(), turnStart: s.turnStart, failed: !!s.failed, messages, view });
    let json = make();
    // very long conversations: the oldest part goes first
    while (json.length > MAX_BYTES && (messages.length > 4 || view.length > 4)) {
        messages = messages.slice(Math.ceil(messages.length / 4));
        if (messages[0] && !messages[0].tool) messages.unshift({ role: 'user', content: '[older conversation removed to keep the history small]', tool: true });
        view = view.slice(Math.ceil(view.length / 4));
        s.turnStart = undefined;
        json = make();
    }
    return json;
}

export async function loadHistory(avatar) {
    try {
        const r = await fetch(`/user/files/${await historyFileName(avatar)}`, { cache: 'no-store' });
        if (!r.ok) return null;
        const h = await r.json();
        if (h?.v !== 1 || h.avatar !== avatar) return null;
        return { messages: h.messages ?? [], view: h.view ?? [], turnStart: h.turnStart, failed: !!h.failed, restored: true };
    } catch { return null; }
}

const timers = new Map();
/** Saves a little later (several changes in a row become one save). */
export function saveHistorySoon(avatar, s, delay = 800) {
    clearTimeout(timers.get(avatar));
    timers.set(avatar, setTimeout(() => { timers.delete(avatar); saveHistory(avatar, s).catch(e => console.warn('[RisuCompat] assistant history', e)); }, delay));
}

export async function saveHistory(avatar, s) {
    const json = serialize(avatar, s);
    const res = await fetch('/api/files/upload', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ name: await historyFileName(avatar), data: bytesToBase64(new TextEncoder().encode(json)) }),
    });
    if (!res.ok) throw new Error(`saving the assistant history failed (${res.status})`);
}

export async function deleteHistory(avatar) {
    clearTimeout(timers.get(avatar));
    timers.delete(avatar);
    try {
        await fetch('/api/files/delete', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ path: `user/files/${await historyFileName(avatar)}` }) });
    } catch { /* nothing to delete */ }
}

/** History files of characters that still exist (for cleanup). */
export async function liveHistoryNames() {
    const names = new Set();
    for (const ch of ctx().characters ?? []) if (ch?.avatar) names.add((await historyFileName(ch.avatar)).toLowerCase());
    return names;
}
