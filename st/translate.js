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
import { getCurrentSTCharacter, getRisuData, saveRisuData, EXT_KEY, isRisuBot } from './bridge.js';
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

const VAR_KEYS = new Set(['var', 'inputVar', 'outputVar', 'result', 'resultVar', 'arrayVar', 'dictVar', 'indexVar']);
/** Trigger field holding a variable name (as opposed to an operator, role…). */
function isVarField(obj, key) {
    if (VAR_KEYS.has(key) || /Var$/.test(key)) return true;
    if (key === 'value' && obj.valueType === 'var') return true;
    if (key === 'source' && obj.sourceType === 'var') return true;
    if (key === 'target' && obj.targetType === 'var') return true;
    return false;
}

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
/**
 * @param {object} char full SillyTavern character
 * @param {{ translateVars?: boolean, translateAssets?: boolean }} opts optional, riskier parts
 */
export function collectProject(char, opts = {}) {
    const card = structuredClone(char.data ?? {});
    for (const [k] of CARD_FIELDS) if (card[k] === undefined && typeof char[k] === 'string') card[k] = char[k];
    card.name ??= char.name;
    const rd = structuredClone(getRisuData(char) ?? {});
    const items = [];
    const prot = new Set();
    const terms = new Set();
    let n = 0;
    const add = (it) => { it.id = ++n; it.include = true; it.edited = false; it.translation = null; it.status = 'pending'; it.note = ''; items.push(it); return it; };

    // --- names: variables, assets, toggles (protected unless opted in) ---
    const varNames = new Set(), assetNames = new Set(), fixed = new Set();
    const texts = [];
    const visit = (v) => { if (typeof v === 'string') texts.push(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) visit(x); };
    visit(card); visit(rd);
    for (const t of texts) { for (const x of T.cbsVarNames(t)) varNames.add(x); for (const x of T.luaVarNames(t)) varNames.add(x); }
    for (const line of String(rd.defaultVariables ?? '').split('\n')) { const k = line.split('=')[0]?.trim(); if (k) varNames.add(k); }
    for (const line of String(rd.toggles ?? '').split('\n')) { const k = line.split('=')[0]?.trim(); if (k) { varNames.add(k); varNames.add('toggle_' + k); } }
    for (const a of [...(rd.assets ?? []), ...(rd.emotions ?? [])]) if (a?.[0]) assetNames.add(String(a[0]));
    for (const a of rd.ccAssets ?? []) if (a?.name) assetNames.add(String(a.name));
    for (const t of rd.triggers ?? []) {
        const walk = (o) => { if (!o || typeof o !== 'object') return; for (const [k, v] of Object.entries(o)) { if (typeof v === 'string' && isNameField(o, k) && k !== 'type') (isVarField(o, k) ? varNames : fixed).add(v); else walk(v); } };
        walk(t.conditions); walk(t.effect);
    }
    for (const x of fixed) prot.add(x);
    // Variable names are kept where they're used as names (see
    // applyGlossaryKeepingVarRefs, Lua var-name arguments, trigger fields,
    // default-variable keys), but translated where the same word is shown or
    // matched (status labels, patterns, lorebook text).
    if (!opts.translateAssets) for (const x of assetNames) prot.add(x);
    const collectFromUnit = (u) => { for (const raw of u.masks) T.collectTerms(raw, prot, terms); };
    // translating: text in another script; proofreading: any real text
    const want = opts.proofread ? hasWords : T.hasForeign;

    // prose / term / code item makers
    const prose = (section, label, path, text) => {
        if (!want(text)) return;
        const u = newUnit(text);
        collectFromUnit(u);
        add({ section, label, kind: 'prose', path, original: text, units: [u] });
    };
    const term = (section, label, path, text) => {
        if (opts.proofread || !T.hasForeign(text)) return; // names scripts match exactly: not proofread
        T.collectTerms(text, prot, terms);
        add({ section, label, kind: 'term', path, original: text, units: [] });
    };
    const regex = (section, label, path, src) => {
        if (opts.proofread || !T.hasForeign(src)) return;
        T.collectRegexTerms(src, prot, terms);
        add({ section, label, kind: 'regex', path, original: src, units: [] });
    };
    const lua = (section, label, path, code) => {
        if (!want(code)) return;
        const lits = [];
        const varArgs = T.luaVarArgStarts(code);
        for (const lit of T.luaStrings(code)) {
            if (!want(lit.value) || prot.has(lit.value)) continue;
            if (opts.proofread && !looksLikeProse(lit.value)) continue;
            // a string that is exactly a variable name is (very likely) used as one
            if (!opts.translateVars && (varArgs.has(lit.start) || varNames.has(lit.value))) continue;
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
                    if (!want(v)) continue;
                    if (isNameField(o, k)) {
                        if (opts.translateVars && isVarField(o, k)) term('Triggers', `${name} · ${k} (variable name)`, p, v);
                        continue;
                    }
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

    // --- asset names (optional) ---
    if (opts.translateAssets) {
        (rd.assets ?? []).forEach((a, i) => term('Assets', `Asset ${a?.[0]}`, ['rd', 'assets', i, 0], String(a?.[0] ?? '')));
        (rd.emotions ?? []).forEach((a, i) => term('Assets', `Emotion ${a?.[0]}`, ['rd', 'emotions', i, 0], String(a?.[0] ?? '')));
        (rd.ccAssets ?? []).forEach((a, i) => term('Assets', `Card asset ${a?.name}`, ['rd', 'ccAssets', i, 'name'], String(a?.name ?? '')));
    }

    // --- background, variables, toggles ---
    prose('Background', 'Background embedding', ['rd', 'backgroundHTML'], String(rd.backgroundHTML ?? ''));
    if (T.hasForeign(rd.defaultVariables) && (opts.translateVars || String(rd.defaultVariables).split('\n').some(l => T.hasForeign(l.slice(l.indexOf('=') + 1))))) {
        const lines = String(rd.defaultVariables).split('\n');
        const units = [];
        const parts = lines.map(line => {
            const eq = line.indexOf('=');
            if (eq < 0) return { line };
            const value = line.slice(eq + 1);
            if (opts.translateVars) T.collectTerms(line.slice(0, eq), prot, terms);
            if (!T.hasForeign(value) || prot.has(value)) return { key: line.slice(0, eq), value, plain: true };
            if (looksLikeProse(value)) { const u = newUnit(value); collectFromUnit(u); units.push(u); return { key: line.slice(0, eq), unit: u, value }; }
            T.collectTerms(value, prot, terms);
            return { key: line.slice(0, eq), value };
        });
        add({ section: 'Variables', label: 'Default variables', kind: 'vars', path: ['rd', 'defaultVariables'], original: rd.defaultVariables, units, parts });
    }
    if (T.hasForeign(rd.toggles)) {
        T.collectTerms(String(rd.toggles).split('\n').map(l => (opts.translateVars ? l : l.slice(l.indexOf('=') + 1))).join('\n'), prot, terms);
        add({ section: 'Variables', label: 'Toggles', kind: 'toggles', path: ['rd', 'toggles'], original: rd.toggles, units: [] });
    }
    // Where short (ambiguous) terms are used, so the model can tell e.g. the
    // Korean counter 개 ("3개" = 3 pieces) from 개 "dog".
    const termContexts = new Map();
    for (const t of terms) {
        if ([...t].length > 3) continue;
        const snippets = [];
        for (const text of texts) {
            let i = text.indexOf(t);
            while (i >= 0 && snippets.length < 2) {
                const snip = text.slice(Math.max(0, i - 30), i + t.length + 30).replace(/\s+/g, ' ').trim();
                if (!snippets.includes(snip)) snippets.push(snip);
                i = text.indexOf(t, i + t.length);
            }
            if (snippets.length >= 2) break;
        }
        if (snippets.length) termContexts.set(t, snippets);
    }
    const project = { avatar: char.avatar, name: char.name, instructions: getSettings().translateInstructions?.[char.avatar] ?? '', card, rd, items, prot, terms, termContexts, varNames, assetNames, opts: { ...opts }, glossary: new Map(), glossaryEdited: new Set(), glossaryReviews: new Map(), target: getSettings().translateTarget || 'English', saved: null, mode: opts.proofread ? 'proofread' : 'translate' };
    if (opts.proofread) {
        // nothing is translated: every text starts as itself, and only fixes change it
        project.items = items.filter(it => it.kind === 'prose' || it.kind === 'lua' && it.lits.some(l => l.unit));
        project.items.forEach((it, i) => { it.id = i + 1; it.status = 'done'; });
        for (const it of project.items) for (const u of it.units) { u.out = u.masked; u.parts = [u.masked]; u.partOut = [u.masked]; }
        project.terms = new Set();
        project.termContexts = new Map();
    }
    return project;
}

/** Has real words (not just code, numbers or symbols). */
function hasWords(text) {
    const { masked } = T.mask(String(text ?? ''));
    return /\p{L}{3,}/u.test(masked.replace(/⟦\d+⟧/g, ' '));
}

/** Collects again with other options, keeping the work done so far. */
export function rebuildProject(old, char, opts) {
    const p = collectProject(char, opts);
    p.glossary = old.glossary; p.glossaryEdited = old.glossaryEdited; p.glossaryRan = old.glossaryRan && [...p.terms].every(t => old.terms.has(t));
    p.target = old.target;
    p.instructions = old.instructions;
    const prev = new Map(old.items.map(i => [i.path.join('\u0001'), i]));
    for (const it of p.items) {
        const o = prev.get(it.path.join('\u0001'));
        if (!o || o.kind !== it.kind || o.original !== it.original) continue;
        it.include = o.include; it.edited = o.edited; if (o.edited) it.translation = o.translation;
        it.units.forEach((u, k) => {
            const ou = o.units[k];
            if (ou && ou.masked === u.masked) { u.out = ou.out; u.error = ou.error; u.parts = ou.parts; u.partOut = ou.partOut; }
        });
    }
    buildAll(p);
    return p;
}

/* ------------------------------------------------------------------ */
/* Building translations from units + glossary                         */
/* ------------------------------------------------------------------ */
function glossaryFix(project) {
    if (project.opts.translateVars) return (raw) => T.applyGlossary(raw, project.glossary, project.prot);
    return (raw) => T.applyGlossaryKeepingVarRefs(raw, project.glossary, project.prot);
}

function unitText(project, u) {
    if (u.out === null) return null;
    return T.unmask(u.out, u.masks, glossaryFix(project));
}

/** Recomputes an item's translation (unless the user edited it). */
export function buildItem(project, it) {
    if (it.edited) return;
    const g = glossaryFix(project);
    let text = null;
    switch (it.kind) {
        case 'term': text = g(it.original); break;
        case 'regex':
            // {{macros}} inside a pattern (<cbs> flag) are code, the rest is regex
            text = String(it.original).split(/(\{\{[\s\S]*?\}\})/).map((part, k) => (k % 2 ? g(part) : T.applyGlossaryRegex(part, project.glossary, project.prot))).join('');
            break;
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
            text = it.parts.map(p => {
                if (p.key === undefined) return p.line;
                const key = project.opts.translateVars ? g(p.key) : p.key;
                return `${key}=${p.plain ? p.value : p.unit ? (unitText(project, p.unit) ?? p.value) : g(p.value)}`;
            }).join('\n');
            break;
        case 'toggles':
            text = String(it.original).split('\n').map(line => {
                const eq = line.indexOf('=');
                if (eq < 0) return line;
                return (project.opts.translateVars ? g(line.slice(0, eq)) : line.slice(0, eq)) + '=' + line.slice(eq + 1).split('=').map(seg => (/^(select|text|textarea|group|groupEnd|divider|caption)$/.test(seg) ? seg : g(seg))).join('=');
            }).join('\n');
            break;
    }
    it.translation = text;
    const unitsDone = it.units.every(u => u.out !== null || u.error);
    const failed = it.units.filter(u => u.error);
    // Words this item needs from the glossary (code-like parts)
    const needs = it.kind === 'prose' ? [] : [...T.collectTerms(it.kind === 'lua' ? it.lits.filter(l => !l.unit).map(l => l.value).join('\n') : it.kind === 'vars' ? it.parts.filter(p => p.key !== undefined && !p.unit).map(p => (project.opts.translateVars ? p.key + '\n' : '') + (p.plain ? '' : p.value)).join('\n') : it.original, project.prot)].filter(w => project.terms.has(w));
    const missing = needs.filter(w => !project.glossary.has(w));
    const kept = it.units.flatMap(u => u.kept ?? []);
    if (failed.length) { it.status = 'error'; it.note = failed[0].error; }
    else if (kept.length && unitsDone) { it.status = 'warn'; it.note = `${kept.length} small part${kept.length === 1 ? '' : 's'} couldn't be translated and stayed in the original language (${kept[0]}). Fix them by hand, or use ↻.`; }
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
    // code (macros, tags) may keep names on purpose
    let s = String(text ?? '').replace(/\{\{[\s\S]*?\}\}/g, '').replace(/<[^<>]*>/g, '');
    for (const n of [...names].sort((a, b) => b.length - a.length)) if (n && T.hasForeign(n)) s = s.split(n).join('');
    return s;
}

const latinTarget = (t) => !/japan|korea|chinese|mandarin|cantonese|russian|ukrain|thai|arab|hebrew|greek|hindi|bengali|tamil|georgian|armenian|日本|한국|中文/i.test(t);

export function buildAll(project) { for (const it of project.items) buildItem(project, it); }

/* ------------------------------------------------------------------ */
/* Talking to the model                                                 */
/* ------------------------------------------------------------------ */
/** Speed settings, clamped to sane ranges. */
export function speed() {
    const s = getSettings();
    const clamp = (v, lo, hi, d) => Math.max(lo, Math.min(hi, Number(v) || d));
    return {
        batch: clamp(s.translateBatchChars, 500, 20000, 3500),
        conc: clamp(s.translateConcurrency, 1, 8, 3),
        maxTokens: clamp(s.translateMaxTokens, 500, 64000, 8000),
    };
}

function requestOpts() {
    return { maxTokens: speed().maxTokens };
}

async function ask(system, user) {
    const reply = await sendRisuRequest([{ role: 'system', content: system }, { role: 'user', content: user }], 'translate', requestOpts());
    return T.parseJsonReply(reply);
}

function glossaryLines(project, text) {
    const keep = project.opts.translateAssets ? [] : [...project.assetNames].filter(n => T.hasForeign(n) && text.includes(n)).slice(0, 80);
    const keepLine = keep.length ? `Keep these names exactly as written, untranslated (they name images and files): ${keep.join(', ')}\n\n` : '';
    return keepLine + glossaryLinesOnly(project, text);
}

function glossaryLinesOnly(project, text) {
    const lines = [];
    for (const [k, v] of project.glossary) {
        if (k !== v && text.includes(k)) lines.push(v === '' ? `${k} = (no word of its own: leave it out)` : `${k} = ${v}`);
        if (lines.length >= 120) break;
    }
    return lines.length ? `Glossary (use these translations):\n${lines.join('\n')}\n\n` : '';
}

async function translateTerms(project, list, signal) {
    const context = String(project.card.description ?? '').slice(0, 1500);
    const system = `You translate terms from a role-play character card into ${project.target}. The terms are names, places, labels, status words, options and short phrases used in the bot's text and scripts. Translate each one as it would appear in ${project.target} text or UI. Transliterate personal names. Use one translation per meaning. Keep numbers and symbols. Short terms come with examples of where they are used: translate them for that use (a counter or particle like Korean 개 in "3개" means "pieces", not "dog"). If a counter or particle has no word of its own in ${project.target}, map it to "" (empty string). Reply with only a JSON object that maps every original term to its translation.`;
    const batches = [];
    let cur = [], size = 0;
    for (const t of list) {
        if (cur.length && (cur.length >= 120 || size + t.length > 3000)) { batches.push(cur); cur = []; size = 0; }
        cur.push(t); size += t.length + 4;
    }
    if (cur.length) batches.push(cur);
    let done = 0;
    const queue = [...batches];
    const worker = async () => {
        while (queue.length && !signal.aborted) {
            const b = queue.shift();
            try {
                const uses = b.filter(t => project.termContexts?.has(t)).map(t => `${t}: ${project.termContexts.get(t).map(x => `"${x}"`).join(' · ')}`);
                const res = await ask(system, `Context from the character description:\n${context}\n\n${uses.length ? `Where the short terms are used:\n${uses.join('\n')}\n\n` : ''}Terms:\n${JSON.stringify(b)}`);
                for (const t of b) {
                    const v = res?.[t];
                    if (typeof v === 'string' && !project.glossaryEdited.has(t) && (v.trim() || [...t].length <= 3)) project.glossary.set(t, v.trim());
                }
            } catch (e) {
                console.warn('[RisuCompat] glossary batch failed', e);
            }
            signal.progress?.(`Glossary ${++done}/${batches.length}`);
        }
    };
    await Promise.all(Array.from({ length: Math.min(speed().conc, batches.length || 1) }, worker));
}

function proseSystem(target) {
    return `You are a professional translator localizing a role-play character card into ${target}. You get numbered texts, each under a line like =====[1]=====.
- Tokens like ⟦12⟧ stand for hidden code. Copy every token exactly once and unchanged, where it belongs in the translated text.
- Keep the formatting: line breaks, markdown, *actions*, "quotes", brackets, lists and emoji.
- Translate everything else into natural ${target}. Don't summarize, shorten, add notes or censor; this is fiction.
- Use the glossary translations when those terms appear.
Reply in exactly the same format: each translation under its own =====[n]===== line, in the same order, and end with =====[END]=====. Write nothing else.`;
}

const FAIL = {
    cut: 'The reply was cut off. Raise "Max reply tokens" in Speed, or lower "Text per request".',
    tokens: 'The model changed or dropped hidden code markers (⟦n⟧).',
    missing: 'The model left this text out of its reply.',
};

/** The user's own instructions for this bot, for the model. */
function userInstructions(project, proofread = false) {
    const t = String(project.instructions ?? '').trim();
    if (!t) return '';
    return `\n\nInstructions from the user, follow them${proofread ? ' (they may ask for changes beyond fixing mistakes: make those too, and describe each in ISSUES)' : ''}:\n${t}\nKeep {{user}}, {{char}} and every other {{…}} macro exactly as they are; the hidden code tokens (⟦n⟧) still stay unchanged.`;
}

/** Where each text is from, so instructions like "only the first message" can be followed. */
function whereLines(labels) {
    if (!labels?.some(Boolean)) return '';
    return `Where the texts come from: ${labels.map((l, i) => `[${i + 1}] ${l || '?'}`).join('; ')}\n\n`;
}

/** Which hidden tokens are the player's / character's name, per text (for instructions about them). */
function nameLegend(pieces) {
    const parts = [];
    pieces.forEach((p, i) => {
        const ids = T.nameTokens(p.masks);
        const used = [...T.tokenCounts(p.text).keys()].filter(k => ids.has(k));
        if (used.length) parts.push(`[${i + 1}] ${used.map(k => `⟦${k}⟧ = ${p.masks[Number(k)]}`).join(', ')}`);
    });
    return parts.length ? `Tokens that are names: ${parts.join('; ')}. These may be dropped or reworded when the instructions need it (e.g. {{user}} → "you"); every other token must stay.\n\n` : '';
}
const nameOptional = (project, masks) => project.instructions ? T.nameTokens(masks) : null;

/** One request for several texts in marker format. */
async function askMarked(project, texts, extra = '', labels = null, masks = null) {
    const all = texts.join('\n');
    const legend = project.instructions && masks ? nameLegend(texts.map((text, i) => ({ text, masks: masks[i] }))) : '';
    const reply = await sendRisuRequest([
        { role: 'system', content: proseSystem(project.target) + userInstructions(project) + extra },
        { role: 'user', content: (project.instructions ? whereLines(labels) : '') + legend + glossaryLines(project, all) + T.formatMarked(texts) },
    ], 'translate', requestOpts());
    const parsed = T.parseMarked(reply);
    parsed.reply = String(reply ?? '');
    return parsed;
}

/** Why the reply for text #n can't be used, or null. */
function judge(parsed, n, text, optional = null) {
    const v = parsed.items.get(n);
    if (v === undefined) {
        if (!parsed.found) return { why: 'refused', detail: parsed.reply.trim().slice(0, 160) };
        return { why: parsed.ended ? 'missing' : 'cut' };
    }
    if (!T.tokensMatch(text, v, optional)) return { why: 'tokens' };
    return null;
}

function failText(f) {
    if (f.why === 'refused') return `The model didn't reply with a translation (its content filter may have refused)${f.detail ? `: "${f.detail}"` : ''}.`;
    if (f.why === 'error') return `Request failed: ${f.detail}`;
    return FAIL[f.why] ?? 'Translation failed.';
}

/**
 * Translates one piece of text; when that fails, splits it in half and
 * translates the halves (down to small pieces), so very long texts and texts that
 * trip a filter in one place still get through.
 */
async function translatePiece(project, text, signal, depth = 0, kept = [], label = '', masks = null) {
    if (signal.aborted) throw Object.assign(new Error('stopped'), { fail: { why: 'stopped' } });
    let fail;
    try {
        const tokens = [...T.tokenCounts(text).keys()].map(k => `⟦${k}⟧`).join(' ');
        const parsed = await askMarked(project, [text], tokens && depth > 0 ? `\nThis text contains these tokens, each must appear exactly once: ${tokens}` : '', [label], [masks]);
        fail = judge(parsed, 1, text, nameOptional(project, masks));
        if (!fail) return T.keepEdges(text, parsed.items.get(1));
    } catch (e) {
        fail = { why: 'error', detail: e.message };
    }
    // A failed request (network, API error) isn't retried in pieces: that would only multiply errors.
    if (fail.why !== 'error' && depth < 8 && text.length > 40) {
        const halves = T.splitHalf(text);
        if (halves.length === 2) {
            const out = [];
            for (const h of halves) out.push(T.hasForeign(h) ? await translatePiece(project, h, signal, depth + 1, kept, label, masks) : h);
            return out.join('');
        }
    }
    // Inside a long text: keep this small piece in the original language and go on.
    if (depth > 0 && fail.why !== 'error') { kept.push(failText(fail)); return text; }
    throw Object.assign(new Error(failText(fail)), { fail });
}

/** Segments still to translate: [{ unit, seg, text }]. */
function pendingSegments(project, items) {
    const max = speed().batch;
    const segs = [];
    for (const it of items) {
        if (!it.include || it.edited) continue;
        for (const u of it.units) {
            if (u.out !== null) continue;
            u.error = null; u.kept = null;
            if (!T.hasForeign(u.masked)) { u.out = u.masked; continue; }
            u.parts = T.splitText(u.masked, max);
            u.partOut = u.parts.map(() => null);
            u.parts.forEach((text, seg) => { if (T.hasForeign(text)) segs.push({ unit: u, seg, text, label: `${it.section} · ${it.label}` }); else u.partOut[seg] = text; });
        }
    }
    return segs;
}

function finishUnit(u) {
    if (u.partOut?.every(x => x !== null)) u.out = u.partOut.join('');
}

async function translateBatch(project, batch, signal) {
    let parsed = null, error = null;
    try { parsed = await askMarked(project, batch.map(s => s.text), '', batch.map(s => s.label), batch.map(s => s.unit.masks)); }
    catch (e) { error = e.message; }
    const retry = [];
    batch.forEach((s, i) => {
        const f = parsed ? judge(parsed, i + 1, s.text, nameOptional(project, s.unit.masks)) : { why: 'error', detail: error };
        if (!f) s.unit.partOut[s.seg] = T.keepEdges(s.text, parsed.items.get(i + 1));
        else retry.push(s);
    });
    // Alone, then in smaller pieces if needed.
    for (const s of retry) {
        if (signal.aborted) return;
        const kept = [];
        try {
            s.unit.partOut[s.seg] = await translatePiece(project, s.text, signal, 0, kept, s.label, s.unit.masks);
            if (kept.length) (s.unit.kept ??= []).push(...kept);
        } catch (e) { if (e.fail?.why !== 'stopped') s.unit.error = e.message; }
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
    const max = speed().batch;
    const batches = [];
    let cur = [], size = 0;
    for (const s of segs) {
        if (cur.length && size + s.text.length > max) { batches.push(cur); cur = []; size = 0; }
        cur.push(s); size += s.text.length;
    }
    if (cur.length) batches.push(cur);
    let done = 0;
    const conc = speed().conc;
    const queue = [...batches];
    const t0 = Date.now();
    signal.progress?.(`Translating 0/${batches.length}…`);
    const worker = async () => {
        while (queue.length && !signal.aborted) {
            const b = queue.shift();
            await translateBatch(project, b, signal);
            done++;
            buildAll(project);
            const per = (Date.now() - t0) / done;
            signal.progress?.(`Translating ${done}/${batches.length} · ${clock(Date.now() - t0)} so far${done < batches.length ? `, about ${clock(per * (batches.length - done))} left` : ''}`, true);
        }
    };
    await Promise.all(Array.from({ length: Math.min(conc, batches.length || 1) }, worker));
    buildAll(project);
}

function clock(ms) {
    const s = Math.round(ms / 1000);
    return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

/** Forgets the model output of these items so they get translated again. */
export function resetItems(project, items) {
    for (const it of items) {
        it.edited = false;
        for (const u of it.units) { u.out = null; u.error = null; u.parts = null; u.partOut = null; u.kept = null; }
        buildItem(project, it);
    }
}

/* ------------------------------------------------------------------ */
/* Code check (no model needed)                                         */
/* ------------------------------------------------------------------ */
function tagNames(s) {
    const m = new Map();
    for (const x of String(s ?? '').matchAll(/<\/?([a-zA-Z][\w-]*)/g)) { const k = x[0].startsWith('</') ? '/' + x[1].toLowerCase() : x[1].toLowerCase(); m.set(k, (m.get(k) ?? 0) + 1); }
    return m;
}
function countOf(s, re) { return (String(s ?? '').match(re) ?? []).length; }
function sameCounts(a, b) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) if (b.get(k) !== v) return false;
    return true;
}
function regexFlags(it, project) {
    if (it.path[1] !== 'regex' || it.path[3] !== 'in') return '';
    const f = String(project.rd.regex?.[it.path[2]]?.flag ?? 'g');
    return [...new Set(f.replace(/<[^>]*>/g, '').split('').filter(c => 'dgimsuyv'.includes(c)))].join('');
}

/** Does the script pass anything but a plain string as a variable name? */
function luaBuildsVarNames(code) {
    for (const m of String(code).matchAll(/\b(?:getChatVar|setChatVar|getGlobalVar|setGlobalVar|getState|setState|getTempVar|setTempVar)\s*\(\s*[^,()]+,\s*([^,)]+)/g)) {
        if (!/^(["'])(?:\\.|(?!\1).)*\1$/.test(m[1].trim())) return true;
    }
    return false;
}

let luaFactory = null;
async function luaSyntaxChecker() {
    try {
        const { LuaFactory } = await import('../risu/shim.js');
        luaFactory ??= new LuaFactory();
        const engine = await luaFactory.createEngine();
        return {
            check: async (code) => {
                engine.global.set('__risu_src', code);
                const err = await engine.doString('local f, e = load(__risu_src, "=script") return e');
                return err ? String(err) : null;
            },
            close: () => { try { engine.global.close(); } catch { } },
        };
    } catch (e) {
        return null;
    }
}

/**
 * Checks the translations for things that would break the bot: regex that no
 * longer compiles, Lua syntax errors, macros/tags/markers lost or added,
 * untranslated leftovers, glossary words missing, variable-name collisions.
 * Sets it.checks = [{ level: 'error'|'warn', msg }].
 */
export async function checkProject(project) {
    const lua = project.items.some(i => i.kind === 'lua' && i.translation) ? await luaSyntaxChecker() : null;
    const counts = { error: 0, warn: 0 };
    const translatedVarNames = new Map();
    if (project.opts.translateVars) for (const v of project.varNames) translatedVarNames.set(v, T.applyGlossary(v, project.glossary, project.prot));
    try {
        for (const it of project.items) {
            const out = [];
            const t = it.translation;
            if (it.include && t !== null && t !== it.original) {
                if (/⟦\s*\d+\s*⟧/.test(t) && !/⟦\s*\d+\s*⟧/.test(it.original)) out.push({ level: 'error', msg: 'Hidden code markers (⟦n⟧) were left in the text.' });
                {
                    // {{user}} / {{char}} may be reworded on purpose when there are instructions
                    const names = /\{\{\s*(user|char|bot)\s*\}\}/gi;
                    const strip = (x) => project.instructions ? x.replace(names, '') : x;
                    const a = strip(t), o = strip(it.original);
                    if (countOf(a, /\{\{/g) !== countOf(o, /\{\{/g) || countOf(a, /\}\}/g) !== countOf(o, /\}\}/g)) out.push({ level: 'error', msg: 'The number of {{ }} macros changed.' });
                    else if (project.instructions && countOf(t, names) < countOf(it.original, names)) out.push({ level: 'info', msg: '{{user}} / {{char}} was reworded here (following your instructions).' });
                }
                if (it.kind !== 'regex' && !sameCounts(tagNames(it.original), tagNames(t))) out.push({ level: 'warn', msg: 'HTML tags differ from the original.' });
                const dollars = (x) => [...String(x).matchAll(/\$(\d{1,2}|&|<[^>\s]+>)/g)].map(m => m[0]).sort().join(' ');
                if (it.path[1] === 'regex' && dollars(it.original) !== dollars(t)) out.push({ level: 'error', msg: 'Regex references like $1 changed.' });
                if (it.kind === 'regex') {
                    const flags = regexFlags(it, project);
                    let origOk = true;
                    try { new RegExp(it.original, flags); } catch { origOk = false; }
                    try { new RegExp(t, flags); } catch (e) { if (origOk) out.push({ level: 'error', msg: `The pattern no longer works: ${e.message}` }); }
                }
                if (it.kind === 'lua') {
                    if (lua) {
                        const [eo, et] = [await lua.check(it.original), await lua.check(t)];
                        if (et && !eo) out.push({ level: 'error', msg: `Lua syntax error: ${et}` });
                    } else if (T.luaStrings(t).length !== T.luaStrings(it.original).length) {
                        out.push({ level: 'error', msg: 'The number of Lua strings changed (the Lua engine wasn\'t available for a full check).' });
                    }
                    if (project.opts.translateVars && luaBuildsVarNames(it.original)) {
                        out.push({ level: 'warn', msg: 'This script builds variable names in code; translated variable names may not match them.' });
                    }
                }
                if (it.kind === 'vars' || it.kind === 'toggles') {
                    const lines = (x) => String(x).split('\n');
                    const eqs = (x) => lines(x).map(l => countOf(l, /=/g)).join(',');
                    if (lines(t).length !== lines(it.original).length || eqs(t) !== eqs(it.original)) out.push({ level: 'error', msg: 'The line structure (name=value) changed.' });
                }
            }
            if (it.include && t !== null && project.glossaryRan && it.kind === 'prose' && it.status !== 'error') {
                // glossary words used in the original but not in the translation
                const missing = [];
                const shownText = it.units.map(u => u.masked).join('\n'); // what the model translated, code left out
                for (const [k, v] of project.glossary) {
                    if (k === v || k.length < 2 || !shownText.includes(k)) continue;
                    if (!t.toLowerCase().includes(String(v).toLowerCase())) missing.push(`${k} → ${v}`);
                    if (missing.length >= 3) break;
                }
                if (missing.length) out.push({ level: 'warn', msg: `Doesn't use the glossary translation of: ${missing.join(', ')}. Scripts that match these words may not find them.` });
            }
            if (it.status === 'warn' && it.note) out.push({ level: 'warn', msg: it.note });
            if (it.status === 'error' && it.note) out.push({ level: 'error', msg: it.note });
            it.checks = out;
            for (const c of out) counts[c.level]++;
        }
        // two variables translated to the same name
        project.varCollision = '';
        if (translatedVarNames.size) {
            const byFinal = new Map();
            for (const v of project.varNames) {
                const to = translatedVarNames.get(v) ?? v;
                const other = byFinal.get(to);
                if (other !== undefined && other !== v) { project.varCollision = `"${other}" and "${v}" would both become the variable "${to}". Change one of them in the glossary.`; counts.error++; break; }
                byFinal.set(to, v);
            }
        }
    } finally {
        lua?.close();
    }
    return counts;
}

/* ------------------------------------------------------------------ */
/* Proofreading with the model                                          */
/* ------------------------------------------------------------------ */
function proofSystem(target) {
    return `You proofread a translation of a role-play character card into ${target}. Each JSON key maps to {"original", "translation"}. Tokens like ⟦12⟧ are hidden code: keep every token exactly once and unchanged in any fix.
Report only real problems: wrong meaning, missing or added content, grammar or spelling mistakes, clearly unnatural phrasing, names or terms translated inconsistently (see the glossary), lost formatting (markdown, quotes, line breaks). Don't report style preferences.
Reply only for keys that have problems, each in this format:
=====[key]=====
ISSUES: <short description>
FIX:
<the full corrected translation>
Then end with =====[END]=====. If everything is fine, reply with just =====[END]=====.`;
}

function proofSystemPlain() {
    return `You proofread the text of a role-play character card (its description, greetings, lorebook, status panels and other text). Each JSON key maps to {"text"}. Tokens like ⟦12⟧ are hidden code: keep every token exactly once and unchanged in any fix.
Report only real problems: spelling and grammar mistakes, typos, wrong or missing words, broken sentences, names written inconsistently, broken formatting (markdown, quotes, line breaks). Keep the author's language, voice and style; don't rewrite for taste and don't translate.
Reply only for keys that have problems, each in this format:
=====[key]=====
ISSUES: <short description>
FIX:
<the full corrected text>
Then end with =====[END]=====. If everything is fine, reply with just =====[END]=====.`;
}

function parseProof(reply) {
    const out = new Map();
    for (const [n, body] of T.parseMarked(reply).items) {
        const m = /^\s*ISSUES:\s*([\s\S]*?)(?:\r?\nFIX:\r?\n([\s\S]*))?$/i.exec(body);
        if (m) out.set(n, { issues: m[1].trim(), fix: m[2] === undefined ? null : m[2] });
    }
    return out;
}

/** Translated text pieces that can be proofread: [{ it, unit, ui, pi, original, translation }]. */
function proofPieces(project, items) {
    const out = [];
    for (const it of items) {
        if (!it.include || it.edited || it.status === 'error') continue;
        it.units.forEach((u, ui) => {
            if (u.out === null || u.error) return;
            if (!u.parts) { u.parts = [u.masked]; u.partOut = [u.out]; }
            const want = project.mode === 'proofread' ? hasWords : T.hasForeign;
            u.parts.forEach((orig, pi) => { if (want(orig) && u.partOut[pi] !== null) out.push({ it, unit: u, ui, pi, original: orig, translation: u.partOut[pi] }); });
        });
    }
    return out;
}

export async function runProofread(project, signal, items = null) {
    const pieces = proofPieces(project, items ?? project.items);
    for (const it of items ?? project.items) it.reviews = [];
    const max = speed().batch * 2;
    const batches = [];
    let cur = [], size = 0;
    for (const p of pieces) {
        const len = p.original.length + p.translation.length;
        if (cur.length && size + len > max) { batches.push(cur); cur = []; size = 0; }
        cur.push(p); size += len;
    }
    if (cur.length) batches.push(cur);
    let done = 0, found = 0;
    const queue = [...batches];
    const conc = speed().conc;
    const worker = async () => {
        while (queue.length && !signal.aborted) {
            const b = queue.shift();
            const obj = {};
            const plain = project.mode === 'proofread';
            b.forEach((p, i) => { obj[String(i + 1)] = plain ? { text: p.translation } : { original: p.original, translation: p.translation }; });
            try {
                const where = project.instructions ? whereLines(b.map(p => `${p.it.section} · ${p.it.label}`)) + nameLegend(b.map(p => ({ text: p.translation, masks: p.unit.masks }))) : '';
                const reply = await sendRisuRequest(plain
                    ? [{ role: 'system', content: proofSystemPlain() + userInstructions(project, true) }, { role: 'user', content: where + JSON.stringify(obj, null, 1) }]
                    : [{ role: 'system', content: proofSystem(project.target) + userInstructions(project, true) }, { role: 'user', content: where + glossaryLines(project, b.map(p => p.original).join('\n')) + JSON.stringify(obj, null, 1) }], 'translate', requestOpts());
                const res = parseProof(reply);
                b.forEach((p, i) => {
                    const r = res.get(i + 1);
                    if (!r || !r.issues) return;
                    const fixText = r.fix === null ? null : T.keepEdges(p.translation, r.fix);
                    const fix = fixText !== null && T.tokensMatch(p.original, fixText, nameOptional(project, p.unit.masks)) && fixText !== p.translation ? fixText : null;
                    p.it.reviews.push({ ui: p.ui, pi: p.pi, issues: String(r.issues), fix });
                    found++;
                });
            } catch (e) {
                console.warn('[RisuCompat] proofread batch failed', e);
            }
            signal.progress?.(`Proofreading ${++done}/${batches.length}`, true);
        }
    };
    await Promise.all(Array.from({ length: Math.min(conc, batches.length || 1) }, worker));
    // glossary
    if (!items && project.glossary.size && !signal.aborted) {
        project.glossaryReviews = new Map();
        const entries = [...project.glossary].filter(([k, v]) => k !== v);
        for (let i = 0; i < entries.length && !signal.aborted; i += 150) {
            const chunk = Object.fromEntries(entries.slice(i, i + 150));
            try {
                const res = await ask(`You check a glossary of terms translated for a role-play character card into ${project.target}: names, places, labels and options that scripts match exactly. Report wrong translations and inconsistencies (one name spelled two ways, labels in mixed styles). Reply with only a JSON object: for each term with a problem, {"issue": "<short>", "fix": "<better translation>"}; {} if all are fine.`, JSON.stringify(chunk, null, 1));
                for (const [k, r] of Object.entries(res ?? {})) if (chunk[k] !== undefined && r?.issue) { project.glossaryReviews.set(k, { issue: String(r.issue), fix: typeof r.fix === 'string' ? r.fix : null }); found++; }
            } catch (e) { console.warn('[RisuCompat] glossary proofread failed', e); }
        }
    }
    return found;
}

/** Applies a proofreading fix to its item. */
export function applyReview(project, it, review) {
    const u = it.units[review.ui];
    if (!u || review.fix === null) return false;
    u.partOut[review.pi] = review.fix;
    u.out = u.partOut.join('');
    it.reviews = (it.reviews ?? []).filter(r => r !== review);
    buildItem(project, it);
    return true;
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
    if (project.mode !== 'proofread') root.rd.translatedFrom = { avatar: project.avatar, name: project.name, language: project.target, at: Date.now() };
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

function rowHtml(it, pr = false) {
    const [sym, title] = pr ? (it.translation !== it.original ? ['✎', 'Changed'] : ['·', 'Unchanged']) : STATUS[it.status] ?? STATUS.pending;
    const canRedo = !pr && it.units.length > 0;
    return `<div class="risu-tr-row risu-tr-${it.status}" data-id="${it.id}">
<div class="risu-tr-head">
  <label class="checkbox_label"><input type="checkbox" class="risu-tr-inc" ${it.include ? 'checked' : ''}><span class="risu-tr-label">${esc(it.label)}</span></label>
  <span class="risu-tr-status" title="${esc(it.note || title)}">${sym}</span>
  ${it.edited ? '<span class="risu-tr-tag">edited</span>' : ''}
  ${canRedo ? '<div class="menu_button menu_button_icon risu-tr-redo" title="Translate this again"><i class="fa-solid fa-rotate"></i></div>' : ''}
</div>
${it.note && !(it.checks ?? []).some(c => c.msg === it.note) ? `<div class="risu-tr-note">${esc(it.note)}</div>` : ''}
${(it.checks ?? []).map(c => `<div class="risu-tr-check risu-tr-check-${c.level}"><i class="fa-solid ${c.level === 'error' ? 'fa-circle-xmark' : c.level === 'info' ? 'fa-circle-info' : 'fa-triangle-exclamation'}"></i> ${esc(c.msg)}</div>`).join('')}
${(it.reviews ?? []).map((r, k) => `<div class="risu-tr-review" data-k="${k}"><div><i class="fa-solid fa-spell-check"></i> <b>Proofreading:</b> ${esc(r.issues)}</div>${r.fix !== null ? `<textarea class="text_pole risu-tr-fix" readonly rows="3">${esc(r.preview ?? '')}</textarea>` : ''}<div class="flex-container">${r.fix !== null ? '<div class="menu_button menu_button_icon risu-tr-apply"><i class="fa-solid fa-check"></i><span>Apply fix</span></div>' : ''}<div class="menu_button menu_button_icon risu-tr-dismiss"><i class="fa-solid fa-xmark"></i><span>Dismiss</span></div></div></div>`).join('')}
<div class="risu-tr-pair">
  <textarea class="text_pole risu-tr-orig" readonly rows="${Math.min(10, Math.max(2, Math.ceil(it.original.length / 70)))}">${esc(it.original)}</textarea>
  <textarea class="text_pole risu-tr-out" rows="${Math.min(10, Math.max(2, Math.ceil(it.original.length / 70)))}" placeholder="${pr ? '' : 'Not translated yet'}">${esc(it.translation ?? '')}</textarea>
</div></div>`;
}

const hasProblems = (it) => it.status === 'error' || it.status === 'warn' || (it.checks ?? []).some(c => c.level !== 'info') || (it.reviews ?? []).length;

function sectionStats(items) {
    const c = { done: 0, warn: 0, error: 0, pending: 0 };
    for (const it of items) c[it.status] = (c[it.status] ?? 0) + 1;
    return `${items.length} · ${c.done} ✓${c.warn ? ` · ${c.warn} !` : ''}${c.error ? ` · ${c.error} ✗` : ''}${c.pending ? ` · ${c.pending} left` : ''}`;
}

/** Rough size of the job, shown before starting. */
function estimate(project) {
    const max = speed().batch;
    let chars = 0;
    for (const it of project.items) for (const u of it.units) if (project.mode === 'proofread' || T.hasForeign(u.masked)) chars += u.masked.length;
    const termChars = [...project.terms].reduce((a, t) => a + t.length + 4, 0);
    const requests = Math.ceil(chars / max) + Math.ceil(termChars / 3000);
    return `${project.items.length} items · about ${Math.round((chars + termChars) / 1000)}k characters of text · roughly ${requests} request${requests === 1 ? '' : 's'} to the model.`;
}

function buildReview(project, root, onOptionsChange, onProofread = null) {
    const sections = [...new Set(project.items.map(i => i.section))];
    const pr = project.mode === 'proofread';
    root.innerHTML = `
<div class="risu-tr${pr ? ' risu-tr-pr' : ''}">
  <h3>${pr ? 'Proofread' : 'Translate'} "${esc(project.name)}"</h3>
  ${pr ? `<p class="risu-tr-intro">The model reads the bot's text (description, greetings, lorebook, status panels, messages in scripts…) and suggests fixes for typos, grammar and broken formatting. Code, names and patterns are left alone. Apply the fixes you want (or edit the text yourself), then save them <b>to this bot</b> or as a copy. It uses ${esc(modelLabel())}.</p>`
        : `<p class="risu-tr-intro">The translation becomes a <b>new character</b>; the original stays as it is. It uses ${esc(modelLabel())} (set a profile for "Translate" under Auxiliary models to use another model). Variable and asset names are never translated; code stays as it is.${onProofread ? ' Already in your language? <a href="javascript:void(0)" class="risu-tr-toproof">Proofread it instead</a>.' : ''}</p>`}
  <p class="risu-tr-intro risu-tr-intro-est">${estimate(project)}</p>
  <div class="risu-tr-opts"${pr ? ' style="display:none"' : ''}>
    <b>Optional</b> <small>(riskier: only bots that use these names exactly will keep working)</small><br>
    <label class="checkbox_label"><input type="checkbox" class="risu-tr-opt" data-opt="translateVars" ${project.opts.translateVars ? 'checked' : ''}><span>Also translate <b>variable names</b>. Breaks scripts that build names in code; the check warns about those.</span></label>
    <label class="checkbox_label"><input type="checkbox" class="risu-tr-opt" data-opt="translateAssets" ${project.opts.translateAssets ? 'checked' : ''}><span>Also translate <b>asset and emotion names</b>. The prompt, image tags and expressions are renamed with them.</span></label>
  </div>
  <details class="risu-tr-instr"${project.instructions ? ' open' : ''}><summary><b>Your instructions</b> <small>(optional: for ${pr ? 'proofreading' : 'translating and proofreading'})</small></summary>
    <textarea class="text_pole risu-tr-instructions" rows="3" placeholder="${pr ? 'e.g. Refer to {{user}} in the second person (you) everywhere.' : 'e.g. In the first message, refer to {{user}} in the second person (you). Keep honorifics like -senpai.'}">${esc(project.instructions ?? '')}</textarea>
    <small>The model gets these with every request, along with where each text comes from (so "only in the first message" works) and which hidden codes are {{user}} and {{char}} (so they can be reworded). They apply to what's ${pr ? 'proofread' : 'translated or proofread'} from now on: use ${pr ? 'Proofread' : '↻ or Proofread'} again for text that's already done. Kept for this bot.</small>
  </details>
  <details class="risu-tr-speed"><summary><b>Speed</b> <small>(fewer, bigger requests and more at once are faster)</small></summary>
    <div class="flex-container flexGap5 alignItemsCenter">
      <label>Text per request <input type="number" class="text_pole risu-tr-sp" data-sp="translateBatchChars" min="500" max="20000" step="500" value="${speed().batch}"> characters</label>
      <label>Requests at once <input type="number" class="text_pole risu-tr-sp" data-sp="translateConcurrency" min="1" max="8" value="${speed().conc}"></label>
      <label>Max reply tokens <input type="number" class="text_pole risu-tr-sp" data-sp="translateMaxTokens" min="500" max="64000" step="500" value="${speed().maxTokens}"></label>
    </div>
    <small>The model matters most: a fast, non-thinking model in <i>Auxiliary models → Translate</i> is many times quicker than a reasoning model. Some APIs limit requests per minute: lower "Requests at once" if you see errors. Raise "Max reply tokens" together with "Text per request", or replies get cut off and have to be retried.</small>
  </details>
  <div class="flex-container alignItemsCenter risu-tr-bar">
    <label${pr ? ' style="display:none"' : ''}>Into <input class="text_pole risu-tr-target" value="${esc(project.target)}" style="width:10em"></label>
    <div class="menu_button menu_button_icon risu-tr-start"${pr ? ' style="display:none"' : ''}><i class="fa-solid fa-language"></i><span>Translate</span></div>
    <div class="menu_button menu_button_icon risu-tr-stop" style="display:none"><i class="fa-solid fa-stop"></i><span>Stop</span></div>
    <div class="menu_button menu_button_icon risu-tr-retry" title="Translate the items marked ✗ again"${pr ? ' style="display:none"' : ''}><i class="fa-solid fa-rotate"></i><span>Retry failed</span></div>
    <div class="menu_button menu_button_icon risu-tr-check-btn" title="Look for things that would break the bot: regex, Lua syntax, macros, tags, untranslated words. No model needed."><i class="fa-solid fa-bug"></i><span>Check</span></div>
    <div class="menu_button menu_button_icon risu-tr-proof" title="${pr ? 'Ask the model to look for typos, grammar mistakes and broken formatting. Costs requests.' : 'Ask the model to review the translation for mistranslations, grammar and inconsistent names. Costs requests.'}"><i class="fa-solid fa-spell-check"></i><span>Proofread</span></div>
    <label class="checkbox_label"><input type="checkbox" class="risu-tr-only"><span>Only show problems</span></label>
    <span class="risu-tr-progress"></span>
  </div>
  <div class="risu-tr-summary"></div>
  <details class="risu-tr-section" data-section="__glossary"${pr ? ' style="display:none"' : ''}><summary><b>Glossary</b> <small>(${project.terms.size} words used in code; one translation each, applied everywhere)</small></summary><div class="risu-tr-body"></div></details>
  ${sections.map(s => `<details class="risu-tr-section" data-section="${esc(s)}"><summary><b>${esc(s)}</b> <small class="risu-tr-count"></small></summary><div class="risu-tr-body"></div></details>`).join('')}
</div>`;
    const byId = new Map(project.items.map(i => [i.id, i]));
    const summary = root.querySelector('.risu-tr-summary');
    const refreshSummary = () => {
        const errs = project.items.reduce((n, i) => n + (i.checks ?? []).filter(c => c.level === 'error').length, 0);
        const warns = project.items.reduce((n, i) => n + (i.checks ?? []).filter(c => c.level === 'warn').length, 0);
        const reviews = project.items.reduce((n, i) => n + (i.reviews ?? []).length, 0) + project.glossaryReviews.size;
        const parts = [];
        if (project.checked) parts.push(errs || warns ? `Check: <b class="risu-tr-e">${errs} problem${errs === 1 ? '' : 's'}</b> that can break the bot, <b class="risu-tr-w">${warns} warning${warns === 1 ? '' : 's'}</b>` : 'Check: <b class="risu-tr-ok">no problems found</b>');
        if (project.varCollision) parts.push(`<b class="risu-tr-e">${esc(project.varCollision)}</b>`);
        if (project.proofread) parts.push(reviews ? `Proofreading: ${reviews} suggestion${reviews === 1 ? '' : 's'}` : 'Proofreading: no issues reported');
        summary.innerHTML = parts.join('<br>');
    };
    const refreshCounts = () => {
        refreshSummary();
        root.querySelectorAll('.risu-tr-section[data-section]').forEach(d => {
            const s = d.dataset.section;
            if (s === '__glossary') return;
            const its = project.items.filter(i => i.section === s);
            d.querySelector('.risu-tr-count').textContent = pr ? `(${its.length}${its.some(i => i.translation !== i.original) ? ` · ${its.filter(i => i.translation !== i.original).length} changed` : ''}${its.some(i => i.reviews?.length) ? ` · ${its.reduce((n, i) => n + (i.reviews?.length ?? 0), 0)} to look at` : ''})` : `(${sectionStats(its)})`;
        });
    };
    const renderSection = (d) => {
        const s = d.dataset.section;
        const body = d.querySelector('.risu-tr-body');
        if (s === '__glossary') {
            const only = root.querySelector('.risu-tr-only')?.checked;
            const rows = [...project.terms].sort((a, b) => a.localeCompare(b)).filter(t => !only || project.glossaryReviews.has(t) || !project.glossary.has(t)).map(t => {
                const r = project.glossaryReviews.get(t);
                const kind = project.varNames.has(t) ? ' <small title="variable name">var</small>' : project.assetNames.has(t) ? ' <small title="asset name">asset</small>' : '';
                const ctxs = project.termContexts?.get(t);
                const left = project.glossary.get(t) === '';
                return `<tr><td>${esc(t)}${kind}${ctxs ? `<div class="risu-tr-glctx">${ctxs.map(x => esc(x)).join('<br>')}</div>` : ''}</td><td><div class="flex-container flexNoWrap alignItemsCenter"><input class="text_pole risu-tr-gl" data-term="${esc(t)}" value="${esc(project.glossary.get(t) ?? '')}" placeholder="${left ? '(left out of the translation)' : 'not translated'}"><div class="menu_button menu_button_icon risu-tr-gldrop" data-term="${esc(t)}" title="Leave this word out of the translation (for counters and particles)"><i class="fa-solid fa-eraser"></i></div></div>${r ? `<div class="risu-tr-review"><i class="fa-solid fa-spell-check"></i> ${esc(r.issue)}${r.fix ? ` <a href="javascript:void(0)" class="risu-tr-glfix" data-term="${esc(t)}">Use “${esc(r.fix)}”</a>` : ''}</div>` : ''}</td></tr>`;
            }).join('');
            body.innerHTML = `<p><small>Words that appear inside code: patterns, conditions, variable values, keys, Lua strings, HTML attributes. Changing one updates every code place it's used right away. Text that was already translated keeps its wording: use ↻ on it to redo it with the new glossary.</small></p><table class="risu-tr-gltable">${rows}</table>`;
            return;
        }
        const only = root.querySelector('.risu-tr-only')?.checked;
        const list = project.items.filter(i => i.section === s && (!only || hasProblems(i)));
        for (const it of list) for (const r of it.reviews ?? []) if (r.fix !== null && r.preview === undefined) {
            const u = it.units[r.ui];
            r.preview = T.unmask(r.fix, u.masks, glossaryFix(project));
        }
        body.innerHTML = list.length ? list.map(it => rowHtml(it, pr)).join('') : '<p><small>Nothing to show here.</small></p>';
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
            t.placeholder = 'not translated';
            project.glossaryEdited.add(term);
            clearTimeout(t._timer);
            t._timer = setTimeout(() => { buildAll(project); refreshCounts(); }, 300);
        } else if (t.matches('.risu-tr-sp')) {
            const v = Number(t.value);
            if (Number.isFinite(v) && v > 0) { getSettings()[t.dataset.sp] = v; saveSettings(); root.querySelector('.risu-tr-intro-est').textContent = estimate(project); }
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
            if (!signal.aborted) { await checkProject(project); project.checked = true; }
            progress.textContent = signal.aborted ? 'Stopped. Press Translate to continue.' : bad ? `Done, ${bad} item(s) failed (✗).` : left ? `${left} item(s) left.` : 'Done, and checked. Review it, then save.';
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
    const runCheck = async () => {
        progress.textContent = 'Checking…';
        await checkProject(project);
        project.checked = true;
        progress.textContent = 'Check done.';
        rerenderOpen();
    };
    bar.querySelector('.risu-tr-check-btn').addEventListener('click', () => { if (!signal) runCheck(); });
    bar.querySelector('.risu-tr-proof').addEventListener('click', async () => {
        if (signal) return;
        if (!pr && !project.items.some(i => i.units.some(u => u.out !== null))) { progress.textContent = 'Translate first, then proofread.'; return; }
        signal = { aborted: false, progress: (text, partial) => { progress.textContent = text; if (partial) rerenderOpen(); } };
        bar.querySelector('.risu-tr-stop').style.display = '';
        const end = busyStart('RisuAI: proofreading…');
        try {
            const n = await runProofread(project, signal);
            project.proofread = true;
            progress.textContent = signal.aborted ? 'Proofreading stopped.' : n ? `Proofreading found ${n} thing${n === 1 ? '' : 's'} to look at${pr ? '' : '. Tick "Only show problems" to see them'}.` : 'Proofreading found nothing to fix.';
            if (pr && n) { const only = root.querySelector('.risu-tr-only'); only.checked = true; root.querySelectorAll('.risu-tr-section:not([data-section="__glossary"])').forEach(d => { if (project.items.some(i => i.section === d.dataset.section && i.reviews?.length)) d.open = true; }); }
        } catch (e) {
            progress.textContent = 'Error: ' + e.message;
        } finally {
            end(); signal = null;
            bar.querySelector('.risu-tr-stop').style.display = 'none';
            rerenderOpen();
            const gl = root.querySelector('.risu-tr-section[data-section="__glossary"]');
            if (gl.open) renderSection(gl);
        }
    });
    root.querySelector('.risu-tr-toproof')?.addEventListener('click', () => onProofread?.());
    root.querySelector('.risu-tr-instructions').addEventListener('input', (e) => {
        project.instructions = e.target.value;
        const st = getSettings();
        st.translateInstructions = { ...(st.translateInstructions ?? {}) };
        if (e.target.value.trim()) st.translateInstructions[project.avatar] = e.target.value; else delete st.translateInstructions[project.avatar];
        saveSettings();
    });
    root.querySelector('.risu-tr-only').addEventListener('change', () => {
        root.querySelectorAll('.risu-tr-section[open]').forEach(renderSection);
    });
    root.querySelectorAll('.risu-tr-opt').forEach(cb => cb.addEventListener('change', () => {
        if (signal) { cb.checked = !cb.checked; return; }
        onOptionsChange?.({ ...project.opts, [cb.dataset.opt]: cb.checked });
    }));
    bar.querySelector('.risu-tr-start').addEventListener('click', () => run());
    bar.querySelector('.risu-tr-stop').addEventListener('click', () => { if (signal) { signal.aborted = true; progress.textContent = 'Stopping after the current request…'; } });
    bar.querySelector('.risu-tr-retry').addEventListener('click', () => {
        const failed = project.items.filter(i => i.status === 'error');
        if (!failed.length) { progress.textContent = 'Nothing failed.'; return; }
        resetItems(project, failed);
        run(failed);
    });
    root.addEventListener('click', (e) => {
        const gldrop = e.target.closest('.risu-tr-gldrop');
        if (gldrop) {
            const term = gldrop.dataset.term;
            project.glossary.set(term, ''); project.glossaryEdited.add(term);
            const input = gldrop.parentElement.querySelector('.risu-tr-gl');
            input.value = ''; input.placeholder = '(left out of the translation)';
            buildAll(project); refreshCounts();
            return;
        }
        const glfix = e.target.closest('.risu-tr-glfix');
        if (glfix) {
            const term = glfix.dataset.term;
            const r = project.glossaryReviews.get(term);
            if (r?.fix) { project.glossary.set(term, r.fix); project.glossaryEdited.add(term); project.glossaryReviews.delete(term); buildAll(project); renderSection(glfix.closest('.risu-tr-section')); refreshCounts(); }
            return;
        }
        const apply = e.target.closest('.risu-tr-apply, .risu-tr-dismiss');
        if (apply) {
            const row = apply.closest('.risu-tr-row');
            const it = byId.get(Number(row.dataset.id));
            const review = it.reviews?.[Number(apply.closest('.risu-tr-review').dataset.k)];
            if (review) {
                if (apply.matches('.risu-tr-apply')) applyReview(project, it, review);
                else it.reviews = it.reviews.filter(r => r !== review);
            }
            renderSection(row.closest('.risu-tr-section'));
            refreshCounts();
            return;
        }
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
    if (!isRisuBot(char)) { globalThis.toastr?.info('This character wasn\'t imported from RisuAI.'); return; }
    let project = projects.get(char.avatar);
    if (!project || project.saved) {
        project = collectProject(char);
        buildAll(project);
        projects.set(char.avatar, project);
    }
    if (!project.items.length) {
        const go = await c.callGenericPopup('<h3>Nothing to translate</h3><p>No text in another script (Korean, Japanese, Chinese, Cyrillic…) was found in this bot. Proofread it instead? The model looks for typos, grammar mistakes and broken formatting.</p>', c.POPUP_TYPE.CONFIRM, '', { okButton: 'Proofread', cancelButton: 'Close' });
        if (go === c.POPUP_RESULT.AFFIRMATIVE) await openProofreader();
        return;
    }
    const root = document.createElement('div');
    let switchToProof = false;
    let popup = null;
    const mount = () => {
        const inner = document.createElement('div');
        root.replaceChildren(inner);
        buildReview(project, inner, (opts) => {
            project = rebuildProject(project, char, opts);
            projects.set(char.avatar, project);
            mount();
        }, () => { switchToProof = true; if (typeof popup?.completeCancelled === 'function') popup.completeCancelled(); else popup?.complete?.(c.POPUP_RESULT.CANCELLED); });
    };
    mount();
    popup = new c.Popup(root, c.POPUP_TYPE.TEXT, '', {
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
    if (switchToProof) { await openProofreader(); return; }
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

/* ------------------------------------------------------------------ */
/* Proofreading a bot that doesn't need translating                     */
/* ------------------------------------------------------------------ */
const proofProjects = new Map(); // avatar → proofreading project (kept until the page reloads)

const changedItems = (project) => project.items.filter(it => it.include && it.translation !== null && it.translation !== it.original);

function getPath(root, path) {
    let o = root;
    for (const k of path) { if (o === undefined || o === null) return undefined; o = o[k]; }
    return o;
}

/**
 * Writes the fixes into the bot itself. Only texts that are still what the
 * proofreader started from are changed, so later edits elsewhere are kept.
 */
export async function saveProofreadInPlace(project) {
    const c = ctx();
    const id = c.characters.findIndex(ch => ch?.avatar === project.avatar);
    if (id < 0) throw new Error('The bot isn\'t there any more.');
    const char = c.characters[id];
    const { readCardFields, saveCardFields } = await import('./editor.js');
    const card = readCardFields(char);
    card.group_only_greetings = [...(char.data?.group_only_greetings ?? [])];
    const rd = structuredClone(getRisuData(char) ?? {});
    const root = { card, rd };
    let changed = 0, skipped = 0, cardChanged = false, rdChanged = false;
    for (const it of changedItems(project)) {
        if (getPath(root, it.path) !== it.original) { skipped++; continue; }
        setPath(root, it.path, it.translation);
        changed++;
        if (it.path[0] === 'card') cardChanged = true; else rdChanged = true;
    }
    if (cardChanged) {
        const { group_only_greetings: groups, ...fields } = card;
        await saveCardFields(id, fields);
        if (JSON.stringify(groups) !== JSON.stringify(char.data?.group_only_greetings ?? [])) {
            const { mergeAttributes } = await import('./bridge.js');
            char.data.group_only_greetings = groups;
            await mergeAttributes(char.avatar, { data: { group_only_greetings: groups } });
        }
    }
    if (rdChanged) await saveRisuData(rd, id);
    return { changed, skipped };
}

/** Opens the proofreader for the current character (any language). */
export async function openProofreader() {
    const c = ctx();
    let char = getCurrentSTCharacter();
    if (!char) { globalThis.toastr?.info('Open a chat with the bot first.'); return; }
    if (char.shallow && c.unshallowCharacter) { await c.unshallowCharacter(c.characterId); char = getCurrentSTCharacter(); }
    if (!isRisuBot(char)) { globalThis.toastr?.info('This character wasn\'t imported from RisuAI.'); return; }
    let project = proofProjects.get(char.avatar);
    if (!project || project.saved) {
        project = collectProject(char, { proofread: true });
        buildAll(project);
        proofProjects.set(char.avatar, project);
    }
    if (!project.items.length) { globalThis.toastr?.info('This bot has no text to proofread.', 'RisuAI proofread'); return; }
    const root = document.createElement('div');
    const inner = document.createElement('div');
    root.append(inner);
    buildReview(project, inner, null);
    const COPY = 2;
    const popup = new c.Popup(root, c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, okButton: 'Save to this bot', cancelButton: 'Close', allowEscapeClose: false,
        customButtons: [{ text: 'Save as a copy', result: COPY, classes: ['risu-tr-savecopy'] }],
        onClosing: async (p) => {
            const n = changedItems(project).length;
            if (p.result === c.POPUP_RESULT.AFFIRMATIVE || p.result === COPY) {
                if (!n) { globalThis.toastr?.info('Nothing changed yet: apply a fix or edit a text first.', 'RisuAI proofread'); return false; }
                return true;
            }
            if (!n) return true;
            const leave = await c.callGenericPopup(`You have ${n} unsaved change${n === 1 ? '' : 's'}. Leave without saving? (They're kept until you reload the page.)`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Leave without saving', cancelButton: 'Go back' });
            return !!leave;
        },
    });
    const result = await popup.show();
    if (result !== c.POPUP_RESULT.AFFIRMATIVE && result !== COPY) return;
    const end = busyStart('RisuAI: saving…');
    try {
        if (result === COPY) {
            const r = await saveCopy(project, () => { });
            project.saved = r;
            globalThis.toastr?.success(`${c.characters[r.index]?.name ?? 'The proofread bot'} was saved as a new character.`, 'RisuAI proofread');
        } else {
            const r = await saveProofreadInPlace(project);
            project.saved = true;
            globalThis.toastr?.success(`Saved ${r.changed} fix${r.changed === 1 ? '' : 'es'} to ${char.name}.${r.skipped ? ` ${r.skipped} text${r.skipped === 1 ? ' was' : 's were'} changed elsewhere meanwhile and left as they are.` : ''}`, 'RisuAI proofread');
        }
    } catch (e) {
        globalThis.toastr?.error(e.message ?? String(e), 'RisuAI proofread');
    } finally {
        end();
    }
}

export const _test = { projects, proofProjects };
