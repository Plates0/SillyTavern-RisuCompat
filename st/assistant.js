// Bot assistant: a chat, separate from the roleplay, with an LLM that can
// read the current RisuAI bot (card, regex, triggers and Lua, lorebook,
// background, toggles, variables), see the extension's recent errors and the
// inspector's reports, and propose edits that are applied only after you
// approve them (and can be undone).

import { getCurrentSTCharacter, getRisuData, saveRisuData, markDirty, sync } from './bridge.js';
import { sendRisuRequest, profileForMode, listProfiles, explainRawReply } from './auxmodels.js';
import { getSettings, saveSettings } from './settings.js';
import { busyStart } from './perf.js';
import { copyText } from '../lib/crypto.js';
import { loadHistory, saveHistorySoon, deleteHistory } from './assisthistory.js';

const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CARD_KEYS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions', 'creator_notes'];
const REGEX_FIELDS = ['comment', 'in', 'out', 'type', 'flag'];
const LORE_FIELDS = ['comment', 'key', 'secondkey', 'content'];
const READ_CHUNK = 12000;
/** Context budget presets, in (estimated) tokens of conversation and bot text per request. */
export const SIZES = { small: 5000, normal: 10000, large: 30000 };
/**
 * Rough token count without a tokenizer: English and code are about 4
 * characters a token, Korean, Japanese and Chinese about 1 character a token.
 */
export function estTokens(text) {
    const t = String(text ?? '');
    let n = 0;
    for (let i = 0; i < t.length; i++) {
        const c = t.charCodeAt(i);
        n += c < 0x80 ? 0.25 : c >= 0x1100 && !(c >= 0xD800 && c <= 0xDFFF) ? 1 : 0.5;
    }
    return Math.ceil(n);
}
/** The budget the settings ask for (tokens). */
export function budgetTokens(override) {
    if (override) return override;
    const st = getSettings();
    if (st.assistantContextChars === 'custom') return Math.max(1000, Number(st.assistantContextTokens) || SIZES.normal);
    return SIZES[st.assistantContextChars] ?? SIZES.normal;
}
let curBudget = SIZES.normal; // set per request by ask()
// a share of the budget as characters, for cutting tool results (2 chars a token: between English and Korean)
const share = (f, min) => Math.max(min, Math.floor(curBudget * 2 * f));
const LORE_PAGE = 60;

/* ------------------------------------------------------------------ */
/* Bot access by path                                                   */
/* ------------------------------------------------------------------ */
function current() {
    const char = getCurrentSTCharacter();
    const rd = getRisuData(char);
    return { char, rd, id: ctx().characterId };
}

function cardValue(char, k) { return String(char?.[k] ?? char?.data?.[k] ?? ''); }

/** Modules active in this chat, in outline order, as stored (unfiltered). */
function activeModules() {
    const st = getSettings().modules ?? [];
    return (sync().__activeModules ?? []).map(a => st.find(m => m.id === a.id)).filter(Boolean);
}

/** Who uses a module: "on for all chats", the characters that enabled it, this chat. */
export function moduleUsers(id) {
    const s = getSettings();
    const c = ctx();
    if ((s.enabledModules ?? []).includes(id)) return { all: true, text: 'This module is on for all chats, so the change affects every bot.' };
    const names = (c.characters ?? []).filter(ch => getRisuData(ch)?.modules?.includes(id)).map(ch => ch.name);
    const chat = (c.chatMetadata?.risu_modules ?? []).includes(id);
    const shallow = (c.characters ?? []).some(ch => ch.shallow);
    const parts = [];
    if (names.length) parts.push(`used by ${names.length} bot${names.length === 1 ? '' : 's'}: ${names.slice(0, 6).join(', ')}${names.length > 6 ? '…' : ''}`);
    if (chat) parts.push('on for this chat');
    return { all: false, count: names.length, text: `This module is ${parts.join(', ') || 'not enabled anywhere right now'}. Every bot that uses it gets the change.${shallow ? ' (Characters SillyTavern hasn\'t fully loaded yet aren\'t counted.)' : ''}` };
}

/**
 * Parts of a bot or module. `src` is the object (character RisuAI data or a
 * module), `keys` the field names it uses, `change(fn)` builds the change.
 */
function containerPath(src, keys, change, p, base) {
    const n = (x) => Number(x) - 1;
    const json = (o) => JSON.stringify(o, null, 2);
    switch (p[0]) {
        case 'regex': {
            if (p[1] === 'new') return { kind: 'new', add: (o) => change((r) => { (r.regex ??= []).push({ comment: '', in: '', out: '', type: 'editdisplay', flag: 'g', ...o }); }) };
            const i = n(p[1]); const r = src.regex?.[i];
            if (!r) return null;
            if (!p[2]) return { kind: 'json', get: () => json(r), set: (v) => change((x) => { x.regex[i] = JSON.parse(v); }) };
            if (!REGEX_FIELDS.includes(p[2])) return null;
            return { kind: 'text', get: () => String(r[p[2]] ?? ''), set: (v) => change((x) => { x.regex[i][p[2]] = v; }) };
        }
        case 'trigger': {
            const K = keys.trigger;
            if (p[1] === 'new') return { kind: 'new', add: (o) => change((r) => { (r[K] ??= []).push({ comment: '', type: 'manual', conditions: [], effect: [], ...o }); }) };
            const i = n(p[1]); const t = src[K]?.[i];
            if (!t) return null;
            if (p[2] === 'lua') {
                const luas = (t.effect ?? []).map((e, k) => [e, k]).filter(([e]) => e.type === 'triggerlua');
                const which = luas[p[3] ? n(p[3]) : 0];
                if (!which) return null;
                const k = which[1];
                return { kind: 'code', get: () => String(t.effect[k].code ?? ''), set: (v) => change((x) => { x[K][i].effect[k].code = v; }) };
            }
            if (p[2]) return null;
            const shown = { ...t, effect: (t.effect ?? []).map((e, k) => (e.type === 'triggerlua' ? { ...e, code: `<Lua, ${String(e.code ?? '').length} characters: read ${base}trigger.${i + 1}.lua${luaIndex(t, k)}>` } : e)) };
            const restoreLua = (o, old) => {
                // Lua code is shown as a placeholder; keep the real code for those
                const oldLua = (old.effect ?? []).filter(e => e.type === 'triggerlua');
                let k = 0;
                o.effect = (o.effect ?? []).map(e => {
                    if (e.type !== 'triggerlua') return e;
                    const prev = oldLua[k++];
                    return /^<Lua, \d+ characters/.test(String(e.code ?? '')) ? { ...e, code: prev?.code ?? '' } : e;
                });
                return o;
            };
            return { kind: 'json', get: () => json(shown), set: (v) => change((x) => { x[K][i] = restoreLua(JSON.parse(v), x[K][i]); }) };
        }
        case 'lore': {
            if (p[1] === 'new') return { kind: 'new', add: (o) => change((r) => { (r.lorebook ??= []).push({ key: '', secondkey: '', comment: '', content: '', mode: 'normal', insertorder: 100, alwaysActive: false, selective: false, ...o }); }) };
            const i = n(p[1]); const e = src.lorebook?.[i];
            if (!e) return null;
            if (!p[2]) return { kind: 'json', get: () => json(e), set: (v) => change((x) => { x.lorebook[i] = JSON.parse(v); }) };
            if (!LORE_FIELDS.includes(p[2])) return null;
            return { kind: 'text', get: () => String(e[p[2]] ?? ''), set: (v) => change((x) => { x.lorebook[i][p[2]] = v; }) };
        }
        case 'background': return { kind: 'code', get: () => String(src[keys.background] ?? ''), set: (v) => change((x) => { x[keys.background] = v; }) };
        case 'assets': return { kind: 'text', get: () => assetNames(src.assets) || '(none)' };
    }
    return null;
}

/** Asset names, one per line (read-only: the files themselves can't be shown). */
function assetNames(list, emotions = []) {
    return [...(list ?? []).map(a => `asset ${a?.[0]} (${a?.[2] ?? ''})`), ...(emotions ?? []).map(a => `emotion ${a?.[0]}`)].join('\n');
}

/**
 * Resolves a path to { get(), set?(value), kind } or null.
 * Paths: card.<field>, card.alternate_greetings.<n>, regex.<n>[.<field>],
 * trigger.<n>[.lua[.<k>]], lore.<n>[.<field>], background, variables,
 * toggles, assets, and the same under module.<n>. (regex, trigger, lore,
 * background). Numbers are 1-based, as shown in the outline.
 */
export function resolvePath(path) {
    const { char, rd } = current();
    if (!char || !rd) return null;
    const p = String(path).trim().split('.');
    const n = (x) => Number(x) - 1;
    if (p[0] === 'module') {
        const m = activeModules()[n(p[1])];
        if (!m) return null;
        const r = containerPath(m, { trigger: 'trigger', background: 'backgroundEmbedding' }, (fn) => ({ module: { id: m.id, fn } }), p.slice(2), `module.${p[1]}.`);
        if (r) r.module = { id: m.id, name: m.name };
        return r;
    }
    switch (p[0]) {
        case 'card': {
            if (p[1] === 'alternate_greetings' && p[2] !== undefined) {
                const i = n(p[2]);
                const list = char.data?.alternate_greetings ?? [];
                if (!(i >= 0 && i < list.length)) return null;
                return { kind: 'text', get: () => String(list[i] ?? ''), set: (v) => ({ card: { alternate_greetings: list.map((g, k) => (k === i ? v : g)) } }) };
            }
            if (p[1] === 'name') return { kind: 'text', get: () => String(char.name ?? '') };
            if (!CARD_KEYS.includes(p[1])) return null;
            return { kind: 'text', get: () => cardValue(char, p[1]), set: (v) => ({ card: { [p[1]]: v } }) };
        }
        case 'regex': case 'trigger': case 'lore': case 'background':
            return containerPath(rd, { trigger: 'triggers', background: 'backgroundHTML' }, (fn) => ({ rd: fn }), p, '');
        case 'variables': return { kind: 'text', get: () => String(rd.defaultVariables ?? ''), set: (v) => ({ rd: (x) => { x.defaultVariables = v; } }) };
        case 'toggles': return { kind: 'text', get: () => String(rd.toggles ?? ''), set: (v) => ({ rd: (x) => { x.toggles = v; } }) };
        case 'assets': return { kind: 'text', get: () => assetNames(rd.assets, rd.emotions) || '(none)' };
    }
    return null;
}

