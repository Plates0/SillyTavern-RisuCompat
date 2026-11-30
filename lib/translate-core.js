// Pure helpers for translating RisuAI bots: hiding code from the model,
// keeping names consistent through a glossary, and editing Lua string
// literals without touching the code around them.

/** Scripts treated as "foreign" (the text to translate) inside code. */
const F = '\\p{Script=Hangul}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Cyrillic}\\p{Script=Thai}\\p{Script=Arabic}\\p{Script=Hebrew}\\p{Script=Greek}\\p{Script=Devanagari}\\p{Script=Bengali}\\p{Script=Tamil}\\p{Script=Georgian}\\p{Script=Armenian}';
const FOREIGN_RE = new RegExp(`[${F}]`, 'u');
const RUN_RE = new RegExp(`[${F}](?:[${F}\\d \\u00B7\\u30FB\\u30FC~\\-_'\\u2019]*[${F}])?`, 'gu');

export function hasForeign(s) { return FOREIGN_RE.test(String(s ?? '')); }

/** Count of foreign-script characters. */
export function foreignCount(s) { return (String(s ?? '').match(new RegExp(`[${F}]`, 'gu')) ?? []).length; }

/** Runs of foreign text (words or short phrases) with their positions. */
export function foreignRuns(s) {
    const out = [];
    for (const m of String(s ?? '').matchAll(RUN_RE)) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
    return out;
}

/* ------------------------------------------------------------------ */
/* Masking: code is replaced by ⟦n⟧ tokens before text goes to the model */
/* ------------------------------------------------------------------ */
export const TOKEN_RE = /⟦\s*(\d+)\s*⟧/g;
const BLOCK_RE = /<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/iy;
const TAG_RE = /<\/?[a-zA-Z][^<>]*>|<[a-zA-Z]+=("[^"]*"|'[^']*'|[^\s>]+)[^<>]*>/y;
const DOLLAR_RE = /\$(\d{1,2}|&|<[^>\s]+>|\$)/y;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/y;

function matchAt(re, text, i) {
    re.lastIndex = i;
    const m = re.exec(text);
    return m && m.index === i ? m[0] : null;
}

/** End index (exclusive) of a balanced {{...}} starting at i, or -1. */
function cbsEnd(text, i) {
    let depth = 0;
    for (let j = i; j < text.length - 1; j++) {
        if (text[j] === '{' && text[j + 1] === '{') { depth++; j++; continue; }
        if (text[j] === '}' && text[j + 1] === '}') { depth--; j++; if (depth === 0) return j + 1; }
    }
    return -1;
}

/**
 * Replaces code (CBS macros, HTML tags, <style>/<script>, @@decorator lines,
 * regex $1 references, URLs) with ⟦n⟧ tokens.
 * @returns {{ masked: string, masks: string[] }}
 */
export function mask(text) {
    text = String(text ?? '');
    const masks = [];
    let out = '';
    let i = 0;
    const push = (raw) => { out += `⟦${masks.length}⟧`; masks.push(raw); };
    while (i < text.length) {
        const ch = text[i];
        if (ch === '{' && text[i + 1] === '{') {
            const end = cbsEnd(text, i);
            if (end > 0) { push(text.slice(i, end)); i = end; continue; }
        } else if (ch === '<') {
            const m = matchAt(BLOCK_RE, text, i) ?? matchAt(TAG_RE, text, i);
            if (m) { push(m); i += m.length; continue; }
        } else if (ch === '@' && text[i + 1] === '@' && (i === 0 || text[i - 1] === '\n')) {
            let end = text.indexOf('\n', i);
            if (end < 0) end = text.length;
            push(text.slice(i, end)); i = end; continue;
        } else if (ch === '$') {
            const m = matchAt(DOLLAR_RE, text, i);
            if (m) { push(m); i += m.length; continue; }
        } else if (ch === 'h' && (text.startsWith('http://', i) || text.startsWith('https://', i))) {
            const m = matchAt(URL_RE, text, i);
            if (m) { push(m); i += m.length; continue; }
        } else if (ch === '⟦') {
            push('⟦'); i++; continue; // a literal ⟦ must not look like a token
        }
        out += ch;
        i++;
    }
    return { masked: out, masks };
}

/** Token numbers in a text, with counts. */
export function tokenCounts(s) {
    const m = new Map();
    for (const x of String(s ?? '').matchAll(TOKEN_RE)) m.set(x[1], (m.get(x[1]) ?? 0) + 1);
    return m;
}

