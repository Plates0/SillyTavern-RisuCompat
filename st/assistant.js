// Bot assistant: a chat, separate from the roleplay, with an LLM that can
// read the current RisuAI bot (card, regex, triggers and Lua, lorebook,
// background, toggles, variables), see the extension's recent errors and the
// inspector's reports, and propose edits that are applied only after you
// approve them (and can be undone).

import { getCurrentSTCharacter, getRisuData, saveRisuData, markDirty, sync } from './bridge.js';
import { sendRisuRequest, profileForMode, listProfiles } from './auxmodels.js';
import { getSettings, saveSettings } from './settings.js';
import { busyStart } from './perf.js';

const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CARD_KEYS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions', 'creator_notes'];
const REGEX_FIELDS = ['comment', 'in', 'out', 'type', 'flag'];
const LORE_FIELDS = ['comment', 'key', 'secondkey', 'content'];
const READ_CHUNK = 12000;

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
    }
    return null;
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
        case 'assets': return { kind: 'text', get: () => [...(rd.assets ?? []).map(a => `asset ${a[0]} (${a[2] ?? ''})`), ...(rd.emotions ?? []).map(a => `emotion ${a[0]}`)].join('\n') || '(none)' };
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
export function outline() {
    const { char, rd } = current();
    if (!char || !rd) return 'No RisuAI bot is open.';
    const L = [];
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
    (rd.lorebook ?? []).forEach((e, i) => L.push(`  lore.${i + 1} "${e.comment ?? ''}" keys: ${cut(String(e.key ?? ''), 0, 60)}${e.alwaysActive ? ' (always active)' : ''}, ${len(e.content)}`));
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
        (m.lorebook ?? []).forEach((e, i) => L.push(`  ${b}.lore.${i + 1} "${e.comment ?? ''}" keys: ${cut(String(e.key ?? ''), 0, 60)}, ${len(e.content)}`));
        if (m.backgroundEmbedding) L.push(`  ${b}.background (${len(m.backgroundEmbedding)})`);
    });
    return L.join('\n');
}