/** slice() that never splits an emoji (surrogate pair) in half. */
function cut(text, from, to = text.length) {
    const isLow = (i) => { const c = text.charCodeAt(i); return c >= 0xDC00 && c <= 0xDFFF; };
    if (from > 0 && from < text.length && isLow(from)) from--;
    if (to > 0 && to < text.length && isLow(to)) to++;
    return text.slice(from, to);
}

function luaIndex(t, k) {
    const idx = (t.effect ?? []).slice(0, k + 1).filter(e => e.type === 'triggerlua').length;
    return idx > 1 ? `.${idx}` : '';
}

/** Table of contents of the bot for the model. */
export function outline(section = '', from = 1) {
    const { char, rd } = current();
    if (!char || !rd) return 'No RisuAI bot is open.';
    from = Math.max(1, Number(from) || 1);
    const lorePage = (list, prefix, extra = () => '') => {
        if (section) return; // a paged listing is built below
        list.slice(0, LORE_PAGE).forEach((e, i) => L.push(`  ${prefix}.${i + 1} "${e.comment ?? ''}" keys: ${cut(String(e.key ?? ''), 0, 60)}${extra(e)}, ${len(e.content)}`));
        if (list.length > LORE_PAGE) L.push(`  [${list.length - LORE_PAGE} more entries: >>> outline ${prefix} ${LORE_PAGE + 1}]`);
    };
    const L = [];
    if (section) {
        // ">>> outline lore 61" or ">>> outline module.2.lore 1": one page of a long lorebook
        const mm = /^module\.(\d+)\.lore$/.exec(section);
        const list = section === 'lore' ? rd.lorebook ?? [] : mm ? activeModules()[mm[1] - 1]?.lorebook ?? null : null;
        if (!list) return `Unknown outline section "${section}". Use "lore" or "module.N.lore".`;
        const len = (x) => `${String(x ?? '').length} chars`;
        const page = list.slice(from - 1, from - 1 + LORE_PAGE * 2);
        page.forEach((e, k) => L.push(`  ${section}.${from + k} "${e.comment ?? ''}" keys: ${cut(String(e.key ?? ''), 0, 60)}${e.alwaysActive ? ' (always active)' : ''}, ${len(e.content)}`));
        const next = from - 1 + LORE_PAGE * 2;
        return `${section} entries ${from}-${from - 1 + page.length} of ${list.length}:\n${L.join('\n')}${next < list.length ? `\n[more: >>> outline ${section} ${next + 1}]` : ''}`;
    }
    const len = (s) => `${String(s ?? '').length} chars`;
    L.push(`Bot "${char.name}"`);
    L.push('Card:');
    for (const k of CARD_KEYS) { const v = cardValue(char, k); if (v) L.push(`  card.${k} (${len(v)})`); }
    (char.data?.alternate_greetings ?? []).forEach((g, i) => L.push(`  card.alternate_greetings.${i + 1} (${len(g)})`));
    L.push(`Regex scripts (${rd.regex?.length ?? 0}):`);
    (rd.regex ?? []).forEach((r, i) => L.push(`  regex.${i + 1} "${r.comment ?? ''}" type ${r.type}, flag ${r.flag ?? ''}, in ${len(r.in)}, out ${len(r.out)}`));
    L.push(`Triggers (${rd.triggers?.length ?? 0}):`);
    (rd.triggers ?? []).forEach((t, i) => {
        const effects = (t.effect ?? []).map(e => e.type);
        const lua = (t.effect ?? []).filter(e => e.type === 'triggerlua');
        L.push(`  trigger.${i + 1} "${t.comment ?? ''}" type ${t.type}, effects: ${effects.join(', ') || 'none'}${lua.length ? `; Lua: ${lua.map((e, k) => `trigger.${i + 1}.lua${lua.length > 1 ? '.' + (k + 1) : ''} (${len(e.code)})`).join(', ')}` : ''}`);
    });
    L.push(`Lorebook (${rd.lorebook?.length ?? 0}):`);
    lorePage(rd.lorebook ?? [], 'lore', e => e.alwaysActive ? ' (always active)' : '');
    if (rd.backgroundHTML) L.push(`background (${len(rd.backgroundHTML)}): HTML/CSS shown behind the chat`);
    if (rd.defaultVariables) L.push(`variables (${len(rd.defaultVariables)}): default variables, name=value lines`);
    if (rd.toggles) L.push(`toggles (${len(rd.toggles)}): toggle definitions`);
    if ((rd.assets?.length ?? 0) + (rd.emotions?.length ?? 0)) L.push(`assets: ${rd.assets?.length ?? 0} assets, ${rd.emotions?.length ?? 0} emotion images (names only)`);
    activeModules().forEach((m, j) => {
        const b = `module.${j + 1}`;
        const u = moduleUsers(m.id);
        L.push(`${b} "${m.name}" (a module: shared, ${u.all ? 'on for all chats' : `${u.count} bot(s) use it`}; editing it changes every bot that uses it):`);
        (m.regex ?? []).forEach((r, i) => L.push(`  ${b}.regex.${i + 1} "${r.comment ?? ''}" type ${r.type}, in ${len(r.in)}, out ${len(r.out)}`));
        (m.trigger ?? []).forEach((t, i) => {
            const lua = (t.effect ?? []).filter(e => e.type === 'triggerlua');
            L.push(`  ${b}.trigger.${i + 1} "${t.comment ?? ''}" type ${t.type}, effects: ${(t.effect ?? []).map(e => e.type).join(', ') || 'none'}${lua.length ? `; Lua: ${lua.map((e, k) => `${b}.trigger.${i + 1}.lua${lua.length > 1 ? '.' + (k + 1) : ''} (${len(e.code)})`).join(', ')}` : ''}`);
        });
        lorePage(m.lorebook ?? [], `${b}.lore`);
        if (m.backgroundEmbedding) L.push(`  ${b}.background (${len(m.backgroundEmbedding)})`);
        if (m.assets?.length) L.push(`  ${b}.assets: ${m.assets.length} images/files (names only: >>> read ${b}.assets, or >>> search for a name)`);
    });
    return L.join('\n');
}

function readTool(path, offset = 0) {
    const r = resolvePath(path);
    if (!r?.get) return `No such part: ${path}. Use the paths from the outline.`;
    const text = r.get();
    const from = Math.max(0, Number(offset) || 0);
    // a bigger context budget reads more at once (fewer rounds, so fewer requests)
    const size = Math.min(Math.max(READ_CHUNK, share(0.5, 3000)), 400000);
    let chunk = cut(text, from, from + size);
    if (r.kind === 'code') {
        const startLine = text.slice(0, from).split('\n').length;
        chunk = chunk.split('\n').map((l, k) => `${startLine + k}| ${l}`).join('\n');
    }
    const more = from + size < text.length ? `\n[continues: >>> read ${path} ${from + size}]` : '';
    const jsonNote = r.kind === 'json' && /(^|\.)lore\.\d+$/.test(path) ? `, JSON view: to change the entry's text, read and edit ${path}.content, which shows it as it is` : '';
    return `${path}${from ? ` from ${from}` : ''} (${text.length} chars${r.kind === 'code' ? ', line numbers added for reference, they are not part of the text' : ''}${jsonNote}${r.set ? '' : ', read only'}):\n${chunk}${more}`;
}

/** Parts the user can attach to a question: { path, label, group, size }. */
export function pickableParts() {
    const { char, rd } = current();
    if (!char || !rd) return [];
    const out = [];
    const add = (group, path, label) => { const t = partText(path); if (t != null && t.length) out.push({ group, path, label, size: t.length }); };
    for (const k of CARD_KEYS) add('Card', `card.${k}`, k.replace(/_/g, ' '));
    (char.data?.alternate_greetings ?? []).forEach((g, i) => add('Card', `card.alternate_greetings.${i + 1}`, `greeting ${i + 2}`));
    add('Bot', 'background', 'background (HTML/CSS)');
    add('Bot', 'variables', 'default variables');
    add('Bot', 'toggles', 'toggles');
    const items = (src, prefix, group) => {
        (src.regex ?? []).forEach((r, i) => add(`${group}: regex`, `${prefix}regex.${i + 1}`, `${i + 1}. ${r.comment || '(no name)'} · ${r.type}`));
        (src.triggers ?? src.trigger ?? []).forEach((t, i) => add(`${group}: triggers`, `${prefix}trigger.${i + 1}`, `${i + 1}. ${t.comment || '(no name)'} · ${t.type}${(t.effect ?? []).some(e => e.type === 'triggerlua') ? ' · Lua' : ''}`));
        (src.lorebook ?? []).forEach((e, i) => add(`${group}: lorebook`, `${prefix}lore.${i + 1}`, `${i + 1}. ${e.comment || String(e.key ?? '').slice(0, 40) || '(no name)'}`));
    };
    items(rd, '', 'Bot');
    activeModules().forEach((m, j) => {
        items(m, `module.${j + 1}.`, `Module ${m.name}`);
        add(`Module ${m.name}`, `module.${j + 1}.background`, 'background');
    });
    return out;
}

/** The full text of a part for attaching (a trigger with its Lua code). */
function partText(path) {
    const r = resolvePath(path);
    if (!r?.get) return null;
    let t = r.get();
    const m = /^(module\.\d+\.)?trigger\.(\d+)$/.exec(path);
    if (m) {
        for (let k = 1; ; k++) {
            const lua = resolvePath(`${path}.lua${k > 1 ? '.' + k : ''}`);
            if (!lua?.get) break;
            t += `\n--- ${path}.lua${k > 1 ? '.' + k : ''} ---\n${lua.get()}`;
        }
    }
    return t;
}

