// Translates a whole RisuAI bot with an LLM, into a new character:
// card text, lorebook, regex, triggers (Lua included), background, toggles
// and default variables.
//
// How it stays working after translation:
//  - Code is hidden from the model (lib/translate-core.js mask): CBS macros,
//    HTML tags, <style>/<script>, decorators, $1 references, URLs.
//  - Words used as values in code (regex patterns, trigger conditions,
//    setvar values, lorebook keys, toggle labels, Lua strings…) get one
//    translation from a glossary, applied everywhere, so a pattern still
//    matches what the translated prompt makes the model write.
//  - Variable and asset names are never translated.
//  - Lua: only string literals change, the code around them stays.
// Everything is reviewed side by side before the copy is saved.

import * as T from '../lib/translate-core.js';
import { getCurrentSTCharacter, getRisuData, EXT_KEY } from './bridge.js';
import { sendRisuRequest, profileForMode, listProfiles } from './auxmodels.js';
import { getSettings, saveSettings } from './settings.js';
import { createCharacterCopy } from './importer.js';
import { busyStart } from './perf.js';

const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------------ */
/* Collecting what to translate                                        */
/* ------------------------------------------------------------------ */
const CARD_FIELDS = [
    ['description', 'Description'], ['personality', 'Personality'], ['scenario', 'Scenario'],
    ['first_mes', 'First message'], ['mes_example', 'Example messages'], ['system_prompt', 'System prompt'],
    ['post_history_instructions', 'Post-history instructions (global note)'], ['creator_notes', 'Creator notes'],
];
// Trigger fields that hold names, not text.
const TRIGGER_NAME_KEYS = new Set(['type', 'operator', 'valueType', 'sourceType', 'targetType', 'condition', 'indent', 'location', 'role', 'alertType', 'flags', 'flag', 'method', 'id', 'mode', 'var', 'inputVar', 'outputVar', 'result', 'resultVar', 'arrayVar', 'dictVar', 'indexVar', 'model', 'format']);

function isNameField(obj, key) {
    if (TRIGGER_NAME_KEYS.has(key) || /Var$/.test(key)) return true;
    if (key === 'value' && obj.valueType === 'var') return true;
    if (key === 'source' && obj.sourceType === 'var') return true;
    if (key === 'target' && obj.targetType === 'var') return true;
    return false;
}

const looksLikeProse = (s) => s.length > 40 || /\n/.test(s) || (s.match(/\s/g) ?? []).length >= 3;

function newUnit(text) {
    const { masked, masks } = T.mask(text);
    return { masked, masks, out: null, error: null };
}

/**
 * Builds the translation project for a character.
 * Items: { id, section, label, kind, path, original, units, build(), translation, status, note, edited, include }
 */