/** Do the tokens of `translated` match those of `masked` exactly? */
export function tokensMatch(masked, translated, optional = null) {
    const a = tokenCounts(masked), b = tokenCounts(translated);
    // tokens in `optional` may be dropped (e.g. {{user}} rewritten as "you"), never added
    if (optional?.size) {
        for (const k of b.keys()) if (!a.has(k)) return false;
        for (const [k, v] of a) {
            const got = b.get(k) ?? 0;
            if (optional.has(k) ? got > v : got !== v) return false;
        }
        return true;
    }
    if (a.size !== b.size) return false;
    for (const [k, v] of a) if (b.get(k) !== v) return false;
    return true;
}

/** Tokens that stand for a name macro ({{user}}, {{char}}), by token number. */
export function nameTokens(masks) {
    const out = new Set();
    (masks ?? []).forEach((raw, i) => { if (/^\{\{\s*(user|char|bot)\s*\}\}$/i.test(String(raw))) out.add(String(i)); });
    return out;
}

/** Puts the hidden code back; `fix` may adjust each piece (glossary). */
export function unmask(translated, masks, fix = (x) => x) {
    return String(translated ?? '').replace(TOKEN_RE, (_, n) => {
        const raw = masks[Number(n)];
        return raw === undefined ? '' : fix(raw);
    });
}

/* ------------------------------------------------------------------ */
/* Glossary                                                             */
/* ------------------------------------------------------------------ */
/**
 * Replaces foreign words/phrases that the glossary knows. Protected names
 * (variables, assets) stay as they are. Unknown runs are tried word by word.
 */
export function applyGlossary(text, glossary, protectedNames = new Set()) {
    const s = String(text ?? '');
    if (!glossary?.size || !hasForeign(s)) return s;
    let out = '', last = 0;
    for (const r of foreignRuns(s)) {
        out += s.slice(last, r.start);
        last = r.end;
        if (protectedNames.has(r.text)) { out += r.text; continue; }
        const t = glossary.get(r.text);
        if (t !== undefined && t !== null) { out += t; continue; }
        out += r.text.split(/(\s+)/).map(w => (protectedNames.has(w) ? w : glossary.get(w) ?? w)).join('');
    }
    return out + s.slice(last);
}

/** Splits a regex source into [text, isCharClass] pieces ([...] classes kept apart). */
function regexPieces(src) {
    const out = [];
    let cur = '', i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === '\\') { cur += src.slice(i, i + 2); i += 2; continue; }
        if (ch === '[') {
            let j = i + 1;
            if (src[j] === '^') j++;
            if (src[j] === ']') j++;
            while (j < src.length && src[j] !== ']') j += src[j] === '\\' ? 2 : 1;
            if (cur) out.push([cur, false]);
            out.push([src.slice(i, j + 1), true]);
            cur = ''; i = j + 1; continue;
        }
        cur += ch; i++;
    }
    if (cur) out.push([cur, false]);
    return out;
}
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Glossary for a regex pattern: character classes untouched, replacements escaped. */
export function applyGlossaryRegex(src, glossary, protectedNames = new Set()) {
    if (!glossary?.size || !hasForeign(src)) return String(src ?? '');
    const esc = new Map([...glossary].map(([k, v]) => [k, escapeRegex(v)]));
    return regexPieces(String(src)).map(([t, cls]) => (cls ? t : applyGlossary(t, esc, protectedNames))).join('');
}

export function collectRegexTerms(src, protectedNames, into = new Set()) {
    for (const [t, cls] of regexPieces(String(src ?? ''))) if (!cls) collectTerms(t, protectedNames, into);
    return into;
}

const VAR_ARG_RE = /(\{\{\s*(?:getvar|setvar|addvar|setdefaultvar|getglobalvar|settempvar|tempvar|gettempvar|getchatvar|setchatvar|var)\s*::\s*)([^:{}]+?)(\s*(?:::|\}\}))/gi;

/**
 * Glossary for code pieces (CBS macros, tags) that keeps variable names where
 * they are used as names ({{getvar::name}}, $name in {{? }}) while the same
 * word is still translated where it is shown or matched.
 */