/** The attached parts as one tool-like message, cut to fit the budget. */
export function partsBlock(paths, budget = budgetTokens()) {
    const room = Math.floor(budget * 0.7);
    const L = [], skipped = [];
    let used = 0;
    for (const p of paths) {
        const t = partText(p);
        if (t == null || !t.length) continue;
        const tok = estTokens(t);
        if (used + tok > room && L.length) { skipped.push(p); continue; }
        used += tok;
        L.push(`=== ${p} (${t.length} chars, full text) ===\n${t}`);
    }
    return `The user attached these parts of the bot to the question (full text, no need to read them again; edit them with their paths):\n\n${L.join('\n\n')}${skipped.length ? `\n\n(Too big to attach with the context budget, read them if needed: ${skipped.join(', ')})` : ''}`;
}

function allParts() {
    const { char, rd } = current();
    const parts = [];
    if (!char || !rd) return parts;
    for (const k of CARD_KEYS) parts.push([`card.${k}`, cardValue(char, k)]);
    (char.data?.alternate_greetings ?? []).forEach((g, i) => parts.push([`card.alternate_greetings.${i + 1}`, String(g ?? '')]));
    (rd.regex ?? []).forEach((r, i) => REGEX_FIELDS.forEach(f => parts.push([`regex.${i + 1}.${f}`, String(r[f] ?? '')])));
    (rd.triggers ?? []).forEach((t, i) => {
        parts.push([`trigger.${i + 1}`, resolvePath(`trigger.${i + 1}`).get()]);
        (t.effect ?? []).filter(e => e.type === 'triggerlua').forEach((e, k, a) => parts.push([`trigger.${i + 1}.lua${a.length > 1 ? '.' + (k + 1) : ''}`, String(e.code ?? '')]));
    });
    (rd.lorebook ?? []).forEach((e, i) => LORE_FIELDS.forEach(f => parts.push([`lore.${i + 1}.${f}`, String(e[f] ?? '')])));
    parts.push(['background', String(rd.backgroundHTML ?? '')], ['variables', String(rd.defaultVariables ?? '')], ['toggles', String(rd.toggles ?? '')]);
    if ((rd.assets?.length ?? 0) + (rd.emotions?.length ?? 0)) parts.push(['assets', assetNames(rd.assets, rd.emotions)]);
    activeModules().forEach((m, j) => {
        const b = `module.${j + 1}`;
        (m.regex ?? []).forEach((r, i) => REGEX_FIELDS.forEach(f => parts.push([`${b}.regex.${i + 1}.${f}`, String(r[f] ?? '')])));
        (m.trigger ?? []).forEach((t, i) => {
            parts.push([`${b}.trigger.${i + 1}`, resolvePath(`${b}.trigger.${i + 1}`).get()]);
            (t.effect ?? []).filter(e => e.type === 'triggerlua').forEach((e, k, a) => parts.push([`${b}.trigger.${i + 1}.lua${a.length > 1 ? '.' + (k + 1) : ''}`, String(e.code ?? '')]));
        });
        (m.lorebook ?? []).forEach((e, i) => LORE_FIELDS.forEach(f => parts.push([`${b}.lore.${i + 1}.${f}`, String(e[f] ?? '')])));
        parts.push([`${b}.background`, String(m.backgroundEmbedding ?? '')]);
        if (m.assets?.length) parts.push([`${b}.assets`, assetNames(m.assets)]);
    });
    return parts;
}

function searchTool(query) {
    let test;
    const q = String(query).trim();
    const m = /^\/(.+)\/([a-z]*)$/.exec(q);
    try { test = m ? new RegExp(m[1], m[2].replace('g', '') || 'i') : null; } catch (e) { return `Bad regex: ${e.message}`; }
    const lower = q.toLowerCase();
    const hits = [];
    const max = curBudget <= SIZES.small ? 12 : curBudget <= SIZES.normal ? 20 : 40;
    const before = curBudget <= SIZES.small ? 50 : 80, after = curBudget <= SIZES.small ? 70 : 100;
    for (const [path, text] of allParts()) {
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && hits.length < max; i++) {
            const line = lines[i];
            const at = test ? line.search(test) : line.toLowerCase().indexOf(lower);
            if (at < 0) continue;
            // a window around the match (long HTML lines would hide it otherwise)
            const from = Math.max(0, at - before), to = Math.min(line.length, at + Math.max(q.length, 20) + after);
            hits.push(`${path} line ${i + 1}: ${from > 0 ? '…' : ''}${cut(line, from, to).trim()}${to < line.length ? '…' : ''}`);
        }
        if (hits.length >= max) break;
    }
    return hits.length ? `Search "${q}" (${hits.length >= max ? `first ${max} hits; search for something more specific to see others` : `${hits.length} hits`}):\n${hits.join('\n')}` : `Search "${q}": no hits.`;
}

async function errorsTool() {
    const { getRecentLog } = await import('./ui.js');
    const { getLastInspectReport } = await import('./inspect.js');
    const log = getRecentLog();
    const rep = getLastInspectReport();
    return [
        `Recent extension errors:\n${log.errors.length ? log.errors.join('\n') : 'none'}`,
        `Recent warnings:\n${log.warnings.length ? log.warnings.slice(-8).join('\n') : 'none'}`,
        rep ? `Last inspector report:\n${rep}` : 'No inspector report yet (the user can tap "Inspect" and then an element).',
    ].join('\n\n');
}

/* ------------------------------------------------------------------ */
/* Edits                                                                */
/* ------------------------------------------------------------------ */
const EDIT_RE = /=====\[EDIT ([^\]\n]+)\]=====\r?\n([\s\S]*?)\r?\n=====\[END\]=====/g;

/** Edit proposals in a reply: [{ path, mode: 'set'|'replace', find?, text }]. */
export function parseEdits(reply) {
    const out = [];
    for (const m of String(reply).matchAll(EDIT_RE)) {
        const path = m[1].trim();
        const body = m[2];
        if (/^SET:\r?\n/.test(body)) out.push({ path, mode: 'set', text: body.replace(/^SET:\r?\n/, '') });
        else {
            const f = /^FIND:\r?\n([\s\S]*?)\r?\nREPLACE:\r?\n([\s\S]*)$/.exec(body);
            if (f) out.push({ path, mode: 'replace', find: f[1], text: f[2] });
            else out.push({ path, mode: 'invalid', text: body });
        }
    }
    return out;
}

/**
 * Finds the FIND text of an edit in a part, forgiving the ways models copy
 * text: line numbers from a code view, JSON escapes (\\n, \\") copied from
 * an entry's JSON view into its plain text or the other way round, Windows
 * line breaks in the original, and different spacing or line wrapping.
 * Returns { count, at, find, replace } (find = the text as it is in the part).
 */