export function collectProject(char) {
    const card = structuredClone(char.data ?? {});
    for (const [k] of CARD_FIELDS) if (card[k] === undefined && typeof char[k] === 'string') card[k] = char[k];
    card.name ??= char.name;
    const rd = structuredClone(getRisuData(char) ?? {});
    const items = [];
    const prot = new Set();
    const terms = new Set();
    let n = 0;
    const add = (it) => { it.id = ++n; it.include = true; it.edited = false; it.translation = null; it.status = 'pending'; it.note = ''; items.push(it); return it; };

    // --- protected names: variables, assets, toggles ---
    const texts = [];
    const visit = (v) => { if (typeof v === 'string') texts.push(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) visit(x); };
    visit(card); visit(rd);
    for (const t of texts) { for (const x of T.cbsVarNames(t)) prot.add(x); for (const x of T.luaVarNames(t)) prot.add(x); }
    for (const line of String(rd.defaultVariables ?? '').split('\n')) { const k = line.split('=')[0]?.trim(); if (k) prot.add(k); }
    for (const line of String(rd.toggles ?? '').split('\n')) { const k = line.split('=')[0]?.trim(); if (k) { prot.add(k); prot.add('toggle_' + k); } }
    for (const a of [...(rd.assets ?? []), ...(rd.emotions ?? [])]) if (a?.[0]) prot.add(String(a[0]));
    for (const a of rd.ccAssets ?? []) if (a?.name) prot.add(String(a.name));
    for (const t of rd.triggers ?? []) {
        const walk = (o) => { if (!o || typeof o !== 'object') return; for (const [k, v] of Object.entries(o)) { if (typeof v === 'string' && isNameField(o, k) && k !== 'type') prot.add(v); else walk(v); } };
        walk(t.conditions); walk(t.effect);
    }
    const collectFromUnit = (u) => { for (const raw of u.masks) T.collectTerms(raw, prot, terms); };

    // prose / term / code item makers
    const prose = (section, label, path, text) => {
        if (!T.hasForeign(text)) return;
        const u = newUnit(text);
        collectFromUnit(u);
        add({ section, label, kind: 'prose', path, original: text, units: [u] });
    };
    const term = (section, label, path, text) => {
        if (!T.hasForeign(text)) return;
        T.collectTerms(text, prot, terms);
        add({ section, label, kind: 'term', path, original: text, units: [] });
    };
    const regex = (section, label, path, src) => {
        if (!T.hasForeign(src)) return;
        T.collectRegexTerms(src, prot, terms);
        add({ section, label, kind: 'regex', path, original: src, units: [] });
    };
    const lua = (section, label, path, code) => {
        if (!T.hasForeign(code)) return;
        const lits = [];
        for (const lit of T.luaStrings(code)) {
            if (!T.hasForeign(lit.value) || prot.has(lit.value)) continue;
            if (looksLikeProse(lit.value)) { const u = newUnit(lit.value); collectFromUnit(u); lits.push({ value: lit.value, unit: u }); }
            else { T.collectTerms(lit.value, prot, terms); lits.push({ value: lit.value, unit: null }); }
        }
        if (!lits.length) return;
        add({ section, label, kind: 'lua', path, original: code, units: lits.filter(l => l.unit).map(l => l.unit), lits });
    };

    // --- card ---
    term('Card', 'Name', ['card', 'name'], String(card.name ?? ''));
    for (const [k, label] of CARD_FIELDS) prose('Card', label, ['card', k], String(card[k] ?? ''));
    (card.alternate_greetings ?? []).forEach((g, i) => prose('Card', `Alternate greeting ${i + 1}`, ['card', 'alternate_greetings', i], String(g ?? '')));
    (card.group_only_greetings ?? []).forEach((g, i) => prose('Card', `Group greeting ${i + 1}`, ['card', 'group_only_greetings', i], String(g ?? '')));
    if (rd.additionalText) prose('Card', 'Additional text', ['rd', 'additionalText'], String(rd.additionalText));

    // --- lorebook ---
    (rd.lorebook ?? []).forEach((e, i) => {
        const name = e.comment || e.key || `#${i + 1}`;
        term('Lorebook', `${name} · name`, ['rd', 'lorebook', i, 'comment'], String(e.comment ?? ''));
        const keyKind = e.useRegex ? regex : term;
        keyKind('Lorebook', `${name} · keys`, ['rd', 'lorebook', i, 'key'], String(e.key ?? ''));
        keyKind('Lorebook', `${name} · secondary keys`, ['rd', 'lorebook', i, 'secondkey'], String(e.secondkey ?? ''));
        prose('Lorebook', `${name} · content`, ['rd', 'lorebook', i, 'content'], String(e.content ?? ''));
    });

    // --- regex ---
    (rd.regex ?? []).forEach((r, i) => {
        const name = r.comment || `#${i + 1}`;
        term('Regex', `${name} · name`, ['rd', 'regex', i, 'comment'], String(r.comment ?? ''));
        regex('Regex', `${name} · pattern`, ['rd', 'regex', i, 'in'], String(r.in ?? ''));
        prose('Regex', `${name} · replacement`, ['rd', 'regex', i, 'out'], String(r.out ?? ''));
    });

    // --- triggers ---
    (rd.triggers ?? []).forEach((t, i) => {
        const name = t.comment || `#${i + 1}`;
        term('Triggers', `${name} · name`, ['rd', 'triggers', i, 'comment'], String(t.comment ?? ''));
        const walk = (o, path) => {
            if (!o || typeof o !== 'object') return;
            for (const [k, v] of Object.entries(o)) {
                const p = [...path, k];
                if (typeof v === 'string') {
                    if (isNameField(o, k) || !T.hasForeign(v)) continue;
                    if (k === 'code' && o.type === 'triggerlua') lua('Lua', `${name} · Lua`, p, v);
                    else if (k === 'regex' || k === 'pattern') regex('Triggers', `${name} · ${k}`, p, v);
                    else if (looksLikeProse(v)) prose('Triggers', `${name} · ${k}`, p, v);
                    else term('Triggers', `${name} · ${k}`, p, v);
                } else walk(v, p);
            }
        };
        walk(t.conditions, ['rd', 'triggers', i, 'conditions']);
        walk(t.effect, ['rd', 'triggers', i, 'effect']);
    });

    // --- background, variables, toggles ---
    prose('Background', 'Background embedding', ['rd', 'backgroundHTML'], String(rd.backgroundHTML ?? ''));
    if (T.hasForeign(rd.defaultVariables)) {
        const lines = String(rd.defaultVariables).split('\n');
        const units = [];
        const parts = lines.map(line => {
            const eq = line.indexOf('=');
            if (eq < 0) return { line };
            const value = line.slice(eq + 1);
            if (!T.hasForeign(value) || prot.has(value)) return { line };
            if (looksLikeProse(value)) { const u = newUnit(value); collectFromUnit(u); units.push(u); return { key: line.slice(0, eq), unit: u, value }; }
            T.collectTerms(value, prot, terms);
            return { key: line.slice(0, eq), value };
        });
        add({ section: 'Variables', label: 'Default variables', kind: 'vars', path: ['rd', 'defaultVariables'], original: rd.defaultVariables, units, parts });
    }
    if (T.hasForeign(rd.toggles)) {
        T.collectTerms(String(rd.toggles).split('\n').map(l => l.slice(l.indexOf('=') + 1)).join('\n'), prot, terms);
        add({ section: 'Variables', label: 'Toggles', kind: 'toggles', path: ['rd', 'toggles'], original: rd.toggles, units: [] });
    }
    return { avatar: char.avatar, name: char.name, card, rd, items, prot, terms, glossary: new Map(), glossaryEdited: new Set(), target: getSettings().translateTarget || 'English', saved: null };
}