export function applyGlossaryKeepingVarRefs(raw, glossary, protectedNames = new Set()) {
    const kept = [];
    const hold = (x) => { kept.push(x); return `\u0000${kept.length - 1}\u0000`; };
    let s = String(raw ?? '').replace(VAR_ARG_RE, (_, a, name, b) => a + hold(name) + b);
    s = s.replace(/(\{\{\s*\?[^{}]*)/g, (m) => m.replace(/\$([^\s+\-*/%()=<>!&|,{}:]+)/g, (_, n) => '$' + hold(n)));
    s = applyGlossary(s, glossary, protectedNames);
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

/** Start offsets of Lua string literals passed as a variable name (getChatVar(id, "name")…). */
export function luaVarArgStarts(code) {
    const starts = new Set();
    const re = /\b(?:getChatVar|setChatVar|getGlobalVar|setGlobalVar|getState|setState|getTempVar|setTempVar)\s*\(\s*[^,()]+,\s*(?=["'])/g;
    for (const m of String(code ?? '').matchAll(re)) starts.add(m.index + m[0].length);
    return starts;
}

/** Foreign words/phrases in code-like text (to put in the glossary). */
export function collectTerms(text, protectedNames, into = new Set()) {
    for (const r of foreignRuns(text)) {
        if (protectedNames.has(r.text)) continue;
        into.add(r.text);
    }
    return into;
}

/* ------------------------------------------------------------------ */
/* Lua string literals                                                  */
/* ------------------------------------------------------------------ */
function longBracketLevel(code, i) {
    // at '[': returns level for [==[ or -1
    let j = i + 1, level = 0;
    while (code[j] === '=') { level++; j++; }
    return code[j] === '[' ? level : -1;
}

function decodeLuaString(body) {
    return body.replace(/\\(u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|\d{1,3}|z\s*|[\s\S])/g, (_, e) => {
        if (e[0] === 'u') return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
        if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
        if (/^\d/.test(e)) return String.fromCharCode(Number(e));
        if (e[0] === 'z') return '';
        return { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', '"': '"', "'": "'", '\n': '\n' }[e] ?? e;
    });
}

/**
 * String literals of a Lua program (comments skipped).
 * @returns {{ start: number, end: number, kind: 'quote'|'long', quote?: string, level?: number, value: string }[]}
 */
export function luaStrings(code) {
    code = String(code ?? '');
    const out = [];
    let i = 0;
    while (i < code.length) {
        const ch = code[i];
        if (ch === '-' && code[i + 1] === '-') {
            if (code[i + 2] === '[') {
                const level = longBracketLevel(code, i + 2);
                if (level >= 0) {
                    const close = ']' + '='.repeat(level) + ']';
                    const end = code.indexOf(close, i + 4 + level);
                    i = end < 0 ? code.length : end + close.length;
                    continue;
                }
            }
            const nl = code.indexOf('\n', i);
            i = nl < 0 ? code.length : nl + 1;
            continue;
        }
        if (ch === '"' || ch === "'") {
            let j = i + 1;
            while (j < code.length && code[j] !== ch && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1;
            out.push({ start: i, end: j + 1, kind: 'quote', quote: ch, value: decodeLuaString(code.slice(i + 1, j)) });
            i = j + 1;
            continue;
        }
        if (ch === '[') {
            const level = longBracketLevel(code, i);
            if (level >= 0) {
                const open = 2 + level;
                const close = ']' + '='.repeat(level) + ']';
                const end = code.indexOf(close, i + open);
                const stop = end < 0 ? code.length : end;
                let value = code.slice(i + open, stop);
                if (value.startsWith('\r\n')) value = value.slice(2); else if (value.startsWith('\n')) value = value.slice(1);
                out.push({ start: i, end: end < 0 ? code.length : end + close.length, kind: 'long', level, value });
                i = end < 0 ? code.length : end + close.length;
                continue;
            }
        }
        i++;
    }
    return out;
}

/** Source text of a Lua literal with `value`, in the same style as `lit`. */
export function encodeLuaString(lit, value) {
    if (lit.kind === 'long') {
        let level = lit.level ?? 0;
        while (value.includes(']' + '='.repeat(level) + ']')) level++;
        const eq = '='.repeat(level);
        return `[${eq}[${value.startsWith('\n') ? '\n' : ''}${value}]${eq}]`;
    }
    const q = lit.quote;
    return q + value.replace(/\\/g, '\\\\').replace(new RegExp(q, 'g'), '\\' + q).replace(/\n/g, '\\n').replace(/\r/g, '\\r') + q;
}

/** Rewrites some literals: `replace(lit) → new value or null to keep`. */
export function rewriteLuaStrings(code, replace) {
    code = String(code ?? '');
    let out = '', last = 0;
    for (const lit of luaStrings(code)) {
        const v = replace(lit);
        if (v === null || v === undefined || v === lit.value) continue;
        out += code.slice(last, lit.start) + encodeLuaString(lit, v);
        last = lit.end;
    }
    return out + code.slice(last);
}

/** Variable names a Lua script reads or writes through RisuAI's API. */
export function luaVarNames(code) {
    const names = new Set();
    const re = /\b(?:getChatVar|setChatVar|getGlobalVar|setGlobalVar|getState|setState|getTempVar|setTempVar)\s*\(\s*[^,()]+,\s*(["'])((?:\\.|(?!\1).)*)\1/g;
    for (const m of String(code ?? '').matchAll(re)) names.add(decodeLuaString(m[2]));
    return names;
}

/** Variable names used through CBS macros ({{getvar::name}} and friends). */
export function cbsVarNames(text) {
    const names = new Set();
    const re = /\{\{\s*(?:getvar|setvar|addvar|setdefaultvar|getglobalvar|settempvar|tempvar|gettempvar|getchatvar|setchatvar|var)\s*::\s*([^:{}]+?)\s*(?:::|\}\})/gi;
    for (const m of String(text ?? '').matchAll(re)) names.add(m[1]);
    return names;
}

/* ------------------------------------------------------------------ */
/* Splitting long text and parsing model replies                       */
/* ------------------------------------------------------------------ */
/** Splits text into pieces of at most ~max chars at paragraph/line breaks (tokens stay whole). */
export function splitText(text, max = 2500) {
    if (text.length <= max) return [text];
    const parts = [];
    const paras = text.split(/(\n\s*\n)/);
    let cur = '';
    const flush = () => { if (cur) { parts.push(cur); cur = ''; } };
    for (const p of paras) {
        if ((cur + p).length > max && cur) flush();
        if (p.length > max) {
            for (const line of p.split(/(?<=\n)/)) {
                if ((cur + line).length > max && cur) flush();
                if (line.length > max) {
                    // last resort: sentence-ish breaks, never inside a token
                    const bits = line.split(/(?<=[.!?。！？]\s)|(?<=⟧)/);
                    for (const b of bits) { if ((cur + b).length > max && cur) flush(); cur += b; }
                } else cur += line;
            }
        } else cur += p;
    }
    flush();
    return parts;
}

/** Extracts the JSON object from a model reply (code fences, chatter around it). */
export function parseJsonReply(reply) {
    let s = String(reply ?? '').replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '').trim();
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b <= a) throw new Error('no JSON object in the reply');
    const body = s.slice(a, b + 1);
    try { return JSON.parse(body); } catch { }
    // common slips: trailing commas, smart quotes around keys
    const fixed = body.replace(/,\s*([}\]])/g, '$1').replace(/[“”]/g, '"');
    return JSON.parse(fixed);
}

/* ------------------------------------------------------------------ */
/* Marker format for long text (no JSON escaping for the model to get wrong) */
/* ------------------------------------------------------------------ */
const MARK = (id) => `=====[${id}]=====`;
const MARK_RE = /^=====\[(\w+)\]=====[ \t]*$/gm;

/** Texts as =====[1]===== blocks, ended by =====[END]=====. */
export function formatMarked(texts) {
    return texts.map((t, i) => `${MARK(i + 1)}\n${t}`).join('\n') + `\n${MARK('END')}`;
}

/**
 * Reads a marker-format reply.
 * @returns {{ items: Map<number, string>, ended: boolean, found: number }}
 *   Only blocks closed by a following marker count (a cut-off last block doesn't).
 */
export function parseMarked(reply) {
    const s = String(reply ?? '').replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '');
    const marks = [...s.matchAll(MARK_RE)].map(m => ({ id: m[1], start: m.index, end: m.index + m[0].length }));
    const items = new Map();
    let ended = false;
    for (let i = 0; i < marks.length; i++) {
        const m = marks[i];
        if (m.id.toUpperCase() === 'END') { ended = true; break; }
        const next = marks[i + 1];
        if (!next) break; // cut off
        let body = s.slice(m.end, next.start);
        body = body.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
        const n = Number(m.id);
        if (Number.isInteger(n) && !items.has(n)) items.set(n, body);
    }
    return { items, ended, found: marks.length };
}

/** Keeps the original's leading/trailing whitespace (paragraph breaks between pieces). */
export function keepEdges(original, translated) {
    const lead = String(original).match(/^\s*/)[0], trail = String(original).match(/\s*$/)[0];
    return lead + String(translated).trim() + trail;
}

/** Splits text in two near the middle at a paragraph, line, sentence or space break (never inside a token). */
export function splitHalf(text) {
    const mid = text.length / 2;
    for (const re of [/\n\s*\n/g, /\n/g, /[.!?。！？…]["'”’)\]]?\s/g, /\s/g]) {
        let best = -1;
        for (const m of text.matchAll(re)) {
            const j = m.index + m[0].length;
            if (j <= 0 || j >= text.length || insideToken(text, j - 1)) continue;
            if (best < 0 || Math.abs(j - mid) < Math.abs(best - mid)) best = j;
        }
        // paragraph breaks are always fine; other breaks only if both halves are a reasonable size
        if (best > 0 && (re.source.startsWith('\\n\\s') || (best > text.length * 0.2 && best < text.length * 0.8))) return [text.slice(0, best), text.slice(best)];
    }
    return [text];
}
function insideToken(text, j) {
    const open = text.lastIndexOf('⟦', j), close = text.lastIndexOf('⟧', j);
    return open > close;
}