export function locateFind(before, find, replace, kind) {
    const count = (f) => (f ? before.split(f).length - 1 : 0);
    const unJson = (x) => { try { return JSON.parse(`"${x.replace(/\r?\n/g, '\\n').replace(/(^|[^\\])"/g, '$1\\"')}"`); } catch { return null; } };
    const toJson = (x) => JSON.stringify(x).slice(1, -1);
    const stripNums = (x) => x.replace(/^\d+\| /gm, '');
    const crlf = (x) => x.replace(/\r?\n/g, '\r\n');
    const tries = [[find, replace], [stripNums(find), stripNums(replace)]];
    if (kind !== 'json' && /\\[nrt"\\u]/.test(find)) { const f = unJson(find), t = unJson(replace); if (f != null && t != null) tries.push([f, t]); }
    if (kind === 'json') tries.push([toJson(find), toJson(replace)], [toJson(stripNums(find)), toJson(stripNums(replace))]);
    if (before.includes('\r\n')) for (const [f, t] of [...tries]) tries.push([crlf(f), crlf(t)]);
    for (const [f, t] of tries) {
        const n = count(f);
        if (n) return { count: n, at: before.indexOf(f), find: f, replace: t };
    }
    // last resort: same words, any spacing / line breaks (must still be unique)
    const words = stripNums(find).trim();
    if (words.length >= 12) {
        const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const parts = (kind === 'json' ? toJson(words).replace(/\\[nrt]/g, ' ') : words).split(/\s+/).filter(Boolean).map(esc);
        let re;
        try { re = new RegExp(parts.join(kind === 'json' ? '(?:\\s|\\\\[nrt])+' : '\\s+'), 'g'); } catch { re = null; }
        const all = re ? [...before.matchAll(re)] : [];
        if (all.length) {
            const t = kind === 'json' ? toJson(stripNums(replace)) : stripNums(replace);
            return { count: all.length, at: all[0].index, find: all[0][0], replace: before.includes('\r\n') && kind !== 'json' ? crlf(t) : t };
        }
    }
    return { count: 0 };
}

/** Works out an edit: { ok, before, after, error }. */
export function prepareEdit(edit) {
    const r = resolvePath(edit.path);
    if (!r) return { ok: false, error: `Unknown path ${edit.path}.` };
    if (edit.mode === 'invalid') return { ok: false, error: 'The edit block wasn\'t in the SET: or FIND:/REPLACE: form.' };
    if (r.kind === 'new') {
        try { const o = JSON.parse(edit.text); return { ok: true, before: '', after: JSON.stringify(o, null, 2), apply: r.add(o), module: r.module ? { ...r.module, users: moduleUsers(r.module.id) } : null }; }
        catch (e) { return { ok: false, error: `New item isn't valid JSON: ${e.message}` }; }
    }
    if (!r.set) return { ok: false, error: `${edit.path} is read only.` };
    const before = r.get();
    let after;
    if (edit.mode === 'set') after = edit.text;
    else {
        if (!edit.find) return { ok: false, error: 'FIND is empty.' };
        const hit = locateFind(before, edit.find, edit.text, r.kind);
        if (hit.count === 0) return { ok: false, error: 'The FIND text isn\'t in that part (it must match exactly). Ask the assistant to read it again and retry.' };
        if (hit.count > 1) return { ok: false, error: `The FIND text appears ${hit.count} times; it must be unique. Ask the assistant to include more surrounding text.` };
        after = before.slice(0, hit.at) + hit.replace + before.slice(hit.at + hit.find.length);
    }
    if (r.kind === 'json') { try { JSON.parse(after); } catch (e) { return { ok: false, error: `The result isn't valid JSON: ${e.message}` }; } }
    if (edit.path.startsWith('regex.') && edit.path.endsWith('.in')) { try { new RegExp(after); } catch (e) { return { ok: false, error: `The new pattern doesn't compile: ${e.message}` }; } }
    if (after === before) return { ok: false, error: 'The edit changes nothing.' };
    return { ok: true, before, after, apply: r.set(after), module: r.module ? { ...r.module, users: moduleUsers(r.module.id) } : null };
}

async function writeChange(change) {
    const { char, rd, id } = current();
    if (!char || !rd) throw new Error('The bot is no longer open.');
    if (change.card) {
        const { saveCardFields } = await import('./editor.js');
        await saveCardFields(id, change.card);
    }
    if (change.rd) {
        const copy = structuredClone(rd);
        change.rd(copy);
        await saveRisuData(copy, id);
    }
    if (change.module) {
        const s = getSettings();
        const idx = (s.modules ?? []).findIndex(m => m.id === change.module.id);
        if (idx < 0) throw new Error('That module no longer exists.');
        const copy = structuredClone(s.modules[idx]);
        if (change.module.fn) change.module.fn(copy);
        if (change.module.replace) Object.assign(copy, structuredClone(change.module.replace));
        s.modules[idx] = copy;
        saveSettings();
    }
    markDirty();
    const { rerenderAllSoon, renderBackground, refreshAssetCache } = await import('./render.js');
    refreshAssetCache();
    rerenderAllSoon(30, { hard: true });
    renderBackground();
}

/**
 * Edits applied before a reload lost their undo function: undo writes the
 * old text back, as long as nothing changed that part since.
 */
function reviveUndo(h) {
    for (const v of h.view ?? []) for (const e of v.edits ?? []) {
        if (e.state !== 'applied' || typeof e.before !== 'string' || e.before === '' || e.undo) continue;
        e.undo = async () => {
            const r = resolvePath(e.path);
            if (!r?.get || r.get() !== e.after) throw new Error(`${e.path} has changed since, so it can't be undone safely.`);
            await applyEdit({ path: e.path, mode: 'set', text: e.before });
        };
    }
}

/** Applies a prepared edit; returns an undo function. */
export async function applyEdit(edit) {
    const prep = prepareEdit(edit);
    if (!prep.ok) throw new Error(prep.error);
    const { rd } = current();
    const snapshot = structuredClone(rd);
    const modBefore = prep.apply.module ? structuredClone((getSettings().modules ?? []).find(m => m.id === prep.apply.module.id)) : null;
    const cardBefore = edit.path.startsWith('card.') ? resolvePath(edit.path).get() : null;
    await writeChange(prep.apply);
    return async () => {
        if (modBefore) await writeChange({ module: { id: modBefore.id, fn: (x) => { for (const k of Object.keys(x)) delete x[k]; Object.assign(x, structuredClone(modBefore)); } } });
        else if (edit.path.startsWith('card.')) await writeChange(resolvePath(edit.path).set(cardBefore));
        else await writeChange({ rd: (x) => { for (const k of Object.keys(x)) delete x[k]; Object.assign(x, structuredClone(snapshot)); } });
    };
}

/** Compact line diff: common start/end trimmed, 2 lines of context. */
export function diffLines(a, b) {
    const A = String(a).split('\n'), B = String(b).split('\n');
    let s = 0;
    while (s < A.length && s < B.length && A[s] === B[s]) s++;
    let e = 0;
    while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
    const ctxA = Math.max(0, s - 2);
    const out = [];
    if (ctxA > 0) out.push({ t: 'skip', text: `… ${ctxA} unchanged line(s)` });
    for (let i = ctxA; i < s; i++) out.push({ t: 'same', text: A[i] });
    for (let i = s; i < A.length - e; i++) out.push({ t: 'del', text: A[i] });
    for (let i = s; i < B.length - e; i++) out.push({ t: 'add', text: B[i] });
    for (let i = A.length - e; i < Math.min(A.length, A.length - e + 2); i++) out.push({ t: 'same', text: A[i] });
    const rest = A.length - Math.min(A.length, A.length - e + 2);
    if (rest > 0) out.push({ t: 'skip', text: `… ${rest} unchanged line(s)` });
    return out;
}

/* ------------------------------------------------------------------ */
/* Conversation with the model                                          */
/* ------------------------------------------------------------------ */
function systemPrompt() {
    return `You are the bot assistant inside SillyTavern's "RisuAI Compatibility" extension. You help the user understand, debug and change a RisuAI character ("bot") that runs in SillyTavern through this extension.

How RisuAI bots work (as this extension runs them):
- Card text uses CBS macros like {{getvar::x}}, {{setvar::x::1}}, {{#if ...}}...{{/if}}.
- Regex scripts: "in" is a pattern, "out" its replacement; type editinput (user text), editoutput (model reply), editprocess (prompt), editdisplay (what is shown only). Display regex often builds HTML/CSS status panels.
- Triggers run on start/input/output/display/request or "manual". A button with risu-trigger="NAME" runs the manual trigger whose comment is NAME, and also runs every Lua trigger with NAME as the mode, which calls the Lua global function NAME(triggerId) if it exists (e.g. function NAME(id) or _G["NAME"] = function, also built in loops like _G["shop_" .. i]). risu-id passes {{trigger_id}}. risu-btn="X" calls the Lua function onButtonClick; forms with risu-form call onFormSubmit. Scripts and onclick in HTML are removed, so other interactivity must be CSS (:checked, :hover, <details>).
- Lua (Lua 5.4) uses RisuAI's API (getChatVar/setChatVar, listenEdit, alertNormal...).
- The background embedding is HTML/CSS shown behind the chat. Only messages near the screen are rendered; ids are shared by the whole page, so the same id repeated in many messages only works for the first one.

You can't see the bot directly. To look at it, reply with tool lines only, one per line:
>>> outline   (or: >>> outline lore 61, for the next page of a long lorebook)
>>> read <path> [offset]
>>> search <text or /regex/i>
>>> errors
You then get the results and continue. Paths come from the outline (numbers start at 1). "errors" shows the extension's recent errors and the last inspector report.

To change the bot, propose edits. Nothing changes until the user presses Apply:
=====[EDIT <path>]=====
FIND:
<text copied exactly from a read result, without the "12| " line numbers>
REPLACE:
<new text>
=====[END]=====
Or replace a whole part with "SET:" on the first line instead of FIND/REPLACE. New items: path regex.new, lore.new or trigger.new (or module.N.regex.new…) with SET: and a JSON object.
Modules (module.N…) are shared: one module can be on for many bots or for all chats, so an edit there changes all of them. Prefer fixing the bot itself; when the fix belongs in a module, say so clearly.

${requestRule()} Always put tool lines and answers in the reply text itself, never only in your thinking. If you want to look something up, put the tool lines in that same reply: don't announce a lookup and stop. Rules: read before you edit, and keep FIND short but unique. For a lorebook entry's text, read and edit lore.N.content (not the JSON of lore.N), and copy FIND from what you read. Keep edits minimal and explain them briefly. Don't guess at code you haven't read. If something looks like a limitation of the extension rather than the bot, say so.

When the bot itself looks fine: don't keep searching or guessing. After a reasonable look (the parts involved read, the errors checked, usually no more than 4 or 5 lookup rounds), say plainly that you found nothing wrong in the bot, and that the cause is probably elsewhere. Then list the likely places, most likely first, each with a quick way to check it:
- this extension (it recreates RisuAI inside SillyTavern and some things behave differently): check whether the same bot works in RisuAI itself, and use the inspector's "Run it and watch" on the element;
- other SillyTavern extensions or themes (custom CSS, other extensions changing messages or clicks): turn them off and try again;
- SillyTavern settings (for example message formatting, "Show background embeddings", the extension's own settings);
- the browser or device (Safari and phones behave differently; layout on small screens: the hub's phone/tablet layout): try another browser or device;
- something the bot expects that isn't there (a variable set by an earlier message, an asset, a module).
Say which of these fit what you saw, and why. A clear "the bot is fine, look here instead" is a good answer: it saves the user from trying model after model.

Answer in the user's language, concisely.`;
}

const sessions = new Map(); // avatar → { messages: [{ role, content, ui? }], view: [] }

function session(avatar) {
    if (!sessions.has(avatar)) sessions.set(avatar, { messages: [], view: [] });
    return sessions.get(avatar);
}

const TOOL_RE = /^>>>\s*(outline|read|search|errors)\b[ \t]*(.*)$/gm;

async function runTools(reply) {
    const out = [];
    for (const m of reply.matchAll(TOOL_RE)) {
        const [, cmd, rest] = m;
        if (cmd === 'outline') { const [sec, off] = rest.trim().split(/\s+/); out.push(outline(sec ?? '', off)); }
        else if (cmd === 'read') { const [path, off] = rest.trim().split(/\s+/); out.push(readTool(path, off)); }
        else if (cmd === 'search') out.push(searchTool(rest));
        else if (cmd === 'errors') out.push(await errorsTool());
    }
    // all results of one round share a cap, so one round can't blow up the request
    const cap = share(0.6, 6000);
    let total = out.reduce((n, r) => n + r.length, 0);
    if (total > cap) {
        const each = Math.max(1500, Math.floor(cap / out.length));
        return out.map(r => r.length > each ? `${cut(r, 0, each)}\n[cut to keep the request small; read a smaller part or search for something more specific]` : r);
    }
    return out;
}

/** Joins consecutive messages of the same role (some providers reject two user messages in a row). */
function mergeRoles(messages) {
    const out = [];
    for (const m of messages) {
        const last = out.at(-1);
        if (last && last.role === m.role) last.content += '\n\n' + m.content;
        else out.push({ role: m.role, content: m.content });
    }
    return out;
}

/**
 * Keeps the history within budget: old tool results go first (the newest one
 * and the outline last), then old conversation turns are shortened.
 */
function trimHistory(messages, budget = SIZES.normal) {
    const tok = (m) => (m._tok ??= estTokens(m.content));
    const setText = (m, text) => { m.content = text; m._tok = undefined; };
    let total = messages.reduce((n, m) => n + tok(m), 0);
    if (total <= budget) return total;
    const lastTool = messages.findLastIndex(m => m.tool);
    const replace = (m, text) => { total -= tok(m); setText(m, text); total += tok(m); };
    messages.forEach((m, i) => { if (total > budget && m.tool && i > 0 && i !== lastTool && m.content.length > 300) replace(m, '[older tool result removed to save space; look it up again if needed]'); });
    if (total > budget && messages[0]?.tool && lastTool !== 0 && messages[0].content.length > 300) replace(messages[0], '[outline removed to save space: >>> outline to see it again]');
    // still too big: shorten old turns (not the last four messages)
    for (let i = 0; i < messages.length - 4 && total > budget; i++) {
        const m = messages[i];
        if (m.content.length > 2000) replace(m, `${cut(m.content, 0, 1500)}\n[…shortened]`);
    }
    // the newest tool result last of all
    if (total > budget && lastTool > 0) {
        const m = messages[lastTool];
        const roomTok = Math.max(800, tok(m) - (total - budget));
        if (roomTok < tok(m)) replace(m, `${cut(m.content, 0, Math.floor(m.content.length * roomTok / tok(m)))}\n[cut to keep the request small]`);
    }
    return total;
}

const usedTokensFor = (override) => override || Number(getSettings().assistantMaxTokens) || 8000;
/** Requests one question may use (each lookup round is one request). */
export const maxRequests = () => Math.min(8, Math.max(1, Math.round(Number(getSettings().assistantMaxRequests) || 8)));
function requestRule() {
    const n = maxRequests();
    if (n >= 5) return 'Ask for only what you need: one or two lookups per round, short searches.';
    return `Requests are limited: you have at most ${n} request${n === 1 ? '' : 's'} for each question of the user, and every lookup round uses one. So ask for everything you may need in one round (several tool lines at once: the parts involved, and a search or two), then answer. Don't spend a round on a single lookup when you can see you'll need more.`;
}
const LAST_ROUND = '(This was your last lookup round for this question: answer now with what you have, and don\'t ask for more lookups. The user can say "Continue" to let you look further.)';

/** The model's thinking from a raw provider reply, if any. */
function reasoningOf(raw) {
    try {
        const m = JSON.parse(raw)?.choices?.[0]?.message ?? {};
        return String(m.reasoning_content ?? m.reasoning ?? '');
    } catch { return ''; }
}

/** The request with a reminder that the reply itself must have the text. */
function nudged(req) {
    const out = req.map(m => ({ ...m }));
    const last = out.at(-1);
    last.content += '\n\n(Your previous reply was empty: you only thought about it. Now write your tool lines or your answer as the reply text itself.)';
    return out;
}

/**
 * One user turn: asks the model, runs the tools it asks for (up to 8 rounds),
 * and returns the final reply with its edit proposals.
 */
export async function ask(avatar, text, { onStep, signal, retry = false, budget = 0, maxTokens = 0, parts = [] } = {}) {
    const s = session(avatar);
    // Retrying, or a new question after a failed turn: forget what the failed
    // turn added (its question and half-done lookups).
    if ((retry || s.failed) && s.turnStart !== undefined) s.messages.length = s.turnStart;
    s.failed = false;
    curBudget = budgetTokens(budget);
    if (!s.messages.length) s.messages.push({ role: 'user', content: `Outline of the bot:\n${outline()}`, tool: true });
    s.turnStart = s.messages.length;
    if (parts?.length) s.messages.push({ role: 'user', content: partsBlock(parts, curBudget), tool: true });
    const limit = maxRequests();
    s.messages.push({ role: 'user', content: limit === 1 ? `${text}\n\n(Only one request is allowed per question: answer from the outline and what you've already read, without lookups.)` : text });
    const usage = { requests: 0, tokens: 0 };
    const opts = { maxTokens: usedTokensFor(maxTokens), onRetry: () => { usage.requests++; usage.tokens += usage.last ?? 0; }, onFallback: () => { usage.requests++; usage.tokens += usage.last ?? 0; } };
    const withUsage = (e) => Object.assign(e, { usage: { requests: usage.requests, tokens: usage.tokens } });
    for (let round = 0; round < 8; round++) {
        if (signal?.aborted) { s.failed = true; throw Object.assign(new Error('Stopped.'), { stopped: true, round }); }
        trimHistory(s.messages, curBudget);
        const req = [{ role: 'system', content: systemPrompt() }, ...mergeRoles(s.messages)];
        s.lastRequest = req.map(m => ({ role: m.role, chars: m.content.length, tokens: estTokens(m.content) }));
        s.lastRequest.maxTokens = opts.maxTokens;
        let reply = '';
        // Some models (Gemini especially) now and then answer with thinking
        // only and an empty text. Ask again, then nudge, before giving up.
        for (let attempt = 0; ; attempt++) {
            let raw = '';
            usage.requests++;
            usage.last = req.reduce((n, m) => n + estTokens(m.content), 0);
            usage.tokens += usage.last;
            try {
                const out = String(await sendRisuRequest(attempt < 2 ? req : nudged(req), 'assistant', { ...opts, signal, capture: 'bot assistant inside SillyTavern' }) ?? '');
                reply = out.replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '').trim();
                if (reply) break;
            } catch (e) {
                if (e?.stopped || signal?.aborted) { s.failed = true; throw Object.assign(new Error('Stopped.'), { stopped: true, round }); }
                raw = e.raw ?? '';
                s.lastRaw = raw;
                const empty = /no message generated|empty (reply|response)/i.test(e.message);
                // the plan may still be in the thinking: use its tool lines or edits
                const thought = reasoningOf(raw);
                if (empty && thought && (TOOL_RE.test(thought) || EDIT_RE.test(thought))) { TOOL_RE.lastIndex = 0; EDIT_RE.lastIndex = 0; reply = thought.trim(); break; }
                TOOL_RE.lastIndex = 0; EDIT_RE.lastIndex = 0;
                if (!empty || attempt >= 2 || signal?.aborted || usage.requests >= limit + 1) {
                    s.failed = true;
                    throw withUsage(Object.assign(new Error(e.message), { round, raw, status: e.status, attempts: attempt + 1, chars: req.reduce((n, m) => n + m.content.length, 0), tokens: req.reduce((n, m) => n + estTokens(m.content), 0) }));
                }
            }
            if (attempt >= 2) s.failed = true;
            if (attempt >= 2 || usage.requests >= limit + 1) { s.failed = true; throw withUsage(Object.assign(new Error('No message generated'), { round, raw, attempts: attempt + 1, chars: req.reduce((n, m) => n + m.content.length, 0), tokens: req.reduce((n, m) => n + estTokens(m.content), 0) })); }
            onStep?.([attempt === 0 ? 'empty reply (only thinking), asking again' : 'empty again, asking it to write the reply out'], true);
        }
        s.messages.push({ role: 'assistant', content: reply });
        const tools = [...reply.matchAll(TOOL_RE)];
        const out = { requests: usage.requests, tokens: usage.tokens };
        if (!tools.length) return { text: reply.replace(TOOL_RE, '').trim(), edits: parseEdits(reply), usage: out };
        if (round === 7 || usage.requests >= limit) {
            const text = reply.replace(TOOL_RE, '').trim();
            return { text: `${text ? text + '\n\n' : ''}(It wanted to look up more, but this question reached its limit of ${limit} request${limit === 1 ? '' : 's'}. Say "Continue" to let it look further.)`, edits: parseEdits(reply), usage: out };
        }
        onStep?.(tools.map(t => `${t[1]} ${t[2]}`.trim()));
        const results = await runTools(reply);
        const last = usage.requests >= limit - 1;
        s.messages.push({ role: 'user', content: `Tool results:\n\n${results.join('\n\n---\n\n')}${last ? `\n\n${LAST_ROUND}` : ''}`, tool: true });
    }
    return { text: '', edits: [] };
}

/* ------------------------------------------------------------------ */
/* Panel                                                                */
/* ------------------------------------------------------------------ */
function formatText(t) {
    const parts = String(t).split(/```[\w-]*\n?([\s\S]*?)```/);
    return parts.map((p, i) => (i % 2 ? `<pre class="risu-as-code">${esc(p)}</pre>` : esc(p).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>'))).join('');
}

function modelName() {
    const id = profileForMode('assistant');
    const p = id ? listProfiles().find(x => x.id === id) : null;
    return p ? p.name : 'main connection';
}

let panel = null;

export async function openAssistant({ attach = null, prompt = '' } = {}) {
    const { char, rd } = current();
    if (!char || !rd) { globalThis.toastr?.info('Open a chat with a RisuAI bot first.'); return; }
    const avatar = char.avatar;
    // the conversation from before a reload (kept in a file, see assisthistory.js)
    if (!sessions.has(avatar)) {
        const h = await loadHistory(avatar);
        if (h) { reviveUndo(h); sessions.set(avatar, h); }
    }
    const s = session(avatar);
    const persist = () => saveHistorySoon(avatar, s);
    panel?.remove();
    panel = document.createElement('div');
    panel.id = 'risu-assistant';
    panel.className = 'risu-as';
    panel.innerHTML = `
<div class="risu-as-head">
  <i class="fa-solid fa-comments"></i><b>Bot assistant</b><span class="risu-as-state"></span><span class="risu-as-sub" title="${esc(char.name)} · ${esc(modelName())}"><span class="risu-as-botname">${esc(char.name)}</span><span class="risu-as-model">${esc(modelName())}</span></span>
  <div class="risu-as-tools">
    <div class="menu_button menu_button_icon risu-as-opts" title="Context budget and reply length"><i class="fa-solid fa-sliders"></i></div>
    <div class="menu_button menu_button_icon risu-as-inspect" title="Tap an element of the bot to inspect it"><i class="fa-solid fa-crosshairs"></i></div>
    <div class="menu_button menu_button_icon risu-as-copylog" title="Copy this conversation (to share it when asking for help)"><i class="fa-solid fa-copy"></i></div>
    <div class="menu_button menu_button_icon risu-as-clear" title="Start a new conversation"><i class="fa-solid fa-broom"></i></div>
    <div class="menu_button menu_button_icon risu-as-min-btn" title="Minimize (keeps working in the background)"><i class="fa-solid fa-window-minimize"></i></div>
    <div class="menu_button menu_button_icon risu-as-close" title="Close (the conversation is kept)"><i class="fa-solid fa-xmark"></i></div>
  </div>
</div>
<div class="risu-as-settings" style="display:none">
  <label>Context <select class="text_pole risu-as-size" title="How much conversation and bot text the model gets per request. Smaller is cheaper and works with more providers.">
    <option value="small">Small (5k)</option><option value="normal">Normal (10k)</option><option value="large">Large (30k)</option><option value="custom">Custom</option>
  </select></label>
  <label title="Estimated tokens of conversation and bot text per request (the instructions add about 1k)">Budget <input type="number" class="text_pole risu-as-budget" min="1000" max="1000000" step="1000"> tokens</label>
  <label title="The longest reply the model may write. Thinking models count their thinking in this too.">Reply <input type="number" class="text_pole risu-as-reply" min="256" max="200000" step="1000"> tokens</label>
  <label title="Each lookup round of the assistant is a separate request. If your provider counts requests (a daily quota), use 2 or 3: it then asks for everything it needs at once.">Requests per question <select class="text_pole risu-as-maxreq">${[1, 2, 3, 4, 5, 6, 7, 8].map(n => `<option value="${n}">${n}${n === 8 ? ' (most thorough)' : n === 2 ? ' (saves requests)' : ''}</option>`).join('')}</select></label>
  <small>Thinking models use the reply length for their thinking too: if replies come back empty, raise it. Each lookup is a separate request: if your provider has a daily request limit, lower "Requests per question".</small>
</div>
<div class="risu-as-log"></div>
<div class="risu-as-attach" style="display:none"><i class="fa-solid fa-paperclip"></i> <span></span> <a href="javascript:void(0)" class="risu-as-unattach">remove</a></div>
<div class="risu-as-partsbar" style="display:none"><i class="fa-solid fa-layer-group"></i> <span></span> <a href="javascript:void(0)" class="risu-as-editparts">change</a> · <a href="javascript:void(0)" class="risu-as-unparts">remove</a></div>
<div class="risu-as-input">
  <textarea class="text_pole" rows="2" placeholder="Ask about this bot, or describe a change…"></textarea>
  <div class="menu_button menu_button_icon risu-as-pick" title="Attach parts of the bot to your question: they go in with it, so the assistant needn't spend requests reading them"><i class="fa-solid fa-layer-group"></i></div>
  <div class="menu_button menu_button_icon risu-as-send" title="Send"><i class="fa-solid fa-paper-plane"></i></div>
</div>`;
    document.body.append(panel);
    const log = panel.querySelector('.risu-as-log');
    const input = panel.querySelector('.risu-as-input textarea');
    const attachBox = panel.querySelector('.risu-as-attach');
    let attached = attach;
    const showAttach = () => {
        attachBox.style.display = attached ? '' : 'none';
        if (attached) attachBox.querySelector('span').textContent = `Inspector report attached (${attached.split('\n').length} lines)`;
    };
    showAttach();
    if (prompt) input.value = prompt;
    // parts of the bot attached to the next question
    let picked = [];
    const partsBar = panel.querySelector('.risu-as-partsbar');
    const showParts = () => {
        partsBar.style.display = picked.length ? '' : 'none';
        if (!picked.length) return;
        const all = new Map(pickableParts().map(p => [p.path, p]));
        const tok = picked.reduce((n, p) => n + Math.ceil((all.get(p)?.size ?? 0) / 3.5), 0);
        const over = tok > budgetTokens() * 0.7;
        partsBar.querySelector('span').textContent = `${picked.length} part${picked.length === 1 ? '' : 's'} attached (about ${tok >= 1000 ? Math.round(tok / 1000) + 'k' : tok} tokens${over ? ', more than fits your context budget: the rest is left for it to read' : ''})`;
        partsBar.classList.toggle('risu-as-over', over);
    };
    const pickParts = async () => {
        const list = pickableParts();
        if (!list.length) return;
        const chosen = new Set(picked);
        const box = document.createElement('div');
        box.className = 'risu-as-picker';
        box.innerHTML = `<h3>Attach parts to your question</h3>
<small>Ticked parts go in with your next question, in full. The assistant can start working on them right away instead of reading them first, which saves requests and time on big jobs (like redoing a bot's UI).</small>
<input type="search" class="text_pole risu-as-pick-filter" placeholder="Filter (name, regex, lorebook…)">
<div class="risu-as-pick-total"></div>
<div class="risu-as-pick-list"></div>`;
        const listEl = box.querySelector('.risu-as-pick-list');
        const total = box.querySelector('.risu-as-pick-total');
        const sum = () => {
            const tok = list.filter(p => chosen.has(p.path)).reduce((n, p) => n + Math.ceil(p.size / 3.5), 0);
            const room = Math.floor(budgetTokens() * 0.7);
            total.textContent = `${chosen.size} ticked · about ${tok} tokens of the ${room} your context budget leaves for them${tok > room ? ' (too many: raise the budget, or the rest is left for it to read)' : ''}`;
            total.classList.toggle('risu-as-over', tok > room);
        };
        let group = null;
        for (const p of list) {
            if (p.group !== group) { group = p.group; listEl.insertAdjacentHTML('beforeend', `<div class="risu-as-pick-group">${esc(group)}</div>`); }
            const row = document.createElement('label');
            row.className = 'checkbox_label risu-as-pick-row';
            row.dataset.find = `${p.group} ${p.label} ${p.path}`.toLowerCase();
            row.innerHTML = `<input type="checkbox" ${chosen.has(p.path) ? 'checked' : ''}><span>${esc(p.label)}</span><small>${p.size >= 1000 ? (p.size / 1000).toFixed(1) + 'k' : p.size} chars</small>`;
            row.querySelector('input').addEventListener('change', (e) => { e.target.checked ? chosen.add(p.path) : chosen.delete(p.path); sum(); });
            listEl.append(row);
        }
        box.querySelector('.risu-as-pick-filter').addEventListener('input', (e) => {
            const q = e.target.value.trim().toLowerCase();
            listEl.querySelectorAll('.risu-as-pick-row').forEach(r => { r.style.display = !q || r.dataset.find.includes(q) ? '' : 'none'; });
            listEl.querySelectorAll('.risu-as-pick-group').forEach(g => {
                let n = g.nextElementSibling, any = false;
                while (n && !n.classList.contains('risu-as-pick-group')) { if (n.style.display !== 'none') any = true; n = n.nextElementSibling; }
                g.style.display = any ? '' : 'none';
            });
        });
        sum();
        const c = globalThis.SillyTavern.getContext();
        const r = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Attach', cancelButton: 'Cancel', wide: true, allowVerticalScrolling: true });
        if (r !== c.POPUP_RESULT.AFFIRMATIVE) return;
        picked = list.filter(p => chosen.has(p.path)).map(p => p.path);
        showParts();
    };
    panel.querySelector('.risu-as-pick').addEventListener('click', pickParts);
    panel.querySelector('.risu-as-editparts').addEventListener('click', pickParts);
    panel.querySelector('.risu-as-unparts').addEventListener('click', () => { picked = []; showParts(); });

    const scroll = () => { log.scrollTop = log.scrollHeight; };
    const renderEntry = (v) => {
        const div = document.createElement('div');
        div.className = `risu-as-msg risu-as-${v.kind}`;
        if (v.kind === 'user') {
            div.innerHTML = formatText(v.text);
            if (v.parts?.length) div.insertAdjacentHTML('beforeend', `<div class="risu-as-note"><i class="fa-solid fa-layer-group"></i> attached: ${esc(v.parts.join(', '))}</div>`);
            if (v.attached) {
                const d = document.createElement('details');
                d.className = 'risu-as-note';
                d.innerHTML = '<summary><i class="fa-solid fa-paperclip"></i> inspector report (tap to show)</summary>';
                const ta = document.createElement('textarea');
                ta.className = 'text_pole';
                ta.readOnly = true;
                ta.rows = 8;
                ta.value = typeof v.attached === 'string' ? v.attached : '(not kept)';
                d.append(ta);
                div.append(d);
            }
        }
        else if (v.kind === 'step') div.innerHTML = `<i class="fa-solid ${v.note ? 'fa-rotate' : 'fa-magnifying-glass'}"></i> ${esc(v.text)}`;
        else if (v.kind === 'error') {
            div.innerHTML = `<i class="fa-solid fa-circle-xmark"></i> ${esc(v.text)}`;
            if (v.usage?.requests) div.append(usageNote(v.usage));
            if (v.raw) {
                const d = document.createElement('details');
                d.className = 'risu-as-note';
                d.innerHTML = '<summary>the provider\'s raw reply (tap to show)</summary>';
                const ta = document.createElement('textarea');
                ta.className = 'text_pole';
                ta.readOnly = true;
                ta.rows = 8;
                ta.value = v.raw;
                d.append(ta);
                div.append(d);
            }
            if (v.retry && s.view.at(-1) === v) {
                const row = document.createElement('div');
                row.className = 'flex-container flexGap5 risu-as-retry';
                const mk = (icon, label, budget, maxTokens = 0) => {
                    const b = document.createElement('div');
                    b.className = 'menu_button menu_button_icon';
                    b.innerHTML = `<i class="fa-solid ${icon}"></i><span>${label}</span>`;
                    b.addEventListener('click', () => {
                        if (busy) return;
                        // forget the failed attempt: its error and its lookup steps
                        let i = s.view.indexOf(v);
                        while (i > 0 && s.view[i - 1].kind === 'step') i--;
                        s.view.splice(i, s.view.indexOf(v) - i + 1);
                        log.innerHTML = '';
                        s.view.forEach(renderEntry);
                        run(v.retry, true, budget, maxTokens, v.parts ?? []);
                    });
                    return b;
                };
                row.append(mk('fa-rotate-right', 'Retry', 0));
                {
                    const b = document.createElement('div');
                    b.className = 'menu_button menu_button_icon';
                    b.title = 'What SillyTavern printed in its terminal';
                    b.innerHTML = '<i class="fa-solid fa-terminal"></i><span>Server log</span>';
                    b.addEventListener('click', () => import('./serverlog.js').then(m => m.openServerLog()));
                    row.append(b);
                }
                if (v.empty) row.append(mk('fa-brain', 'Retry with more room to answer', v.budget || 0, Math.max(16000, (v.maxTokens || 4000) * 2)));
                if (!v.small) row.append(mk('fa-compress', 'Retry with a smaller request', Math.max(1500, Math.min(SIZES.small, Math.floor((v.tokens || SIZES.normal) / 2)))));
                div.append(row);
            }
        }
        else if (v.kind === 'assistant') {
            div.innerHTML = formatText(v.text.replace(EDIT_RE, '').trim() || (v.edits?.length ? 'Proposed changes:' : '(no answer)'));
            for (const e of v.edits ?? []) div.append(editCard(e));
            if (v.usage) div.append(usageNote(v.usage));
            if (s.view.at(-1) === v && s.view.length > 1) div.append(quickReplies(v));
        }
        log.append(div);
        return div;
    };
    const usageNote = (u) => {
        const n = document.createElement('div');
        n.className = 'risu-as-usage';
        const k = u.tokens >= 1000 ? `${Math.round(u.tokens / 1000)}k` : String(u.tokens);
        n.textContent = `${u.requests} request${u.requests === 1 ? '' : 's'} · about ${k} tokens sent`;
        n.title = 'Requests this answer took (each lookup round is one) and the estimated tokens sent in them, not counting the reply.';
        return n;
    };
    // one-tap follow-ups under the latest answer
    const quickReplies = (v) => {
        const row = document.createElement('div');
        row.className = 'risu-as-quick';
        const opts = [
            ['fa-forward', 'Continue', 'Continue.'],
            ...(v.edits?.length ? [] : [['fa-wrench', 'Propose a fix', 'Propose the fix as edits I can apply.']]),
            ['fa-list', 'Sum it up', 'Sum up briefly what you found and what to do.'],
            ['fa-magnifying-glass', 'Check again', 'Double-check this by reading the relevant code again, then tell me if anything changes.'],
            ['fa-signs-post', 'Is it the bot?', 'If you can\'t find a problem in the bot itself, say so plainly and tell me where else the cause could be (the extension, other extensions, settings, browser or device) and how to check each.'],
        ];
        for (const [icon, label, text] of opts) {
            const b = document.createElement('div');
            b.className = 'menu_button menu_button_icon';
            b.innerHTML = `<i class="fa-solid ${icon}"></i><span>${label}</span>`;
            b.addEventListener('click', () => { if (busy) return; row.remove(); input.value = text; send(); });
            row.append(b);
        }
        return row;
    };
    const editCard = (e) => {
        const card = document.createElement('div');
        card.className = 'risu-as-edit';
        const draw = () => {
            const prep = e.state === 'applied' || e.state === 'undone' ? { ok: true, before: e.before, after: e.after } : prepareEdit(e);
            if (prep.ok && !e.before) { e.before = prep.before; e.after = prep.after; }
            const diff = prep.ok ? diffLines(prep.before, prep.after).map(d => `<div class="risu-as-d-${d.t}">${d.t === 'del' ? '−' : d.t === 'add' ? '+' : ' '} ${esc(d.text)}</div>`).join('') : '';
            if (prep.module) e.module = prep.module;
            const mod = e.module ? `<div class="risu-as-modwarn"><i class="fa-solid fa-cubes"></i> Module <b>${esc(e.module.name)}</b>: ${esc(e.module.users.text)}</div>` : '';
            card.innerHTML = `<div class="risu-as-edit-head"><i class="fa-solid fa-pen"></i> <b>${esc(e.path)}</b> ${e.state === 'applied' ? '<span class="risu-as-ok">applied</span>' : e.state === 'undone' ? '<span>undone</span>' : ''}</div>${mod}
${prep.ok ? `<div class="risu-as-diff">${diff}</div>` : `<div class="risu-as-bad">${esc(prep.error)}</div>`}
<div class="flex-container flexGap5">${e.state === 'applied' ? '<div class="menu_button menu_button_icon risu-as-undo"><i class="fa-solid fa-rotate-left"></i><span>Undo</span></div>'
                : prep.ok && e.state !== 'undone' && e.state !== 'rejected' ? '<div class="menu_button menu_button_icon risu-as-apply"><i class="fa-solid fa-check"></i><span>Apply</span></div><div class="menu_button menu_button_icon risu-as-reject"><i class="fa-solid fa-xmark"></i><span>Reject</span></div>' : ''}</div>`;
        };
        draw();
        card.addEventListener('click', async (ev) => {
            if (ev.target.closest('.risu-as-apply')) {
                try { e.undo = await applyEdit(e); e.state = 'applied'; persist(); globalThis.toastr?.success(`${e.path} changed.`, 'Bot assistant'); }
                catch (err) { globalThis.toastr?.error(err.message, 'Bot assistant'); }
                draw();
            } else if (ev.target.closest('.risu-as-reject')) { e.state = 'rejected'; card.classList.add('risu-as-rejected'); persist(); draw(); }
            else if (ev.target.closest('.risu-as-undo')) {
                try { await e.undo?.(); e.state = 'undone'; persist(); globalThis.toastr?.info(`${e.path} restored.`, 'Bot assistant'); }
                catch (err) { globalThis.toastr?.error(err.message, 'Bot assistant'); }
                draw();
            }
        });
        return card;
    };
    if (!s.view.length) s.view.push({ kind: 'assistant', text: `Hi! I can read this bot's card, regex, triggers and Lua, lorebook and background, and the extension's recent errors. Ask me why something doesn't work, or what to change. Use the crosshair to inspect a button first. Any change I suggest only happens when you press Apply.` });
    s.view.forEach(renderEntry);
    scroll();

    let busy = false;
    const send = async () => {
        const text = input.value.trim();
        if (!text || busy) return;
        input.value = '';
        const full = attached ? `${text}\n\nInspector report:\n${attached}` : text;
        const parts = picked;
        const v = { kind: 'user', text, attached: attached || false, ...(parts.length ? { parts } : {}) };
        s.view.push(v); renderEntry(v);
        attached = null; showAttach();
        picked = []; showParts();
        await run(full, false, 0, 0, parts);
    };
    let controller = null;
    const sendBtn = panel.querySelector('.risu-as-send');
    const showStop = (on) => {
        sendBtn.title = on ? 'Stop' : 'Send';
        sendBtn.classList.toggle('risu-as-stopbtn', on);
        sendBtn.innerHTML = `<i class="fa-solid ${on ? 'fa-stop' : 'fa-paper-plane'}"></i>`;
        panel?.classList.toggle('risu-as-working', on);
        // finished while minimized: show that a reply is waiting
        if (!on && panel?.classList.contains('risu-as-min')) panel.classList.add('risu-as-ready');
    };
    async function run(full, retry, budget = 0, maxTokens = 0, parts = []) {
        busy = true;
        controller = new AbortController();
        showStop(true);
        // an older Retry button can't be used once a new request starts
        log.querySelectorAll('.risu-as-retry, .risu-as-quick').forEach(b => b.remove());
        const thinking = document.createElement('div');
        thinking.className = 'risu-as-msg risu-as-step';
        thinking.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Thinking…';
        log.append(thinking); scroll();
        const end = busyStart('RisuAI: asking the bot assistant…');
        try {
            const res = await ask(avatar, full, {
                retry,
                budget,
                maxTokens,
                parts,
                signal: controller.signal,
                onStep: (steps, note = false) => { for (const st of steps) { const sv = { kind: 'step', text: st, note }; s.view.push(sv); log.insertBefore(renderEntry(sv), thinking); } scroll(); },
            });
            const av = { kind: 'assistant', text: res.text, edits: res.edits, usage: res.usage };
            s.view.push(av);
            thinking.remove();
            renderEntry(av);
        } catch (e) {
            thinking.remove();
            if (e?.stopped || controller?.signal.aborted) {
                // stopped by you: say so, and offer to send it again
                const ev = { kind: 'error', text: 'Stopped. Nothing from this request was kept.', retry: full, parts, stoppedByUser: true, small: true };
                s.view.push(ev);
                busy = false;
                renderEntry(ev);
                return;
            }
            const is500 = /internal server error|\b500\b|\{"error":true\}/i.test(e.message);
            const size = e.chars ? ` The request was about ${e.tokens >= 1000 ? `${Math.round(e.tokens / 1000)}k` : e.tokens} tokens (estimated; ${Math.round(e.chars / 1000)}k characters), with room for a ${usedTokensFor(maxTokens)}-token reply.` : '';
            const empty = /no message generated|empty (reply|response)/i.test(e.message);
            const usedTokens = usedTokensFor(maxTokens);
            const thinkingOnly = empty && !!reasoningOf(e.raw ?? '');
            const hint = thinkingOnly
                ? ' The model only thought and wrote no reply text, even when asked again. Some thinking models (Gemini especially) do this now and then. Retry, or use another model for the assistant (Auxiliary models → Bot assistant).'
                : empty
                ? ` The model sent back an empty reply. Two usual causes: a thinking model used its whole reply length (${usedTokens} tokens) on thinking about the bot text it looked up, or a content filter blocked the reply. Try "Retry with more room to answer"; if that fails too, try a smaller request or another model.`
                : is500
                ? ' The provider (or your proxy) answered with an error and gave no reason. The usual causes are a request that is too big for it, or a content filter refusing the bot text the assistant looked up. Try "Retry with a smaller request", or another model or provider for the assistant (Aux models → Bot assistant).'
                : '';
            const step = `${e.round ? ` (after ${e.round} lookup round${e.round === 1 ? '' : 's'})` : ''}${e.attempts > 1 ? `, ${e.attempts} tries` : ''}`;
            const why = e.raw ? ` What the provider sent back: ${explainRawReply(e.raw)}.` : '';
            const ev = { kind: 'error', parts, usage: e.usage, raw: e.raw || '', text: `The request failed${step}: ${e.message}.${why}${size}${hint}`, retry: full, chars: e.chars, tokens: e.tokens, small: budget > 0 && budget <= 1500, empty, budget, maxTokens: usedTokens };
            s.view.push(ev);
            busy = false;
            renderEntry(ev);
        } finally {
            end(); busy = false; controller = null; showStop(false); scroll();
            persist();
        }
    }
    sendBtn.addEventListener('click', () => { if (busy && controller) { controller.abort(); return; } send(); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    panel.querySelector('.risu-as-close').addEventListener('click', () => { panel.remove(); panel = null; });
    panel.querySelector('.risu-as-clear').addEventListener('click', () => { sessions.delete(avatar); deleteHistory(avatar); openAssistant(); });
    panel.querySelector('.risu-as-unattach').addEventListener('click', () => { attached = null; showAttach(); });
    const st = getSettings();
    const sizeSel = panel.querySelector('.risu-as-size');
    const budgetIn = panel.querySelector('.risu-as-budget');
    const replyIn = panel.querySelector('.risu-as-reply');
    sizeSel.value = SIZES[st.assistantContextChars] || st.assistantContextChars === 'custom' ? st.assistantContextChars : 'normal';
    budgetIn.value = budgetTokens();
    replyIn.value = usedTokensFor(0);
    sizeSel.addEventListener('change', () => {
        st.assistantContextChars = sizeSel.value;
        if (sizeSel.value === 'custom') st.assistantContextTokens = Number(budgetIn.value) || SIZES.normal;
        budgetIn.value = budgetTokens();
        saveSettings();
    });
    budgetIn.addEventListener('change', () => {
        const n = Math.max(1000, Math.round(Number(budgetIn.value) || SIZES.normal));
        budgetIn.value = n;
        st.assistantContextTokens = n;
        st.assistantContextChars = 'custom';
        sizeSel.value = 'custom';
        saveSettings();
    });
    const maxReqSel = panel.querySelector('.risu-as-maxreq');
    maxReqSel.value = String(maxRequests());
    maxReqSel.addEventListener('change', () => { st.assistantMaxRequests = Number(maxReqSel.value); saveSettings(); });
    replyIn.addEventListener('change', () => {
        const n = Math.max(256, Math.round(Number(replyIn.value) || 8000));
        replyIn.value = n;
        st.assistantMaxTokens = n;
        saveSettings();
    });
    panel.querySelector('.risu-as-opts').addEventListener('click', () => {
        const box = panel.querySelector('.risu-as-settings');
        box.style.display = box.style.display === 'none' ? '' : 'none';
    });
    panel.querySelector('.risu-as-copylog').addEventListener('click', async () => {
        const text = conversationLog(s, char.name);
        if (await copyText(text)) { globalThis.toastr?.success('Conversation copied.', 'Bot assistant'); return; }
        // copying is blocked (e.g. SillyTavern opened over plain http on a phone): show it to select by hand
        const c = globalThis.SillyTavern?.getContext?.();
        const ta = document.createElement('textarea');
        ta.className = 'text_pole';
        ta.readOnly = true;
        ta.rows = 16;
        ta.style.width = '100%';
        ta.value = text;
        const box = document.createElement('div');
        box.append(Object.assign(document.createElement('div'), { textContent: 'Your browser blocked copying. Select the text below and copy it.' }), ta);
        c?.callGenericPopup?.(box, c.POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close' });
    });
    panel.querySelector('.risu-as-inspect').addEventListener('click', () => import('./inspect.js').then(m => m.startInspect()));
    // drag by the header (wider screens; on phones the panel fills the screen)
    const head = panel.querySelector('.risu-as-head');
    let dragging = false, fitting = false, moved = false;
    const minBtn = panel.querySelector('.risu-as-min-btn');
    const setMin = (on) => {
        panel.classList.toggle('risu-as-min', on);
        panel.classList.remove('risu-as-ready');
        minBtn.title = on ? 'Restore' : 'Minimize (keeps working in the background)';
        minBtn.innerHTML = `<i class="fa-solid ${on ? 'fa-window-maximize' : 'fa-window-minimize'}"></i>`;
        fit();
        if (!on) { const log = panel.querySelector('.risu-as-log'); log.scrollTop = log.scrollHeight; }
    };
    minBtn.addEventListener('click', () => setMin(!panel.classList.contains('risu-as-min')));
    head.addEventListener('click', (e) => {
        if (!panel.classList.contains('risu-as-min') || moved || e.target.closest('.menu_button')) return;
        setMin(false);
    });
    head.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.menu_button, select, input') || window.innerWidth < 700) return;
        e.preventDefault();
        const r = panel.getBoundingClientRect();
        const dx = e.clientX - r.left, dy = e.clientY - r.top;
        const sx = e.clientX, sy = e.clientY;
        moved = false;
        dragging = true;
        try { head.setPointerCapture(e.pointerId); } catch { }
        const move = (ev) => {
            if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 5) moved = true;
            const vv = window.visualViewport;
            const W = Math.min(window.innerWidth, vv?.width ?? Infinity), H = Math.min(window.innerHeight, vv?.height ?? Infinity);
            const ox = vv?.offsetLeft ?? 0, oy = vv?.offsetTop ?? 0;
            const b = panel.getBoundingClientRect();
            panel.style.left = `${Math.min(Math.max(ox, ev.clientX - dx), ox + W - b.width)}px`;
            panel.style.top = `${Math.min(Math.max(oy, ev.clientY - dy), oy + H - Math.min(b.height, 60))}px`;
            panel.style.right = 'auto'; panel.style.bottom = 'auto';
        };
        const up = () => {
            dragging = false;
            head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); head.removeEventListener('pointercancel', up);
        };
        head.addEventListener('pointermove', move); head.addEventListener('pointerup', up); head.addEventListener('pointercancel', up);
    });
    // keep the panel inside the part of the screen you can see (phones: browser
    // toolbars and the keyboard take part of it)
    // the size the panel should have when there's room (its default, or what you resized it to)
    const r0 = panel.getBoundingClientRect();
    const want = { w: r0.width, h: r0.height };
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
        if (fitting || dragging || window.innerWidth < 700 || !panel?.isConnected || panel.classList.contains('risu-as-min')) return;
        const b = panel.getBoundingClientRect();
        want.w = b.width; want.h = b.height;
    }).observe(panel);
    const fit = () => {
        if (!panel?.isConnected) { window.visualViewport?.removeEventListener('resize', fit); window.visualViewport?.removeEventListener('scroll', fit); window.removeEventListener('resize', fit); return; }
        if (dragging) return;
        fitting = true;
        try { fitNow(); } finally { clearTimeout(fit.t); fit.t = setTimeout(() => { fitting = false; }, 150); }
    };
    const fitNow = () => {
        const vv = window.visualViewport;
        const W = Math.min(window.innerWidth, vv?.width ?? Infinity), H = Math.min(window.innerHeight, vv?.height ?? Infinity);
        const ox = vv?.offsetLeft ?? 0, oy = vv?.offsetTop ?? 0;
        if (panel.classList.contains('risu-as-min')) {
            // just the header bar: on phones at the bottom, elsewhere where it was
            panel.style.height = 'auto';
            if (window.innerWidth < 700) {
                Object.assign(panel.style, { left: `${ox}px`, right: 'auto', width: `${W}px`, top: 'auto', bottom: 'auto' });
                panel.style.top = `${oy + H - panel.offsetHeight}px`;
                return;
            }
            panel.style.width = `${Math.max(280, Math.min(want.w, W - 16))}px`;
            const r2 = panel.getBoundingClientRect();
            Object.assign(panel.style, {
                left: `${Math.min(Math.max(ox + 8, r2.left), ox + W - 8 - r2.width)}px`,
                top: `${Math.min(Math.max(oy + 8, r2.top), oy + H - 8 - r2.height)}px`,
                right: 'auto', bottom: 'auto',
            });
            return;
        }
        if (window.innerWidth < 700) {
            const top = oy + Math.max(8, Math.round(H * 0.12));
            Object.assign(panel.style, { left: `${ox}px`, right: 'auto', bottom: 'auto', width: `${W}px`, top: `${top}px`, height: `${oy + H - top}px` });
            return;
        }
        // shrink to fit (the keyboard, a small window), and grow back afterwards
        panel.style.height = `${Math.max(200, Math.min(want.h, H - 16))}px`;
        panel.style.width = `${Math.max(280, Math.min(want.w, W - 16))}px`;
        const r2 = panel.getBoundingClientRect();
        if (r2.top < oy + 8 || r2.bottom > oy + H - 8 || r2.left < ox + 8 || r2.right > ox + W - 8) {
            Object.assign(panel.style, {
                left: `${Math.min(Math.max(ox + 8, r2.left), ox + W - 8 - r2.width)}px`,
                top: `${Math.min(Math.max(oy + 8, r2.top), oy + H - 8 - r2.height)}px`,
                right: 'auto', bottom: 'auto',
            });
        }
    };
    fit();
    window.visualViewport?.addEventListener('resize', fit);
    window.visualViewport?.addEventListener('scroll', fit);
    window.addEventListener('resize', fit);
    // on touch screens the keyboard would pop up at once and push the panel away
    if (!window.matchMedia?.('(pointer: coarse)').matches) input.focus();
}