/* ------------------------------------------------------------------ */
/* Building translations from units + glossary                         */
/* ------------------------------------------------------------------ */
function glossaryFix(project) {
    return (raw) => T.applyGlossary(raw, project.glossary, project.prot);
}

function unitText(project, u) {
    if (u.out === null) return null;
    return T.unmask(u.out, u.masks, glossaryFix(project));
}

/** Recomputes an item's translation (unless the user edited it). */
export function buildItem(project, it) {
    if (it.edited) return;
    const g = (s) => T.applyGlossary(s, project.glossary, project.prot);
    let text = null;
    switch (it.kind) {
        case 'term': text = g(it.original); break;
        case 'regex': text = T.applyGlossaryRegex(it.original, project.glossary, project.prot); break;
        case 'prose': text = unitText(project, it.units[0]); break;
        case 'lua': {
            const byValue = new Map(it.lits.map(l => [l.value, l]));
            text = T.rewriteLuaStrings(it.original, (lit) => {
                const l = byValue.get(lit.value);
                if (!l) return null;
                return l.unit ? (unitText(project, l.unit) ?? lit.value) : g(lit.value);
            });
            break;
        }
        case 'vars':
            text = it.parts.map(p => (p.key === undefined ? p.line : `${p.key}=${p.unit ? (unitText(project, p.unit) ?? p.value) : g(p.value)}`)).join('\n');
            break;
        case 'toggles':
            text = String(it.original).split('\n').map(line => {
                const eq = line.indexOf('=');
                if (eq < 0) return line;
                return line.slice(0, eq + 1) + line.slice(eq + 1).split('=').map(seg => (/^(select|text|textarea|group|groupEnd|divider|caption)$/.test(seg) ? seg : g(seg))).join('=');
            }).join('\n');
            break;
    }
    it.translation = text;
    const unitsDone = it.units.every(u => u.out !== null || u.error);
    const failed = it.units.filter(u => u.error);
    // Words this item needs from the glossary (code-like parts)
    const needs = it.kind === 'prose' ? [] : [...T.collectTerms(it.kind === 'lua' ? it.lits.filter(l => !l.unit).map(l => l.value).join('\n') : it.kind === 'vars' ? it.parts.filter(p => p.key !== undefined && !p.unit).map(p => p.value).join('\n') : it.original, project.prot)].filter(w => project.terms.has(w));
    const missing = needs.filter(w => !project.glossary.has(w));
    if (failed.length) { it.status = 'error'; it.note = failed[0].error; }
    else if (!unitsDone || (needs.length && !project.glossaryRan)) it.status = 'pending';
    else if (missing.length) { it.status = 'warn'; it.note = `No glossary translation for: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '…' : ''}. Add it in the Glossary section.`; }
    else {
        it.status = 'done';
        it.note = '';
        if (latinTarget(project.target) && text && T.foreignCount(withoutNames(text, project.prot)) > Math.max(3, T.foreignCount(withoutNames(it.original, project.prot)) * 0.25)) {
            it.status = 'warn';
            it.note = 'Part of it is still untranslated (names kept on purpose, or the glossary lacks some words).';
        }
    }
}