function readTool(path, offset = 0) {
    const r = resolvePath(path);
    if (!r?.get) return `No such part: ${path}. Use the paths from the outline.`;
    const text = r.get();
    const from = Math.max(0, Number(offset) || 0);
    let chunk = cut(text, from, from + READ_CHUNK);
    if (r.kind === 'code') {
        const startLine = text.slice(0, from).split('\n').length;
        chunk = chunk.split('\n').map((l, k) => `${startLine + k}| ${l}`).join('\n');
    }
    const more = from + READ_CHUNK < text.length ? `\n[continues: >>> read ${path} ${from + READ_CHUNK}]` : '';
    return `${path}${from ? ` from ${from}` : ''} (${text.length} chars${r.kind === 'code' ? ', line numbers added for reference, they are not part of the text' : ''}${r.set ? '' : ', read only'}):\n${chunk}${more}`;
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
    activeModules().forEach((m, j) => {
        const b = `module.${j + 1}`;
        (m.regex ?? []).forEach((r, i) => REGEX_FIELDS.forEach(f => parts.push([`${b}.regex.${i + 1}.${f}`, String(r[f] ?? '')])));
        (m.trigger ?? []).forEach((t, i) => {
            parts.push([`${b}.trigger.${i + 1}`, resolvePath(`${b}.trigger.${i + 1}`).get()]);
            (t.effect ?? []).filter(e => e.type === 'triggerlua').forEach((e, k, a) => parts.push([`${b}.trigger.${i + 1}.lua${a.length > 1 ? '.' + (k + 1) : ''}`, String(e.code ?? '')]));
        });
        (m.lorebook ?? []).forEach((e, i) => LORE_FIELDS.forEach(f => parts.push([`${b}.lore.${i + 1}.${f}`, String(e[f] ?? '')])));
        parts.push([`${b}.background`, String(m.backgroundEmbedding ?? '')]);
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
    for (const [path, text] of allParts()) {
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && hits.length < 40; i++) {
            const line = lines[i];
            const at = test ? line.search(test) : line.toLowerCase().indexOf(lower);
            if (at < 0) continue;
            // a window around the match (long HTML lines would hide it otherwise)
            const from = Math.max(0, at - 90), to = Math.min(line.length, at + Math.max(q.length, 20) + 110);
            hits.push(`${path} line ${i + 1}: ${from > 0 ? '…' : ''}${cut(line, from, to).trim()}${to < line.length ? '…' : ''}`);
        }
        if (hits.length >= 40) break;
    }
    return hits.length ? `Search "${q}" (${hits.length}${hits.length >= 40 ? '+' : ''} hits):\n${hits.join('\n')}` : `Search "${q}": no hits.`;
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
        const stripNums = (s) => s.replace(/^\d+\| /gm, '');
        let find = edit.find;
        if (!before.includes(find) && before.includes(stripNums(find))) find = stripNums(find);
        const count = before.split(find).length - 1;
        if (!find) return { ok: false, error: 'FIND is empty.' };
        if (count === 0) return { ok: false, error: 'The FIND text isn\'t in that part (it must match exactly). Ask the assistant to read it again and retry.' };
        if (count > 1) return { ok: false, error: `The FIND text appears ${count} times; it must be unique. Ask the assistant to include more surrounding text.` };
        after = before.replace(find, () => (edit.find === find ? edit.text : stripNums(edit.text)));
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
- Triggers run on start/input/output/display/request or "manual". A button with risu-trigger="NAME" runs the manual trigger whose comment is NAME (risu-id passes {{trigger_id}}). risu-btn="X" calls the Lua function onButtonClick; forms with risu-form call onFormSubmit. Scripts and onclick in HTML are removed, so other interactivity must be CSS (:checked, :hover, <details>).
- Lua (Lua 5.4) uses RisuAI's API (getChatVar/setChatVar, listenEdit, alertNormal...).
- The background embedding is HTML/CSS shown behind the chat. Only messages near the screen are rendered; ids are shared by the whole page, so the same id repeated in many messages only works for the first one.

You can't see the bot directly. To look at it, reply with tool lines only, one per line:
>>> outline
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

Rules: read before you edit, and keep FIND short but unique. Keep edits minimal and explain them briefly. Don't guess at code you haven't read. If something looks like a limitation of the extension rather than the bot, say so. Answer in the user's language, concisely.`;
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
        if (cmd === 'outline') out.push(outline());
        else if (cmd === 'read') { const [path, off] = rest.trim().split(/\s+/); out.push(readTool(path, off)); }
        else if (cmd === 'search') out.push(searchTool(rest));
        else if (cmd === 'errors') out.push(await errorsTool());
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

/** Keeps the history within budget: old tool results go first. */
function trimHistory(messages, budget = 90000) {
    let total = messages.reduce((n, m) => n + m.content.length, 0);
    for (const m of messages) {
        if (total <= budget) break;
        if (m.tool && m.content.length > 300) { total -= m.content.length - 40; m.content = '[older tool result removed to save space]'; }
    }
}

/**
 * One user turn: asks the model, runs the tools it asks for (up to 8 rounds),
 * and returns the final reply with its edit proposals.
 */
export async function ask(avatar, text, { onStep, signal, retry = false } = {}) {
    const s = session(avatar);
    // Retrying: forget what the failed turn added (its question, tool rounds).
    if (retry && s.turnStart !== undefined) s.messages.length = s.turnStart;
    if (!s.messages.length) s.messages.push({ role: 'user', content: `Outline of the bot:\n${outline()}`, tool: true });
    s.turnStart = s.messages.length;
    s.messages.push({ role: 'user', content: text });
    const opts = { maxTokens: Number(getSettings().assistantMaxTokens) || 4000 };
    for (let round = 0; round < 8; round++) {
        if (signal?.aborted) throw new Error('Stopped.');
        trimHistory(s.messages);
        let reply;
        try {
            reply = String(await sendRisuRequest([{ role: 'system', content: systemPrompt() }, ...mergeRoles(s.messages)], 'assistant', opts) ?? '');
        } catch (e) {
            throw Object.assign(new Error(e.message), { round });
        }
        reply = reply
            .replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '').trim();
        s.messages.push({ role: 'assistant', content: reply });
        const tools = [...reply.matchAll(TOOL_RE)];
        if (!tools.length || round === 7) return { text: reply.replace(TOOL_RE, '').trim(), edits: parseEdits(reply) };
        onStep?.(tools.map(t => `${t[1]} ${t[2]}`.trim()));
        const results = await runTools(reply);
        s.messages.push({ role: 'user', content: `Tool results:\n\n${results.join('\n\n---\n\n')}`, tool: true });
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

export function openAssistant({ attach = null, prompt = '' } = {}) {
    const { char, rd } = current();
    if (!char || !rd) { globalThis.toastr?.info('Open a chat with a RisuAI bot first.'); return; }
    const avatar = char.avatar;
    const s = session(avatar);
    panel?.remove();
    panel = document.createElement('div');
    panel.id = 'risu-assistant';
    panel.className = 'risu-as';
    panel.innerHTML = `
<div class="risu-as-head">
  <i class="fa-solid fa-comments"></i><b>Bot assistant</b><span class="risu-as-sub">${esc(char.name)} · ${esc(modelName())}</span>
  <div class="risu-as-tools">
    <div class="menu_button menu_button_icon risu-as-inspect" title="Tap an element of the bot to inspect it"><i class="fa-solid fa-crosshairs"></i></div>
    <div class="menu_button menu_button_icon risu-as-clear" title="Start a new conversation"><i class="fa-solid fa-broom"></i></div>
    <div class="menu_button menu_button_icon risu-as-close" title="Close (the conversation is kept)"><i class="fa-solid fa-xmark"></i></div>
  </div>
</div>
<div class="risu-as-log"></div>
<div class="risu-as-attach" style="display:none"><i class="fa-solid fa-paperclip"></i> <span></span> <a href="javascript:void(0)" class="risu-as-unattach">remove</a></div>
<div class="risu-as-input">
  <textarea class="text_pole" rows="2" placeholder="Ask about this bot, or describe a change…"></textarea>
  <div class="menu_button menu_button_icon risu-as-send" title="Send"><i class="fa-solid fa-paper-plane"></i></div>
</div>`;
    document.body.append(panel);
    const log = panel.querySelector('.risu-as-log');
    const input = panel.querySelector('textarea');
    const attachBox = panel.querySelector('.risu-as-attach');
    let attached = attach;
    const showAttach = () => {
        attachBox.style.display = attached ? '' : 'none';
        if (attached) attachBox.querySelector('span').textContent = `Inspector report attached (${attached.split('\n').length} lines)`;
    };
    showAttach();
    if (prompt) input.value = prompt;

    const scroll = () => { log.scrollTop = log.scrollHeight; };
    const renderEntry = (v) => {
        const div = document.createElement('div');
        div.className = `risu-as-msg risu-as-${v.kind}`;
        if (v.kind === 'user') div.innerHTML = `${formatText(v.text)}${v.attached ? '<div class="risu-as-note"><i class="fa-solid fa-paperclip"></i> inspector report</div>' : ''}`;
        else if (v.kind === 'step') div.innerHTML = `<i class="fa-solid fa-magnifying-glass"></i> ${esc(v.text)}`;
        else if (v.kind === 'error') {
            div.innerHTML = `<i class="fa-solid fa-circle-xmark"></i> ${esc(v.text)}`;
            if (v.retry && s.view.at(-1) === v) {
                const b = document.createElement('div');
                b.className = 'menu_button menu_button_icon risu-as-retry';
                b.innerHTML = '<i class="fa-solid fa-rotate-right"></i><span>Retry</span>';
                b.addEventListener('click', () => {
                    if (busy) return;
                    s.view.splice(s.view.indexOf(v), 1);
                    div.remove();
                    run(v.retry, true);
                });
                div.append(document.createElement('br'), b);
            }
        }
        else if (v.kind === 'assistant') {
            div.innerHTML = formatText(v.text.replace(EDIT_RE, '').trim() || (v.edits?.length ? 'Proposed changes:' : '(no answer)'));
            for (const e of v.edits ?? []) div.append(editCard(e));
        }
        log.append(div);
        return div;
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
                try { e.undo = await applyEdit(e); e.state = 'applied'; globalThis.toastr?.success(`${e.path} changed.`, 'Bot assistant'); }
                catch (err) { globalThis.toastr?.error(err.message, 'Bot assistant'); }
                draw();
            } else if (ev.target.closest('.risu-as-reject')) { e.state = 'rejected'; card.classList.add('risu-as-rejected'); draw(); }
            else if (ev.target.closest('.risu-as-undo')) {
                try { await e.undo?.(); e.state = 'undone'; globalThis.toastr?.info(`${e.path} restored.`, 'Bot assistant'); }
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
        const v = { kind: 'user', text, attached: !!attached };
        s.view.push(v); renderEntry(v);
        attached = null; showAttach();
        await run(full, false);
    };
    async function run(full, retry) {
        busy = true;
        // an older Retry button can't be used once a new request starts
        log.querySelectorAll('.risu-as-retry').forEach(b => b.remove());
        const thinking = document.createElement('div');
        thinking.className = 'risu-as-msg risu-as-step';
        thinking.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Thinking…';
        log.append(thinking); scroll();
        const end = busyStart('RisuAI: asking the bot assistant…');
        try {
            const res = await ask(avatar, full, {
                retry,
                onStep: (steps) => { for (const st of steps) { const sv = { kind: 'step', text: st }; s.view.push(sv); log.insertBefore(renderEntry(sv), thinking); } scroll(); },
            });
            const av = { kind: 'assistant', text: res.text, edits: res.edits };
            s.view.push(av);
            thinking.remove();
            renderEntry(av);
        } catch (e) {
            thinking.remove();
            const hint = /internal server error|\b500\b|\{"error":true\}/i.test(e.message)
                ? ' SillyTavern\'s server reported a failure without details: the provider may have answered with an error, or SillyTavern couldn\'t read the reply (its terminal window usually says which). If your provider shows the tokens as used, the model did generate a reply.'
                : '';
            const step = e.round ? ` (after ${e.round} lookup round${e.round === 1 ? '' : 's'})` : '';
            const ev = { kind: 'error', text: `The request failed${step}: ${e.message}.${hint}`, retry: full };
            s.view.push(ev);
            busy = false;
            renderEntry(ev);
        } finally {
            end(); busy = false; scroll();
        }
    }
    panel.querySelector('.risu-as-send').addEventListener('click', send);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    panel.querySelector('.risu-as-close').addEventListener('click', () => { panel.remove(); panel = null; });
    panel.querySelector('.risu-as-clear').addEventListener('click', () => { sessions.delete(avatar); openAssistant(); });
    panel.querySelector('.risu-as-unattach').addEventListener('click', () => { attached = null; showAttach(); });
    panel.querySelector('.risu-as-inspect').addEventListener('click', () => import('./inspect.js').then(m => m.startInspect()));
    // drag by the header (desktop)
    const head = panel.querySelector('.risu-as-head');
    head.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.menu_button') || window.innerWidth < 700) return;
        const r = panel.getBoundingClientRect();
        const dx = e.clientX - r.left, dy = e.clientY - r.top;
        const move = (ev) => { panel.style.left = `${Math.max(0, ev.clientX - dx)}px`; panel.style.top = `${Math.max(0, ev.clientY - dy)}px`; panel.style.right = 'auto'; panel.style.bottom = 'auto'; };
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    });
    input.focus();
}

export const _test = { sessions, systemPrompt, readTool, searchTool, trimHistory };