/** Plain-text transcript, with the size of the last request, for sharing. */
export function conversationLog(s, name = '') {
    const L = [`Bot assistant conversation${name ? ` about "${name}"` : ''} (RisuAI Compatibility)`];
    for (const v of s.view) {
        if (v.kind === 'user') { L.push(`\n[you] ${v.text}`); if (v.parts?.length) L.push(`[attached parts: ${v.parts.join(', ')}]`); if (typeof v.attached === 'string') L.push(`[inspector report]\n${v.attached}`); }
        else if (v.kind === 'step') L.push(`[looked up] ${v.text}`);
        else if (v.kind === 'error') { L.push(`[error] ${v.text}`); if (v.raw) L.push(`[provider's raw reply]\n${v.raw.slice(0, 4000)}`); }
        else if (v.kind === 'assistant') { L.push(`\n[assistant] ${v.text}`); for (const e of v.edits ?? []) L.push(`[edit ${e.path}${e.state ? `, ${e.state}` : ''}]`); if (v.usage) L.push(`[${v.usage.requests} request(s), about ${v.usage.tokens} tokens sent]`); }
    }
    if (s.lastRequest) {
        const total = s.lastRequest.reduce((n, m) => n + m.chars, 0);
        const tokens = s.lastRequest.reduce((n, m) => n + (m.tokens ?? 0), 0);
        L.push(`\nLast request: ${s.lastRequest.length} messages, ${total} characters, about ${tokens} tokens (estimated), reply limit ${s.lastRequest.maxTokens ?? '?'} tokens (${s.lastRequest.map(m => `${m.role} ${m.chars} chars/${m.tokens ?? '?'} tok`).join(', ')})`);
    }
    return L.join('\n');
}

export const _test = { sessions, systemPrompt, readTool, searchTool, trimHistory, outline, runTools, conversationLog, setBudget: (n) => { curBudget = n; } };