function withoutNames(text, names) {
    let s = String(text ?? '');
    for (const n of [...names].sort((a, b) => b.length - a.length)) if (n && T.hasForeign(n)) s = s.split(n).join('');
    return s;
}

const latinTarget = (t) => !/japan|korea|chinese|mandarin|cantonese|russian|ukrain|thai|arab|hebrew|greek|hindi|bengali|tamil|georgian|armenian|日本|한국|中文/i.test(t);

export function buildAll(project) { for (const it of project.items) buildItem(project, it); }

/* ------------------------------------------------------------------ */
/* Talking to the model                                                 */
/* ------------------------------------------------------------------ */
function requestOpts() {
    const s = getSettings();
    return { maxTokens: Number(s.translateMaxTokens) || 4000 };
}

async function ask(system, user) {
    const reply = await sendRisuRequest([{ role: 'system', content: system }, { role: 'user', content: user }], 'translate', requestOpts());
    return T.parseJsonReply(reply);
}

function glossaryLines(project, text) {
    const lines = [];
    for (const [k, v] of project.glossary) {
        if (k !== v && text.includes(k)) lines.push(`${k} = ${v}`);
        if (lines.length >= 120) break;
    }
    return lines.length ? `Glossary (use these translations):\n${lines.join('\n')}\n\n` : '';
}

async function translateTerms(project, list, signal) {
    const context = String(project.card.description ?? '').slice(0, 1500);
    const system = `You translate terms from a role-play character card into ${project.target}. The terms are names, places, labels, status words, options and short phrases used in the bot's text and scripts. Translate each one as it would appear in ${project.target} text or UI. Transliterate personal names. Use one translation per meaning. Keep numbers and symbols. Reply with only a JSON object that maps every original term to its translation.`;
    const batches = [];
    let cur = [], size = 0;
    for (const t of list) {
        if (cur.length && (cur.length >= 120 || size + t.length > 3000)) { batches.push(cur); cur = []; size = 0; }
        cur.push(t); size += t.length + 4;
    }
    if (cur.length) batches.push(cur);
    let done = 0;
    for (const b of batches) {
        if (signal.aborted) return;
        try {
            const res = await ask(system, `Context from the character description:\n${context}\n\nTerms:\n${JSON.stringify(b)}`);
            for (const t of b) {
                const v = res?.[t];
                if (typeof v === 'string' && v.trim() && !project.glossaryEdited.has(t)) project.glossary.set(t, v.trim());
            }
        } catch (e) {
            console.warn('[RisuCompat] glossary batch failed', e);
        }
        signal.progress?.(`Glossary ${++done}/${batches.length}`);
    }
}

function proseSystem(target) {
    return `You are a professional translator localizing a role-play character card into ${target}. Translate every value of the JSON object you are given and keep its keys.
- Tokens like ⟦12⟧ stand for hidden code. Copy every token exactly once and unchanged, where it belongs in the translated text.
- Keep the formatting: line breaks, markdown, *actions*, "quotes", brackets, lists and emoji.
- Translate everything else into natural ${target}. Don't summarize, shorten, add notes or censor.
- Use the glossary translations when those terms appear.
Reply with only the JSON object.`;
}

/** Segments still to translate: [{ unit, seg, text }]. */
function pendingSegments(project, items) {
    const max = Number(getSettings().translateBatchChars) || 2500;
    const segs = [];
    for (const it of items) {
        if (!it.include || it.edited) continue;
        for (const u of it.units) {
            if (u.out !== null) continue;
            u.error = null;
            if (!T.hasForeign(u.masked)) { u.out = u.masked; continue; }
            u.parts = T.splitText(u.masked, max);
            u.partOut = u.parts.map(() => null);
            u.parts.forEach((text, seg) => { if (T.hasForeign(text)) segs.push({ unit: u, seg, text }); else u.partOut[seg] = text; });
        }
    }
    return segs;
}

function finishUnit(u) {
    if (u.partOut?.every(x => x !== null)) u.out = u.partOut.join('');
}

async function translateBatch(project, batch, signal) {
    const obj = {};
    batch.forEach((s, i) => { obj[String(i + 1)] = s.text; });
    const allText = batch.map(s => s.text).join('\n');
    let res = null;
    try { res = await ask(proseSystem(project.target), glossaryLines(project, allText) + JSON.stringify(obj, null, 1)); }
    catch (e) { res = null; if (batch.length === 1) batch[0].lastError = e.message; }
    const retry = [];
    batch.forEach((s, i) => {
        const v = res?.[String(i + 1)];
        if (typeof v === 'string' && T.tokensMatch(s.text, v)) s.unit.partOut[s.seg] = v;
        else retry.push(s);
    });
    // One more try, one segment at a time, with the missing tokens spelled out.
    for (const s of retry) {
        if (signal.aborted) return;
        if (s.retried) { s.unit.error = s.lastError ? `Model reply unusable: ${s.lastError}` : 'The model changed or dropped hidden code markers (⟦n⟧). Re-translate or edit by hand.'; continue; }
        s.retried = true;
        const tokens = [...T.tokenCounts(s.text).keys()].map(k => `⟦${k}⟧`).join(' ');
        try {
            const r = await ask(proseSystem(project.target) + (tokens ? `\nThis text contains these tokens, each must appear exactly once: ${tokens}` : ''), glossaryLines(project, s.text) + JSON.stringify({ 1: s.text }));
            if (typeof r?.['1'] === 'string' && T.tokensMatch(s.text, r['1'])) s.unit.partOut[s.seg] = r['1'];
            else s.unit.error = 'The model changed or dropped hidden code markers (⟦n⟧). Re-translate or edit by hand.';
        } catch (e) {
            s.unit.error = `Request failed: ${e.message}`;
        }
    }
    for (const s of batch) finishUnit(s.unit);
}

/**
 * Runs (or continues) the translation. Only what isn't translated yet is sent.
 * @param {object} project
 * @param {{ aborted: boolean, progress?: (text: string) => void }} signal
 * @param {object[]} [only] limit to these items (re-translate)
 */
export async function runTranslation(project, signal, only = null) {
    const items = only ?? project.items;
    // 1. glossary for words used in code
    const missing = [...project.terms].filter(t => !project.glossary.has(t));
    if (missing.length && !only) {
        signal.progress?.(`Glossary: ${missing.length} terms…`);
        await translateTerms(project, missing, signal);
    }
    if (!signal.aborted) project.glossaryRan = true;
    buildAll(project);
    // 2. text
    const segs = pendingSegments(project, items);
    const max = Number(getSettings().translateBatchChars) || 2500;
    const batches = [];
    let cur = [], size = 0;
    for (const s of segs) {
        if (cur.length && size + s.text.length > max) { batches.push(cur); cur = []; size = 0; }
        cur.push(s); size += s.text.length;
    }
    if (cur.length) batches.push(cur);
    let done = 0;
    const conc = Math.max(1, Math.min(4, Number(getSettings().translateConcurrency) || 2));
    const queue = [...batches];
    const worker = async () => {
        while (queue.length && !signal.aborted) {
            const b = queue.shift();
            await translateBatch(project, b, signal);
            done++;
            buildAll(project);
            signal.progress?.(`Translating ${done}/${batches.length}`, true);
        }
    };
    await Promise.all(Array.from({ length: Math.min(conc, batches.length || 1) }, worker));
    buildAll(project);
}

/** Forgets the model output of these items so they get translated again. */
export function resetItems(project, items) {
    for (const it of items) {
        it.edited = false;
        for (const u of it.units) { u.out = null; u.error = null; u.parts = null; u.partOut = null; }
        buildItem(project, it);
    }
}

/* ------------------------------------------------------------------ */
/* Saving the copy                                                      */
/* ------------------------------------------------------------------ */
function setPath(root, path, value) {
    let o = root;
    for (let i = 0; i < path.length - 1; i++) { o = o?.[path[i]]; if (o === undefined || o === null) return; }
    o[path[path.length - 1]] = value;
}

/** Card + RisuAI data with the translations applied. */
export function applyProject(project) {
    const root = { card: structuredClone(project.card), rd: structuredClone(project.rd) };
    for (const it of project.items) {
        if (!it.include || it.translation === null || it.status === 'error' && !it.edited) continue;
        setPath(root, it.path, it.translation);
    }
    root.rd.translatedFrom = { avatar: project.avatar, name: project.name, language: project.target, at: Date.now() };
    return root;
}

export async function saveCopy(project, onProgress) {
    const { card, rd } = applyProject(project);
    const ext = structuredClone(card.extensions ?? {});
    ext[EXT_KEY] = rd;
    const data = { ...card, extensions: ext };
    data.name = String(data.name || project.name);
    const stCard = { spec: 'chara_card_v2', spec_version: '2.0', data };
    Object.assign(stCard, { name: data.name, description: data.description ?? '', personality: data.personality ?? '', scenario: data.scenario ?? '', first_mes: data.first_mes ?? '', mes_example: data.mes_example ?? '' });
    let image = null;
    try {
        const r = await fetch(`/characters/${encodeURIComponent(project.avatar)}`);
        if (r.ok) image = new Uint8Array(await r.arrayBuffer());
    } catch { }
    return createCharacterCopy(stCard, image, rd.emotions ?? [], onProgress);
}

/* ------------------------------------------------------------------ */
/* Review popup                                                         */
/* ------------------------------------------------------------------ */
const projects = new Map(); // avatar → project (kept until the page reloads)

function modelLabel() {
    const id = profileForMode('translate');
    if (!id) return 'your main connection';
    const p = listProfiles().find(x => x.id === id);
    return p ? `connection profile "${p.name}"` : 'your main connection';
}

const STATUS = { pending: ['·', 'Not translated yet'], done: ['✓', 'Translated'], warn: ['!', ''], error: ['✗', ''] };

function rowHtml(it) {
    const [sym, title] = STATUS[it.status] ?? STATUS.pending;
    const canRedo = it.units.length > 0;
    return `<div class="risu-tr-row risu-tr-${it.status}" data-id="${it.id}">
<div class="risu-tr-head">
  <label class="checkbox_label"><input type="checkbox" class="risu-tr-inc" ${it.include ? 'checked' : ''}><span class="risu-tr-label">${esc(it.label)}</span></label>
  <span class="risu-tr-status" title="${esc(it.note || title)}">${sym}</span>
  ${it.edited ? '<span class="risu-tr-tag">edited</span>' : ''}
  ${canRedo ? '<div class="menu_button menu_button_icon risu-tr-redo" title="Translate this again"><i class="fa-solid fa-rotate"></i></div>' : ''}
</div>
${it.note ? `<div class="risu-tr-note">${esc(it.note)}</div>` : ''}
<div class="risu-tr-pair">
  <textarea class="text_pole risu-tr-orig" readonly rows="${Math.min(10, Math.max(2, Math.ceil(it.original.length / 70)))}">${esc(it.original)}</textarea>
  <textarea class="text_pole risu-tr-out" rows="${Math.min(10, Math.max(2, Math.ceil(it.original.length / 70)))}" placeholder="Not translated yet">${esc(it.translation ?? '')}</textarea>
</div></div>`;
}

function sectionStats(items) {
    const c = { done: 0, warn: 0, error: 0, pending: 0 };
    for (const it of items) c[it.status] = (c[it.status] ?? 0) + 1;
    return `${items.length} · ${c.done} ✓${c.warn ? ` · ${c.warn} !` : ''}${c.error ? ` · ${c.error} ✗` : ''}${c.pending ? ` · ${c.pending} left` : ''}`;
}

/** Rough size of the job, shown before starting. */
function estimate(project) {
    const max = Number(getSettings().translateBatchChars) || 2500;
    let chars = 0;
    for (const it of project.items) for (const u of it.units) if (T.hasForeign(u.masked)) chars += u.masked.length;
    const termChars = [...project.terms].reduce((a, t) => a + t.length + 4, 0);
    const requests = Math.ceil(chars / max) + Math.ceil(termChars / 3000);
    return `${project.items.length} items · about ${Math.round((chars + termChars) / 1000)}k characters of text · roughly ${requests} request${requests === 1 ? '' : 's'} to the model.`;
}

function buildReview(project, root) {
    const sections = [...new Set(project.items.map(i => i.section))];
    root.innerHTML = `
<div class="risu-tr">
  <h3>Translate "${esc(project.name)}"</h3>
  <p class="risu-tr-intro">The translation becomes a <b>new character</b>; the original stays as it is. It uses ${esc(modelLabel())} (set a profile for "Translate" under Auxiliary models to use another model). Variable and asset names are never translated; code stays as it is.</p>
  <p class="risu-tr-intro">${estimate(project)}</p>
  <div class="flex-container alignItemsCenter risu-tr-bar">
    <label>Into <input class="text_pole risu-tr-target" value="${esc(project.target)}" style="width:10em"></label>
    <div class="menu_button menu_button_icon risu-tr-start"><i class="fa-solid fa-language"></i><span>Translate</span></div>
    <div class="menu_button menu_button_icon risu-tr-stop" style="display:none"><i class="fa-solid fa-stop"></i><span>Stop</span></div>
    <div class="menu_button menu_button_icon risu-tr-retry" title="Translate the items marked ✗ again"><i class="fa-solid fa-rotate"></i><span>Retry failed</span></div>
    <span class="risu-tr-progress"></span>
  </div>
  <details class="risu-tr-section" data-section="__glossary"><summary><b>Glossary</b> <small>(${project.terms.size} words used in code; one translation each, applied everywhere)</small></summary><div class="risu-tr-body"></div></details>
  ${sections.map(s => `<details class="risu-tr-section" data-section="${esc(s)}"><summary><b>${esc(s)}</b> <small class="risu-tr-count"></small></summary><div class="risu-tr-body"></div></details>`).join('')}
</div>`;
    const byId = new Map(project.items.map(i => [i.id, i]));
    const refreshCounts = () => {
        root.querySelectorAll('.risu-tr-section[data-section]').forEach(d => {
            const s = d.dataset.section;
            if (s === '__glossary') return;
            d.querySelector('.risu-tr-count').textContent = `(${sectionStats(project.items.filter(i => i.section === s))})`;
        });
    };
    const renderSection = (d) => {
        const s = d.dataset.section;
        const body = d.querySelector('.risu-tr-body');
        if (s === '__glossary') {
            const rows = [...project.terms].sort((a, b) => a.localeCompare(b)).map(t => `<tr><td>${esc(t)}</td><td><input class="text_pole risu-tr-gl" data-term="${esc(t)}" value="${esc(project.glossary.get(t) ?? '')}" placeholder="not translated"></td></tr>`).join('');
            body.innerHTML = `<p><small>Words that appear inside code: patterns, conditions, variable values, keys, Lua strings, HTML attributes. Changing one updates every code place it's used right away. Text that was already translated keeps its wording: use ↻ on it to redo it with the new glossary.</small></p><table class="risu-tr-gltable">${rows}</table>`;
            return;
        }
        body.innerHTML = project.items.filter(i => i.section === s).map(rowHtml).join('');
    };
    const rerenderOpen = () => {
        root.querySelectorAll('.risu-tr-section[open]').forEach(d => { if (d.dataset.section !== '__glossary') renderSection(d); });
        refreshCounts();
    };
    root.addEventListener('toggle', (e) => { if (e.target.matches?.('.risu-tr-section') && e.target.open) renderSection(e.target); }, true);
    root.addEventListener('input', (e) => {
        const t = e.target;
        if (t.matches('.risu-tr-out')) {
            const it = byId.get(Number(t.closest('.risu-tr-row').dataset.id));
            it.translation = t.value; it.edited = true;
        } else if (t.matches('.risu-tr-gl')) {
            const term = t.dataset.term;
            if (t.value.trim()) project.glossary.set(term, t.value); else project.glossary.delete(term);
            project.glossaryEdited.add(term);
            clearTimeout(t._timer);
            t._timer = setTimeout(() => { buildAll(project); refreshCounts(); }, 300);
        } else if (t.matches('.risu-tr-target')) {
            project.target = t.value.trim() || 'English';
            getSettings().translateTarget = project.target; saveSettings();
        }
    });
    root.addEventListener('change', (e) => {
        if (e.target.matches('.risu-tr-inc')) byId.get(Number(e.target.closest('.risu-tr-row').dataset.id)).include = e.target.checked;
    });

    let signal = null;
    const bar = root.querySelector('.risu-tr-bar');
    const progress = root.querySelector('.risu-tr-progress');
    const run = async (only = null) => {
        if (signal) return;
        signal = { aborted: false, progress: (text, partial) => { progress.textContent = text; if (partial) rerenderOpen(); } };
        bar.querySelector('.risu-tr-start').style.display = 'none';
        bar.querySelector('.risu-tr-stop').style.display = '';
        const end = busyStart('RisuAI: translating…');
        try {
            await runTranslation(project, signal, only);
            const left = project.items.filter(i => i.include && i.status === 'pending').length;
            const bad = project.items.filter(i => i.status === 'error').length;
            progress.textContent = signal.aborted ? 'Stopped. Press Translate to continue.' : bad ? `Done, ${bad} item(s) failed (✗).` : left ? `${left} item(s) left.` : 'Done. Check it, then save.';
        } catch (e) {
            progress.textContent = 'Error: ' + e.message;
        } finally {
            end();
            signal = null;
            bar.querySelector('.risu-tr-start').style.display = '';
            bar.querySelector('.risu-tr-stop').style.display = 'none';
            rerenderOpen();
            const gl = root.querySelector('.risu-tr-section[data-section="__glossary"]');
            if (gl.open) renderSection(gl);
        }
    };
    bar.querySelector('.risu-tr-start').addEventListener('click', () => run());
    bar.querySelector('.risu-tr-stop').addEventListener('click', () => { if (signal) { signal.aborted = true; progress.textContent = 'Stopping after the current request…'; } });
    bar.querySelector('.risu-tr-retry').addEventListener('click', () => {
        const failed = project.items.filter(i => i.status === 'error');
        if (!failed.length) { progress.textContent = 'Nothing failed.'; return; }
        resetItems(project, failed);
        run(failed);
    });
    root.addEventListener('click', (e) => {
        const redo = e.target.closest('.risu-tr-redo');
        if (!redo) return;
        const it = byId.get(Number(redo.closest('.risu-tr-row').dataset.id));
        resetItems(project, [it]);
        run([it]);
    });
    refreshCounts();
}

/** Opens the translator for the current character. */
export async function openTranslator() {
    const c = ctx();
    let char = getCurrentSTCharacter();
    if (!char) { globalThis.toastr?.info('Open a chat with the bot first.'); return; }
    if (char.shallow && c.unshallowCharacter) { await c.unshallowCharacter(c.characterId); char = getCurrentSTCharacter(); }
    if (!getRisuData(char)) { globalThis.toastr?.info('This character wasn\'t imported from RisuAI.'); return; }
    let project = projects.get(char.avatar);
    if (!project || project.saved) {
        project = collectProject(char);
        buildAll(project);
        projects.set(char.avatar, project);
    }
    if (!project.items.length) { globalThis.toastr?.info('Nothing to translate: no text in another script (Korean, Japanese, Chinese, Cyrillic…) was found.', 'RisuAI translate'); return; }
    const root = document.createElement('div');
    buildReview(project, root);
    const popup = new c.Popup(root, c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, okButton: 'Save as new character', cancelButton: 'Close', allowEscapeClose: false,
        onClosing: async (p) => {
            if (p.result !== c.POPUP_RESULT.AFFIRMATIVE) return true;
            const pending = project.items.filter(i => i.include && (i.status === 'pending' || i.status === 'error') && !i.edited).length;
            if (pending) {
                const r = await c.callGenericPopup(`${pending} item(s) aren't translated (pending or failed). They will stay in the original language. Save anyway?`, c.POPUP_TYPE.CONFIRM);
                return r === c.POPUP_RESULT.AFFIRMATIVE;
            }
            return true;
        },
    });
    const result = await popup.show();
    if (result !== c.POPUP_RESULT.AFFIRMATIVE) {
        globalThis.toastr?.info('The translation is kept until you reload the page; open the translator again to continue.', 'RisuAI translate');
        return;
    }
    const end = busyStart('RisuAI: saving translation…');
    try {
        const r = await saveCopy(project, (t) => { });
        project.saved = r;
        const name = c.characters[r.index]?.name ?? 'The translated bot';
        globalThis.toastr?.success(`${name} was saved as a new character.`, 'RisuAI translate');
        if (r.index >= 0) {
            const go = await c.callGenericPopup(`<h3>${esc(name)} saved</h3><p>Open a chat with the translated bot now?</p>`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Open', cancelButton: 'Later' });
            if (go === c.POPUP_RESULT.AFFIRMATIVE) await c.selectCharacterById(r.index);
        }
    } catch (e) {
        globalThis.toastr?.error(e.message, 'RisuAI translate');
    } finally {
        end();
    }
}

export const _test = { projects };
