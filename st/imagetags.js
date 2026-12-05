// Image tags for SillyTavern bots (not RisuAI ones).
//
// Some bots list their pictures in lorebook entries as "Tags: …" lines each
// followed by a link, thousands of tokens per character. The converter turns
// each list into a short one (the character, the available tag sets, an
// example <img src="kita.excited.happy">), keeps the pictures in an image
// list on the card (optionally downloaded to the SillyTavern server), and
// shows <img src="name"> tags in messages as those pictures. Nothing else
// about the bot changes: SillyTavern still formats its messages and runs
// its macros. The originals are kept as a backup lorebook.

import { getCurrentSTCharacter, getRisuData, isRisuBot } from './bridge.js';
import { uploadAsset, hashBytes } from './assets.js';
import { zipStore, unzip, isZip } from '../lib/zip.js';
import { sendRisuRequest } from './auxmodels.js';
import { getSettings } from './settings.js';
import { progressPill } from './requestpill.js';

const ctx = () => SillyTavern.getContext();
const toast = () => globalThis.toastr;
export const IMAGE_KEY = 'risu_images';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const estTok = (s) => Math.ceil(String(s ?? '').length / 3.5);

/* ------------------------------------------------------------------ */
/* Finding "Tags: … / link" lists                                      */
/* ------------------------------------------------------------------ */
const TAG_LINE = /^[ \t]*(?:[-*•>][ \t]*)?tags?[ \t]*[:：][ \t]*(.*?)[ \t,]*$/i;
const ANY_LINK = /https?:\/\/[^\s<>"'`)\]]+/g;
/** Picture links: a known picture ending, a known picture host, or a link inside an img tag. */
const IMG_EXT = /\.(?:png|jpe?g|webp|gif|avif|bmp|jfif)(?:[?#]|$)/i;
const IMG_HOST = /^https?:\/\/(?:[^/]*\.)?(?:imgchest\.com|imgur\.com|catbox\.moe|postimg\.cc|ibb\.co|imgbb\.com|discordapp\.(?:com|net)|pximg\.net|gyazo\.com|imagebam\.com|redd\.it)\//i;
/** Videos (and video players) are never pictures: they're left exactly as they are. */
const VIDEO_EXT = /\.(?:mp4|webm|mov|m4v|mkv|ogv|avi|gifv|m3u8)(?:[?#]|$)/i;
const VIDEO_HOST = /^https?:\/\/(?:[^/]*\.)?(?:youtube\.com|youtu\.be|vimeo\.com|streamable\.com|twitch\.tv|tiktok\.com|bilibili\.com|nicovideo\.jp|dailymotion\.com)\//i;
export const isVideo = (url, line = '') => VIDEO_EXT.test(url) || VIDEO_HOST.test(url) || /<\s*(?:video|source|iframe|audio|embed)\b/i.test(line);
/** A link that points to a picture by itself (its ending or its host), video or not. */
export const isPictureLink = (url) => !isVideo(url) && (IMG_EXT.test(url) || IMG_HOST.test(url));
const MACRO = /\{\{[\s\S]*?\}\}/g;
/** The parts of a macro: "{{random::a::b}}" → ["{{random", "a", "b}}"] (also the old "a, b" form). */
const macroParts = (seg) => seg.split(/::|,(?=\s*https?:\/\/)|\|(?=\s*https?:\/\/)/);
const PART_LINK = /https?:\/\/[^\s<>"'`(){}[\]|]+/;
/** The picture links inside a line's macros. */
export function macroLinks(line) {
    const out = [];
    for (const seg of String(line ?? '').match(MACRO) ?? []) for (const part of macroParts(seg)) { const u = PART_LINK.exec(part)?.[0]; if (u && isPictureLink(u) && !out.includes(u)) out.push(u); }
    return out;
}
/** Swaps links for names inside a line's macros, and nothing else of the line. */
export function swapInMacros(line, names) {
    return String(line).replace(MACRO, (seg) => {
        const parts = seg.split(/(::|,(?=\s*https?:\/\/)|\|(?=\s*https?:\/\/))/);
        return parts.map(part => part.replace(PART_LINK, (u) => names.get(u) ?? u)).join('');
    });
}

/** A line with a {{macro}} in it is never changed (except picture links inside its macros, which become names). */
export const hasMacro = (line) => /\{\{|\}\}/.test(String(line ?? ''));
export const looksLikePicture = (url, line = '') => !isVideo(url, line) && !hasMacro(line) && (IMG_EXT.test(url) || IMG_HOST.test(url) || /<?\s*i?m?g\b[^>]*s?r?c\s*=/i.test(line));

/**
 * The link of a line that is only a link, in whatever wrapper: a bare link,
 * <link>, ![](link), [img]link[/img], <img src="link">, and broken versions
 * of those (a missing < or >, "im" or "scr" typos, alt/width attributes).
 */
export function linkOnly(line) {
    if (hasMacro(line)) return null;
    const urls = String(line ?? '').match(ANY_LINK);
    if (!urls || urls.length !== 1 || isVideo(urls[0], line)) return null;
    let rest = String(line).replace(urls[0], ' ');
    rest = rest.replace(/\b(?:alt|title|width|height|style|class|loading|referrerpolicy|decoding)\s*=\s*(["'“”])[^"'“”]*\1/gi, ' ').replace(/\b(?:width|height)\s*=\s*\d+(?:px|%)?/gi, ' ');
    return rest.replace(/[^\p{L}]/gu, '').length <= 10 ? urls[0] : null;
}
const URL_LINE = { exec: (l) => { const u = linkOnly(l); return u ? [l, u] : null; }, test: (l) => !!linkOnly(l) };

/** One word of a tag set as it goes in a name: lower case, spaces as _. */
export function slugTag(t) {
    return String(t ?? '').toLowerCase().trim().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]+/gu, '').replace(/_+/g, '_').replace(/^_|_$/g, '');
}

const nextUrl = (lines, i) => {
    let j = i + 1;
    while (j < lines.length && j <= i + 2 && !lines[j].trim()) j++;
    const u = j < lines.length ? URL_LINE.exec(lines[j]) : null;
    return u ? { j, url: u[1] } : null;
};

/** A line that is only markup, like <kita_images> or </details>. */
const MARKUP_LINE = /^\s*<\/?[\w:.-]+(?:\s[^>]*)?\/?>\s*$/;
/** "step 1", "stage 2", "front view": a short label, not a sentence. */
const looksLikeLabel = (s) => { const t = String(s).trim(); return t.length <= 40 && t.split(/\s+/).length <= 4 && !/[.!?。！？]$/.test(t) && !MARKUP_LINE.test(t); };
/** The tags of a Tags line, and a note in it: "Kita, angry (use when she's furious)" or "Kita, angry — only at night". */
function splitTags(raw) {
    const notes = [];
    let t = String(raw).replace(/\(([^)]{3,})\)/g, (m, x) => { notes.push(x.trim()); return ' '; });
    const dash = /\s[—–]\s+(.+)$/.exec(t);
    if (dash) { notes.push(dash[1].trim()); t = t.slice(0, dash.index); }
    return { tags: t.split(/[,，、]/).map(x => x.trim()).filter(Boolean), note: notes.join('; ') };
}

/**
 * Finds the pictures in a text: "Tags: …" lines with a link under them, and
 * the lines after one that only label the next link ("step 1", "stage 2"…),
 * or links with no line of their own: those belong to the Tags line above.
 * Notes on when to use a picture stay with it: in the Tags line ("(…)" or
 * "— …"), on lines between the Tags line and its link, or on lines between
 * two pictures (they belong to the picture before them, or to the next one
 * if they end with ":").
 * @returns {{start:number, end:number, tags:string[], label:string|null, url:string, note?:string}[]}
 */
/**
 * "[ / X Series / Base Image / link / Part 2 / link … / ]": a bracketed group
 * of pictures. The title becomes the tags (the character goes in front later),
 * the labels make the order (a base/unlabelled first picture is number 1),
 * and the brackets and title go with the pictures. Groups with videos,
 * macros or other links inside are left alone.
 */
function findBracketGroups(lines) {
    const groups = [];
    for (let i = 0; i < lines.length; i++) {
        const open = /^\s*\[\s*([^\]]*?)\s*$/.exec(lines[i]);
        if (!open || ANY_LINK.test(open[1])) { ANY_LINK.lastIndex = 0; continue; }
        let close = -1;
        for (let j = i + 1; j < Math.min(lines.length, i + 120); j++) {
            if (/^\s*\[/.test(lines[j])) break;
            if (/^\s*\]\s*[,;]?\s*$/.test(lines[j])) { close = j; break; }
        }
        if (close < 0) continue;
        const inside = [];
        for (let k = i + 1; k < close; k++) if (lines[k].trim()) inside.push(k);
        if (inside.some(k => hasMacro(lines[k]) || MARKUP_LINE.test(lines[k]) || (lines[k].match(ANY_LINK) && !(URL_LINE.test(lines[k]) && isPictureLink(URL_LINE.exec(lines[k])[1]))))) continue;
        const linkAt = inside.filter(k => URL_LINE.test(lines[k]));
        if (!linkAt.length) continue;
        let title = open[1].trim();
        const rest = inside.filter(k => !linkAt.includes(k));
        // the title: the first text line that isn't the label right above a link
        if (!title && rest.length && !linkAt.includes(inside[inside.indexOf(rest[0]) + 1])) title = lines[rest[0]].trim();
        const titleAt = title && !open[1].trim() ? rest[0] : -1;
        const pics = [];
        let prev = i;
        let groupTags = null; // "Tags: Kita, smiling, beach" of the base picture: the parts after it share them
        for (const lk of linkAt) {
            const before = inside.filter(k => k > prev && k < lk && k !== titleAt);
            const labelLine = before.length ? before.at(-1) : -1;
            let labelText = labelLine >= 0 ? lines[labelLine].trim().replace(/[:：]\s*$/, '') : '';
            let isLabel = labelText && looksLikeLabel(labelText);
            const tl = labelLine >= 0 ? TAG_LINE.exec(lines[labelLine]) : null;
            let note = '';
            if (tl) {
                const st = splitTags(tl[1]);
                note = st.note;
                const one = st.tags.length === 1 ? st.tags[0] : '';
                if (one && /\d+\s*$/.test(one)) { labelText = one; isLabel = true; } // "Tags: part 2": the next one of the same picture
                else if (one && /^(?:base|main|original|default|first)\b/i.test(one)) { labelText = ''; isLabel = false; } // "Tags: Base Image"
                else { groupTags = st.tags; labelText = ''; isLabel = false; }
            }
            const notes = [...before.filter(k => k !== labelLine || (!isLabel && !tl)).map(k => lines[k].trim()), note].filter(Boolean);
            const tags = groupTags ? [...groupTags, ...(title ? [title] : [])] : [title || 'pictures'];
            pics.push({ start: pics.length ? prev + 1 : i, end: lk, tags, label: isLabel ? labelText : null, url: URL_LINE.exec(lines[lk])[1], noChar: true, ...(notes.length ? { note: notes.join(' ') } : {}) });
            prev = lk;
        }
        pics.at(-1).end = close;
        // "Base Image, Part 2, Part 3": the base (or unlabelled) one is number 1
        const num = (l) => /(\d+)\s*$/.exec(l ?? '')?.[1];
        const numbered = pics.filter(p => num(p.label));
        if (numbered.length) {
            const word = /^(.*?)[\s#._-]*\d+$/.exec(numbered[0].label)[1].trim() || 'part';
            const used = new Set(numbered.map(p => Number(num(p.label))));
            let n = 1;
            for (const p of pics) if (!num(p.label)) { while (used.has(n)) n++; p.label = `${word} ${n}`; used.add(n); }
        }
        groups.push(...pics);
        i = close;
    }
    return groups;
}

export function findPictures(text) {
    const lines = String(text ?? '').split('\n');
    const grouped = findBracketGroups(lines);
    const inGroup = new Set();
    for (const p of grouped) for (let k = p.start; k <= p.end; k++) inGroup.add(k);
    const out = [...grouped];
    let base = null;      // tags of the last "Tags:" line
    let lastEnd = -10;    // last line of the last picture
    let headerAt = null;  // a Tags line with no link of its own, waiting for its labelled pictures
    let headerNote = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        if (inGroup.has(i)) { base = null; headerAt = null; headerNote = ''; lastEnd = i; continue; }
        const tag = TAG_LINE.exec(line);
        const near = (k) => { for (let x = lastEnd + 1; x < k; x++) if (lines[x].trim()) return false; return true; };
        if (tag) {
            const inline0 = (tag[1].match(ANY_LINK) ?? [])[0];
            const inline = inline0 && !isVideo(inline0, line) && !hasMacro(line) ? inline0 : null;
            if (inline0 && !inline) { base = null; headerAt = null; headerNote = ''; continue; } // a video or a macro: leave the line alone
            const { tags, note } = splitTags(inline ? tag[1].replace(inline, ' ').replace(/<[^>]*>?|[<>]/g, ' ').replace(/\b(?:img|im|image)\s+s?r?c\s*=\s*["']?\s*["']?/gi, ' ') : tag[1]);
            base = tags;
            if (inline) { out.push({ start: i, end: i, tags: base, label: null, url: inline, ...(note ? { note } : {}) }); lastEnd = i; continue; }
            const u = nextUrl(lines, i);
            if (u) {
                out.push({ start: i, end: u.j, tags: base, label: null, url: u.url, ...(note ? { note } : {}) });
                lastEnd = u.j; i = u.j;
                continue;
            }
            // note lines between the Tags line and its link
            let k = i + 1;
            while (k < lines.length && k <= i + 2 && !lines[k].trim()) k++;
            const notes = [];
            let found = null;
            for (let n = 0; n < 3 && k < lines.length; n++, k++) {
                const l = lines[k];
                if (!l.trim() || TAG_LINE.test(l) || URL_LINE.test(l) || MARKUP_LINE.test(l) || hasMacro(l) || ANY_LINK.test(l)) { ANY_LINK.lastIndex = 0; break; }
                if (n === 0 && looksLikeLabel(l)) break; // labelled pictures under one Tags line
                notes.push(l.trim());
                const u2 = nextUrl(lines, k);
                if (u2) { found = u2; break; }
            }
            if (found) {
                out.push({ start: i, end: found.j, tags: base, label: null, url: found.url, note: [note, ...notes].filter(Boolean).join(' ') });
                lastEnd = found.j; i = found.j;
                continue;
            }
            // a Tags line whose pictures come as labelled lines below it
            lastEnd = i;
            headerAt = i;
            headerNote = note;
            continue;
        }
        const bare = URL_LINE.exec(line);
        if (bare && base && near(i) && looksLikePicture(bare[1], line)) { out.push({ start: i, end: i, tags: base, label: null, url: bare[1] }); lastEnd = i; continue; }
        if (!bare && base && line.trim().length <= 200 && near(i) && !MARKUP_LINE.test(line) && !hasMacro(line) && !(line.match(ANY_LINK) ?? []).length) {
            const u = nextUrl(lines, i);
            if (u) {
                const isLabel = looksLikeLabel(line);
                const note = [headerAt != null ? headerNote : '', isLabel ? '' : line.trim()].filter(Boolean).join(' ');
                out.push({ start: headerAt ?? i, end: u.j, tags: base, label: isLabel ? line.trim().replace(/[:：]\s*$/, '') : null, url: u.url, ...(note ? { note } : {}) });
                headerAt = null; headerNote = ''; lastEnd = u.j; i = u.j; continue;
            }
        }
        base = null; // other text ends a picture list
        headerAt = null;
        headerNote = '';
    }
    out.sort((a, b) => a.start - b.start);
    // lines right between two pictures (no blank line around them) are notes for one of them
    for (let k = 0; k + 1 < out.length; k++) {
        const a = out[k], b = out[k + 1];
        if (b.start <= a.end + 1) continue;
        const between = lines.slice(a.end + 1, b.start);
        if (between.length > 3 || between.some(l => !l.trim() || MARKUP_LINE.test(l) || URL_LINE.test(l) || hasMacro(l) || (l.match(ANY_LINK) ?? []).length || l.trim().length > 300)) continue;
        const text = between.map(l => l.trim()).join(' ');
        const toNext = /[:：]\s*$/.test(between.at(-1));
        const p = toNext ? b : a;
        p.note = [p.note, text.replace(/[:：]\s*$/, '')].filter(Boolean).join(toNext ? ' ' : ' ');
        if (toNext) b.start = a.end + 1; else a.end = b.start - 1;
    }
    return out;
}

/** Compatibility: the "Tags:"-only pairs. */
export function findPairs(text) { return findPictures(text).filter(p => !p.label); }

/**
 * Names for the pictures, the RisuAI way: char.tag.tag. A run of pictures
 * with the same tags, or numbered labels under one Tags line, is a
 * sequence: char.tags.label.1, .2, … Same tags again elsewhere get _2 and
 * are noted as unclear (for the AI review or a look by hand).
 */
export function autoNames(pics, taken = new Set()) {
    const firsts = new Map();
    for (const p of pics) { const f = slugTag(p.tags[0]); if (f) firsts.set(f, (firsts.get(f) ?? 0) + 1); }
    const top = [...firsts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'image';
    const info = pics.map((p) => {
        const f = slugTag(p.tags[0]);
        const isChar = f && (f === top || (firsts.get(f) ?? 0) >= 2);
        const char = isChar ? f : top;
        const label = isChar ? p.tags[0].trim() : top;
        const tags = [...new Set((isChar ? p.tags.slice(1) : p.tags).map(slugTag).filter(Boolean))];
        let seq = null, extra = [];
        if (p.label) {
            const m = /^(.*?)[\s#._-]*(\d+)$/.exec(p.label);
            if (m) seq = { key: slugTag(m[1]), n: Number(m[2]) };
            else extra = p.label.split(/[,，\s]+/).map(slugTag).filter(Boolean);
        }
        return { p, char, label, tags: [...tags, ...extra], seq };
    });
    // runs of the same tags (no label) right after each other: a sequence too
    for (let i = 0; i < info.length;) {
        let j = i + 1;
        const key = (x) => `${x.char}|${x.tags.join('.')}`;
        while (j < info.length && !info[j].seq && !info[i].seq && key(info[j]) === key(info[i]) && !info[j].p.label) j++;
        if (j - i >= 2) for (let k = i; k < j; k++) info[k].seq = { key: '', n: k - i + 1 };
        i = j;
    }
    // a Tags line followed by numbered labels: the Tags picture itself starts the sequence
    for (let i = 0; i + 1 < info.length; i++) {
        const a = info[i], b = info[i + 1];
        if (!a.seq && !a.p.label && b.seq && b.p.label && b.p.tags === a.p.tags && b.seq.n === 1) a.seq = { key: b.seq.key, n: 0, lead: true };
    }
    const names = [];
    const seen = new Map();
    const unclear = [];
    for (const x of info) {
        const base = `${x.char}.${x.tags.join('.') || 'image'}`;
        let name = x.seq ? `${base}${x.seq.key ? '.' + x.seq.key : ''}.${x.seq.n}` : base;
        if (x.seq?.lead) name = base;
        let n = 1;
        const want = name;
        while (taken.has(name)) name = `${want}_${++n}`;
        if (n > 1 && !x.seq) unclear.push(`${want} appears ${n} times`);
        taken.add(name);
        seen.set(name, x);
        names.push(name);
    }
    return { names, info, top, unclear: [...new Set(unclear)] };
}

/**
 * The short list that replaces the pictures: per character, the tag sets,
 * with sequences as one line ("dancing.step.1-4 (in order: 1 to 4)").
 */
/** How the lists look. The image instructions explain sequences, so each list doesn't need to. */
export const DEFAULT_FORMAT = { seqNote: false, header: true, example: true };
let formatOverride = null; // set while rebuilding with a format that isn't saved yet
function currentFormat() {
    if (formatOverride) return formatOverride;
    let f = null;
    try { f = imageList()?.format; } catch { }
    return { ...DEFAULT_FORMAT, ...(f ?? {}) };
}

export function listBlock(images, fmt = currentFormat()) {
    const byChar = new Map();
    for (const i of images) {
        if (!byChar.has(i.char)) byChar.set(i.char, { label: i.label ?? i.char, items: [] });
        byChar.get(i.char).items.push({ rest: i.name.slice(i.char.length + 1), note: i.note ?? '' });
    }
    return [...byChar].map(([char, g]) => {
        const lines = [];
        const seqs = new Map();
        const seqNotes = new Map();
        for (const { rest, note } of g.items) {
            const m = /^(.*)\.(\d+)$/.exec(rest);
            if (m) {
                if (!seqs.has(m[1])) { seqs.set(m[1], []); seqNotes.set(m[1], []); lines.push({ seq: m[1] }); }
                seqs.get(m[1]).push(Number(m[2]));
                if (note && !seqNotes.get(m[1]).includes(note)) seqNotes.get(m[1]).push(note);
            } else lines.push({ rest, note });
        }
        // a note on when to use a picture stays next to it
        const withNote = (s, note) => (note ? `${s} — ${note}` : s);
        const text = lines.map(l => {
            if (l.rest) return withNote(l.rest, l.note);
            return withNote(seqLine(l.seq), seqNotes.get(l.seq).join('; '));
        });
        function seqLine(seq) {
            const l = { seq };
            const nums = seqs.get(l.seq).sort((a, b) => a - b);
            if (nums.length < 2) return `${l.seq}.${nums[0]}`;
            const run = nums.every((v, k) => k === 0 || v === nums[k - 1] + 1);
            if (!fmt.seqNote) return run ? `${l.seq}.${nums[0]}-${nums.at(-1)}` : `${l.seq}.${nums.join('/')}`;
            return run ? `${l.seq}.${nums[0]}-${nums.at(-1)} (a sequence: show ${nums[0]} to ${nums.at(-1)} in order)` : `${l.seq}.${nums.join('/')} (a sequence, in this order)`;
        }
        const example = (g.items.find(r => !/\.\d+$/.test(r.rest)) ?? g.items[0]).rest;
        const head = fmt.header ? `${g.label}'s images (show one by writing <img src="${char}.TAGS">, with the tags that fit best from this list):` : `${g.label}'s images (${char}.TAGS):`;
        return [head, ...text, ...(fmt.example ? [`Example: <img src="${char}.${example}">`] : [])].join('\n');
    }).join('\n\n');
}

/** The entry with its picture lines replaced by `block` (where the first one was). */
export function composeEntry(text, pics, block, dropLines = null, swaps = null) {
    const lines = String(text).split('\n');
    const drop = new Set();
    for (const p of pics) for (let k = p.start; k <= p.end; k++) drop.add(k);
    const gone = dropLines?.length ? new Set(dropLines.map(x => String(x).trim())) : null;
    // one block (placed at the first picture), or several [{ at: line, text }]
    const blocks = Array.isArray(block) ? new Map(block.map(b => [b.at, b.text])) : null;
    const out = [];
    let placed = false;
    lines.forEach((l, k) => {
        if (drop.has(k)) {
            if (blocks) { if (blocks.has(k)) out.push(blocks.get(k)); return; }
            if (!placed) { out.push(block); placed = true; }
            return;
        }
        if (gone && l.trim() && gone.has(l.trim()) && !/<\/?[\w:.-]+[^>]*>|\{\{/.test(l)) return; // removed by a clean-up (markup and macros never are)
        out.push(swaps?.size && hasMacro(l) ? swapInMacros(l, swaps) : l); // picture links inside macros become names
    });
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Turns pictures + names into images and the new entry text. */
export function buildEntry(text, pics, names, info, hidden = null, dropLines = null) {
    const images = pics.map((p, k) => {
        const x = info?.[k];
        const name = names[k];
        const char = name.split('.')[0];
        return { name, char, label: x?.char === char ? x.label : char, tags: name.split('.').slice(1).flatMap(t => [t, ...t.split(/[_-]/)]).filter(Boolean), url: p.url, orig: p.url, ...(p.note ? { note: p.note } : {}) };
    });
    const swaps = new Map(pics.map((p, k) => [p.url, names[k]]));
    const listed = pics.map((p, k) => k).filter(k => !pics[k].inMacro);
    const lp = listed.map(k => pics[k]);
    const visible = (k) => !hidden?.has(k) && !pics[k].inMacro;
    if (!listed.length) return { images, newText: composeEntry(text, [], '', dropLines, swaps) };
    const parts = splitAtStructure(text, lp).map(ks => ks.map(n => listed[n]));
    if (parts.length === 1) return { images, newText: composeEntry(text, lp, listBlock(listed.filter(visible).map(k => images[k])), dropLines, swaps) };
    const blocks = parts.map(ks => ({ at: Math.min(...ks.map(k => pics[k].start)), text: listBlock(ks.filter(visible).map(k => images[k])) }));
    return { images, newText: composeEntry(text, lp, blocks, dropLines, swaps) };
}

/**
 * Groups the pictures into parts that may share one list: a {{macro}} line
 * or a markup line (<tag>) between two pictures starts a new part, so
 * pictures inside {{#if}} … {{/if}}, {{random}} or <details> blocks stay in
 * their block. Returns arrays of picture indexes.
 */
function splitAtStructure(text, pics) {
    if (pics.length < 2) return [pics.map((_, k) => k)];
    const lines = String(text ?? '').split('\n');
    const order = pics.map((p, k) => k).sort((a, b) => pics[a].start - pics[b].start);
    const parts = [[order[0]]];
    for (let n = 1; n < order.length; n++) {
        const a = pics[order[n - 1]], b = pics[order[n]];
        const between = lines.slice(a.end + 1, b.start);
        if (between.some(l => hasMacro(l) || MARKUP_LINE.test(l))) parts.push([]);
        parts.at(-1).push(order[n]);
    }
    return parts;
}

/**
 * Plans the conversion of one entry: the image list and the new text.
 * @param {string} text
 * @param {Set<string>} taken names already used (made unique across the bot)
 */
export function planEntry(text, taken = new Set()) {
    const found = findPictures(text);
    const { guessed, otherLinks } = guessMissed(text, found);
    const inMacros = macroPictures(text, [...found, ...guessed]);
    const pics = guessed.length || inMacros.length ? [...found, ...guessed, ...inMacros].sort((a, b) => a.start - b.start || a.end - b.end) : found;
    if (pics.length < 2) return null;
    withMainCharacter(pics);
    const auto = inMacros.length ? namesWithMacros(pics, taken) : autoNames(pics, taken);
    const built = buildEntry(text, pics, auto.names, auto.info);
    const hasSeq = auto.info.some(x => x.seq);
    return { ...built, pics, names: auto.names, info: auto.info, pairs: pics.length, unclear: auto.unclear, hasSeq, labeled: pics.some(p => p.label), guessed: guessed.length + inMacros.length, inMacros: inMacros.length, sure: found.length, otherLinks };
}

/** Pictures whose tags don't start with a character (a group's title): the entry's main character goes in front. */
function withMainCharacter(pics) {
    if (!pics.some(p => p.noChar)) return;
    const counts = new Map();
    for (const p of pics) if (!p.noChar && !p.inMacro) { const f = slugTag(p.tags[0]); if (f) counts.set(f, (counts.get(f) ?? 0) + 1); }
    const main = [...counts].sort((x, y) => y[1] - x[1])[0]?.[0];
    if (!main) return;
    const label = pics.find(p => !p.noChar && slugTag(p.tags[0]) === main)?.tags[0] ?? main;
    for (const p of pics) if (p.noChar && slugTag(p.tags[0]) !== main) p.tags = [label, ...p.tags];
}

/**
 * Names when some pictures are inside macros: the others are named as usual;
 * each macro picture on its own (variants get _2, _3, not a sequence), with
 * the bot's main character in front when its tags came from loose text.
 */
function namesWithMacros(pics, taken) {
    const normalIdx = pics.map((p, k) => k).filter(k => !pics[k].inMacro);
    const a = normalIdx.length ? autoNames(normalIdx.map(k => pics[k]), taken) : { names: [], info: [], unclear: [] };
    const names = new Array(pics.length), info = new Array(pics.length);
    normalIdx.forEach((k, n) => { names[k] = a.names[n]; info[k] = a.info[n]; });
    const counts = new Map();
    for (const n of a.names) { const ch = n.split('.')[0]; counts.set(ch, (counts.get(ch) ?? 0) + 1); }
    const main = [...counts].sort((x, y) => y[1] - x[1])[0]?.[0];
    const mainLabel = a.info.find(x => x?.char === main)?.label ?? main;
    const used = new Set([...taken, ...a.names]);
    pics.forEach((p, k) => {
        if (!p.inMacro) return;
        let tags = p.tags;
        if (main && slugTag(tags[0]) !== main && !pics.some(q => !q.inMacro && slugTag(q.tags[0]) === slugTag(tags[0]))) tags = [mainLabel, ...tags];
        const one = autoNames([{ ...p, tags }], new Set());
        let name = one.names[0];
        const base = name;
        for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
        used.add(name);
        names[k] = name; info[k] = one.info[0];
    });
    return { names, info, unclear: a.unclear ?? [] };
}

/**
 * Picture links inside macros ({{random::link::link}}): the macro stays, only
 * each link becomes a name. Their tags come from the text on the same line
 * (outside the macro) or the nearest Tags line above; they're marked guessed
 * so the AI review names them. They aren't written into the list (the macro
 * already shows one), but they're in the picture list so they show.
 */
function macroPictures(text, already) {
    const lines = String(text ?? '').split('\n');
    const have = new Set(already.map(p => p.url));
    const out = [];
    lines.forEach((line, i) => {
        if (!hasMacro(line)) return;
        const urls = macroLinks(line).filter(u => !have.has(u));
        if (!urls.length) return;
        const outside = line.replace(MACRO, ' ').replace(/<[^>]*>/g, ' ').replace(/[[\]()*_`|>#"'“”:：=]+/g, ' ').replace(/\s+/g, ' ').trim();
        let tags = outside && outside.length <= 80 ? splitTags(outside.replace(/^tags?\s+/i, '')).tags : [];
        for (let k = i - 1; !tags.length && k >= Math.max(0, i - 3); k--) { const t = TAG_LINE.exec(lines[k]); if (t) tags = splitTags(t[1].replace(ANY_LINK, ' ')).tags; }
        for (const url of urls) { have.add(url); out.push({ start: i, end: i, tags: tags.length ? tags : ['picture'], label: null, url, guessed: true, inMacro: true }); }
    });
    return out;
}

/**
 * Picture links the rules above didn't catch (an odd format): they're not
 * skipped but guessed, with the tags of the nearest Tags line above or the
 * text next to them, and marked so the AI review looks at them. Links that
 * don't look like pictures are left alone and counted.
 */
function guessMissed(text, found) {
    const lines = String(text ?? '').split('\n');
    const covered = new Set();
    for (const p of found) for (let k = p.start; k <= p.end; k++) covered.add(k);
    const loose = findLinksLoose(text, '');
    const guessed = [];
    let otherLinks = 0;
    for (const p of loose) {
        if (covered.has(p.end)) continue;
        if (!looksLikePicture(p.url, lines[p.end])) { otherLinks++; continue; }
        // the tags of a Tags line just above (within 3 lines) win over the text next to the link
        let tags = p.tags.filter(t => t !== 'picture');
        let start = covered.has(p.start) ? p.end : p.start;
        for (let k = p.end - 1; k >= Math.max(0, p.end - 3); k--) {
            if (covered.has(k)) break;
            const t = TAG_LINE.exec(lines[k]);
            if (t) { tags = splitTags(t[1].replace(ANY_LINK, ' ')).tags; if (![...Array(p.end - k).keys()].some(d => covered.has(k + d))) start = k; break; }
        }
        guessed.push({ ...p, start, tags: tags.length ? tags : ['picture'], guessed: true });
        for (let k = start; k <= p.end; k++) covered.add(k);
    }
    return { guessed, otherLinks };
}

/**
 * For entries picked by hand (formats the automatic detection doesn't know):
 * every link is a picture, and its tags are the text next to it — on the
 * same line (with the link and any markup taken out, alt/title text kept),
 * else a short line just above. The character name is taken from the
 * entry's name ("Kita images" → Kita) when the tags don't start with it.
 */
export function findLinksLoose(text, comment = '') {
    const lines = String(text ?? '').split('\n');
    const who = String(comment).replace(/\b(?:images?|pictures?|pics?|photos?|cgs?|gallery|assets?|sprites?|expressions?|emotions?|links?|outfits?)\b/gi, ' ').match(/[\p{L}\p{N}_]+/u)?.[0] ?? '';
    const LINK = /https?:\/\/[^\s<>"'`)\]]+/g;
    const clean = (s) => String(s)
        .replace(LINK, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/!?\[([^\]]*)\]\(\s*\)/g, '$1')
        .replace(/[[\]()*_`|>#"'“”]+/g, ' ')
        .replace(/^[\s\-–—•:：=]+|[\s\-–—•:：=]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (hasMacro(line)) continue; // macros are never changed
        const urls = [...line.matchAll(LINK)].map(m => m[0].replace(/[.,;:!?]+$/, '')).filter(u => !isVideo(u, line));
        if (!urls.length) continue;
        urls.forEach((url, n) => {
            const at = line.indexOf(url);
            // markdown ![text](url) or <img … alt="text"> for this link
            const md = new RegExp(`!?\\[([^\\]]*)\\]\\(\\s*<?${url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`).exec(line)?.[1];
            const tagEl = line.slice(Math.max(0, line.lastIndexOf('<', at)), line.indexOf('>', at) + 1 || undefined);
            const alt = /(?:alt|title)\s*=\s*["']([^"']+)["']/i.exec(tagEl)?.[1];
            let label = (md || alt || '').trim();
            let start = i;
            if (!label && urls.length === 1) label = clean(line);
            if (!label && urls.length > 1) label = clean(line.slice(n ? line.indexOf(urls[n - 1]) + urls[n - 1].length : 0, at));
            if (!label) {
                for (let k = i - 1; k >= Math.max(0, i - 2); k--) {
                    const prev = lines[k];
                    if (!prev.trim()) continue;
                    if (LINK.test(prev)) { LINK.lastIndex = 0; break; }
                    const v = clean(prev);
                    if (v && v.length <= 80) { label = v; if (v.length <= 40 && !out.some(p => p.start <= k && p.end >= k)) start = k; }
                    break;
                }
            }
            let tags = label.replace(/^tags?\s*[:：]\s*/i, '').split(/\s[-–—]\s|[,，、/|:：]/).map(x => x.trim()).filter(Boolean);
            if (!tags.length) tags = ['picture'];
            if (who && slugTag(tags[0]) !== slugTag(who)) tags = [who, ...tags];
            out.push({ start: n ? i : start, end: i, tags, label: null, url });
        });
    }
    return out;
}

/** Like planEntry, for a hand-picked entry (any link counts; one is enough). */
export function planLoose(text, comment = '', taken = new Set()) {
    const pics = findLinksLoose(text, comment);
    if (!pics.length) return null;
    const auto = autoNames(pics, taken);
    const built = buildEntry(text, pics, auto.names, auto.info);
    return { ...built, pics, names: auto.names, info: auto.info, pairs: pics.length, unclear: auto.unclear, hasSeq: auto.info.some(x => x.seq), labeled: false, loose: true };
}

/** The plan for a converted entry's original, the same way it was made. */
const replan = (x, orig) => (x.loose ? planLoose(orig.content ?? '', orig.comment ?? '') : planEntry(orig.content ?? ''));

/** The lorebooks of a character: its own and its additional ones. */
async function characterBooks(char) {
    const names = [];
    if (char?.data?.extensions?.world) names.push(char.data.extensions.world);
    try {
        const wi = await import('/scripts/world-info.js');
        const file = String(char.avatar ?? '').replace(/\.[^/.]+$/, '');
        const extra = wi.world_info?.charLore?.find?.(e => e.name === file)?.extraBooks ?? [];
        for (const n of extra) if (n && !names.includes(n)) names.push(n);
    } catch { }
    return names;
}

/** Scans the open bot's lorebooks: what would change. */
export async function scanBot(char = getCurrentSTCharacter()) {
    const c = ctx();
    const books = [];
    const taken = new Set((imageList(char)?.images ?? []).map(i => i.name));
    for (const name of await characterBooks(char)) {
        let data;
        try { data = await c.loadWorldInfo(name); } catch { data = null; }
        if (!data?.entries) continue;
        const changes = [];
        for (const [uid, e] of Object.entries(data.entries)) {
            if (e?.disable) continue; // switched off (also: originals already converted)
            const plan = planEntry(e?.content ?? '', taken);
            if (plan) changes.push({ uid, comment: e.comment ?? '', before: e.content, ...plan });
        }
        books.push({ name, data, changes });
    }
    return books;
}

/* ------------------------------------------------------------------ */
/* AI review: checks and improves the automatic names                   */
/* ------------------------------------------------------------------ */
const AI_SYSTEM = `You help convert picture lists in a roleplay bot's lorebook entries into image tags.
You get one or more ENTRIES. For each: its text with every picture replaced by a marker [#N], and the AUTOMATIC NAMES a script gave each picture.
Check the automatic names and improve them where it helps:
- Names are unique within an entry and look like character.tag.tag: lower case, words inside a tag joined with _, tags joined with dots, no spaces. Keep the character name first.
- Pictures meant to be shown one after another (stages, steps, frames of one scene) are a sequence: same name, ending in .1, .2, .3 in their order.
- The tags are how the AI playing the bot picks a picture from the story, so each name must describe its picture well enough to choose it without seeing it: the expression or mood, what the character is doing, outfit or state of dress, the place, and who else is in it, whenever the entry says so. Keep every telling word of the entry's Tags line, label and notes; never make a name vaguer or shorter than the automatic one, except to drop an exact repeat or the character's own name. 2 to 6 tags is normal; more is fine when the entry gives them. Use the entry's own words (any language).
- Two pictures must never end up with names that only differ by _2 when the entry says how they differ: put that difference in the tags instead.
- Never drop or invent pictures.
- Names marked (guessed) come from links in an unusual format (a broken <img> tag, or a link inside a macro like {{random::[#5]::[#6]}}): give them a fitting name from the text and Tags lines around them. Pictures inside one {{random}} are variants of the same moment: give them the same tags plus what tells them apart (or _2, _3 if nothing does).
To keep the reply small, list ONLY the pictures whose name you change; the others keep their automatic name. An entry that is fine gets {"names": {}}.
If something that matters is unclear (for example whether some pictures are a sequence or separate moods), you may ask up to 3 short questions in total, and still answer the entries you are sure about. The user can't see the numbers: in a question, name the pictures by their tags or labels as written in the entry (e.g. "the 'Kita, dancing' pictures, step 1 to 3"), and add the #numbers in brackets.
You may also get ANSWERS THE USER ALREADY GAVE about other entries (often the same bot's other characters). Where one of them settles the same kind of situation in an entry, apply it and don't ask again; put which answer you used in that entry's "applied" (a few words). Only ask when the earlier answers really don't settle it.
Reply with JSON only:
{"entries": {"E1": {"names": {"3": "kita.dancing.1", "4": "kita.dancing.2"}, "notes": "one short sentence", "applied": "bath pictures are a sequence"}, "E2": {"names": {}}}, "questions": [{"entry": "E3", "question": "…"}]}`;

/** Entries per AI request: any number from 1 to 100 (5 if unset). */
export function perRequestSetting(v = getSettings().imageTagsPerRequest) {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, 100) : 5;
}
/** How much entry text goes into one request: enough for the number asked for, at least 16k characters. */
const requestChars = (per) => Math.min(400000, Math.max(16000, per * 4000));

/** The review prompt, with the user's own wishes for the names (they come first). */
function aiSystem(extra = '') {
    const w = [String(getSettings().imageTagsWish ?? '').trim(), String(extra ?? '').trim()].filter(Boolean).join('\n');
    return w ? `${AI_SYSTEM}\n\nTHE USER'S WISHES FOR THE NAMES (follow them; they come before the rules above):\n${w}` : AI_SYSTEM;
}

/** The entry as the AI sees it: links replaced by [#N]. */
export function markedEntry(text, pics) {
    const lines = String(text).split('\n');
    pics.forEach((p, k) => { lines[p.end] = p.inMacro ? swapInMacros(lines[p.end], new Map([[p.url, `[#${k + 1}]`]])) : lines[p.end].replace(p.url, `[#${k + 1}]`); });
    return lines.join('\n');
}

const slugName = (v) => {
    const parts = String(v ?? '').trim().toLowerCase().split('.').map(slugTag).filter(Boolean);
    return parts.length >= 2 ? parts.join('.') : '';
};

/** Automatic names with the AI's changes, made unique (doubles get _2 rather than another round trip). */
export function mergeNames(auto, changes) {
    const names = auto.map((n, k) => slugName(changes?.[k + 1] ?? changes?.[`#${k + 1}`]) || n);
    const used = new Set();
    return names.map(n => { let v = n, i = 1; while (used.has(v)) v = `${n}_${++i}`; used.add(v); return v; });
}

/**
 * Reads the AI's reply for a batch of entries (keys E1, E2 …).
 * @returns {{done: Map<string, {names: object, notes: string}>, questions: {key: string, question: string}[]}}
 */
export function readBatch(reply, keys) {
    const raw = String(reply ?? '');
    const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
    if (a < 0 || b < a) throw new Error('The AI didn\'t answer with JSON.');
    let j;
    try { j = JSON.parse(raw.slice(a, b + 1)); } catch { throw new Error('The AI\'s JSON couldn\'t be read.'); }
    // one entry, old style: {"names": {...}} or {"questions": [...]}
    if (!j.entries && keys.length === 1 && (j.names || j.questions)) j = { entries: j.names ? { [keys[0]]: { names: j.names, notes: j.notes } } : {}, questions: (j.questions ?? []).map(q => (typeof q === 'string' ? { entry: keys[0], question: q } : q)) };
    const done = new Map();
    const questions = [];
    for (const q of Array.isArray(j.questions) ? j.questions : []) {
        const key = String(q?.entry ?? q?.e ?? keys[0]).toUpperCase().replace(/^(\d+)$/, 'E$1');
        if (keys.includes(key) && q?.question) questions.push({ key, question: String(q.question) });
    }
    const asked = new Set(questions.map(q => q.key));
    for (const k of keys) {
        const e = j.entries?.[k] ?? j.entries?.[k.toLowerCase()];
        if (e && typeof e === 'object') done.set(k, { names: e.names ?? {}, notes: String(e.notes ?? ''), applied: String(e.applied ?? '').trim() });
        else if (!asked.has(k)) done.set(k, { names: {}, notes: '' }); // left out: the automatic names are fine
    }
    for (const k of asked) done.delete(k);
    return { done, questions: questions.slice(0, 6) };
}

/** Single entry (kept for older callers): { names } or { questions }. */
export function readReview(reply, count) {
    const r = readBatch(reply, ['E1']);
    if (r.questions.length) return { questions: r.questions.map(q => q.question).slice(0, 3) };
    const d = r.done.get('E1') ?? { names: {}, notes: '' };
    return { names: mergeNames(Array.from({ length: count }, (_, k) => `image.${k + 1}`), d.names), notes: d.notes };
}

/** How one entry is shown to the AI. */
function entryPrompt(key, ch) {
    return `${key}: "${ch.comment || 'untitled'}" (${ch.pics.length} pictures)\n${markedEntry(ch.before, ch.pics)}\n\nAUTOMATIC NAMES (${key}):\n${ch.names.map((n, k) => `#${k + 1} ${n}${ch.pics[k]?.guessed ? ' (guessed: its link was in an unusual format; check this name against the text around it)' : ''}`).join('\n')}`;
}

/** "#3" in a question becomes the picture's tags, so the question makes sense for other entries too. */
const questionWithTags = (q, ch) => String(q).replace(/#(\d+)/g, (m, n) => { const p = ch.pics[Number(n) - 1]; return p ? `${m} (${pictureLabel(p)})` : m; });

/**
 * What a whole review shares: the user's answers so far, and one question
 * window at a time. While a question is open, no new requests start.
 */
export function reviewMemory() {
    let locked = null, unlock = null;
    const m = {
        answers: [], // { entry, question, answer }
        /** Waits until no question window is open. */
        async idle() { while (locked) await locked; },
        /** Takes the question turn: other requests wait until release(). */
        async acquire() {
            while (locked) await locked;
            locked = new Promise(r => { unlock = r; });
            return () => { const u = unlock; locked = null; unlock = null; u(); };
        },
        get asking() { return !!locked; },
        block(from = 0) {
            const list = m.answers.slice(from);
            return list.length ? `ANSWERS THE USER ALREADY GAVE (about other entries):\n${list.map(x => `- About "${x.entry}": ${x.question}\n  → ${x.answer}`).join('\n')}` : '';
        },
    };
    return m;
}

/**
 * Reviews a batch of entries in one request (follow-ups only for the
 * entries the AI asked about). `ask(ch, questions)` shows questions and
 * returns answers or null. Answers go into `memory` and later requests
 * get them, so the same question isn't asked for every character.
 * Returns Map ch → { names, notes, applied }.
 */
export async function reviewBatch(batch, ask, signal, memory = reviewMemory()) {
    const byKey = new Map(batch.map((ch, k) => [`E${k + 1}`, ch]));
    const results = new Map();
    const opts = { maxTokens: Number(getSettings().assistantMaxTokens) || 8000, signal };
    const entriesText = [...byKey].map(([k, ch]) => entryPrompt(k, ch)).join('\n\n---\n\n');
    let messages = null;
    let pending = [...byKey.keys()];
    let badReplies = 0;
    const askedOnce = new Set();
    let known = 0; // answers this conversation has seen
    let recheck = false;
    for (let round = 0; round < 6 && pending.length; round++) {
        await memory.idle(); // a question window is open: wait for it
        if (!messages) {
            known = memory.answers.length;
            const earlier = memory.block();
            messages = [{ role: 'system', content: aiSystem(memory.wish) }, { role: 'user', content: `${earlier ? `${earlier}\n\n---\n\n` : ''}${entriesText}` }];
        }
        const reply = String(await sendRisuRequest(messages, 'assistant', opts) ?? '');
        let r;
        try { r = readBatch(reply, pending); }
        catch (e) {
            if (++badReplies > 1) throw e;
            messages.push({ role: 'assistant', content: reply }, { role: 'user', content: `${e.message} Reply again with JSON only, as described.` });
            continue;
        }
        for (const [k, d] of r.done) {
            const ch = byKey.get(k);
            results.set(ch, { names: mergeNames(ch.names, d.names), notes: d.notes || (Object.keys(d.names).length ? '' : 'No changes needed.'), applied: d.applied || (recheck ? 'an earlier answer' : '') });
        }
        pending = pending.filter(k => !r.done.has(k));
        if (!r.questions.length) break;
        const release = await memory.acquire();
        // answered meanwhile for another entry? Let the AI try with those first.
        if (memory.answers.length > known && !recheck) {
            const fresh = memory.block(known);
            known = memory.answers.length;
            release();
            recheck = true;
            messages.push({ role: 'assistant', content: reply }, { role: 'user', content: `While you were working, the user answered these:\n${fresh}\n\nIf they settle your questions, give the names for ${pending.join(', ')} now and say in "applied" which answer you used. If something is still unclear, ask again (same JSON).` });
            continue;
        }
        const answers = [];
        try {
            for (const k of [...new Set(r.questions.map(q => q.key))]) {
                const ch = byKey.get(k);
                const qs = r.questions.filter(q => q.key === k).map(q => q.question);
                // the user is asked once per entry; if it asks again, it decides itself
                const a = askedOnce.has(k) ? null : await ask(ch, qs);
                askedOnce.add(k);
                qs.forEach((q, i) => { if (a?.[i]) memory.answers.push({ entry: ch.comment || 'entry', question: questionWithTags(q, ch), answer: a[i] }); });
                answers.push(`${k}:\n${qs.map((q, i) => `${i + 1}. ${q}\n   → ${a?.[i] || '(no answer: decide yourself)'}`).join('\n')}`);
            }
        } finally { known = memory.answers.length; release(); }
        recheck = false;
        messages.push({ role: 'assistant', content: reply }, { role: 'user', content: `Answers:\n${answers.join('\n\n')}\n\nNow give the names for ${pending.join(', ')} (JSON as before, no more questions).` });
    }
    return results;
}

/** Back-compat: one entry. */
export async function reviewEntry(ch, ask, signal) {
    const r = await reviewBatch([ch], (c2, qs) => ask(qs), signal);
    const v = r.get(ch);
    if (!v) throw new Error('The AI gave no names; using the automatic ones.');
    return v;
}

/** Makes names unique across all entries (the AI only sees one entry at a time). */
function uniqueAcross(namesPerEntry, taken = new Set()) {
    const used = new Set(taken);
    return namesPerEntry.map(list => list.map(n => { let v = n, k = 1; while (used.has(v)) v = `${n}_${++k}`; used.add(v); return v; }));
}

/* ------------------------------------------------------------------ */
/* The image list on the card                                          */
/* ------------------------------------------------------------------ */
export function imageList(char = getCurrentSTCharacter()) {
    const v = char?.data?.extensions?.[IMAGE_KEY];
    return v && Array.isArray(v.images) ? v : null;
}

async function saveImageList(list) {
    const c = ctx();
    if (typeof c.writeExtensionField !== 'function') throw new Error('This SillyTavern can\'t save extension data on characters.');
    await c.writeExtensionField(c.characterId, IMAGE_KEY, list);
    lookupCache = null;
}

/* ------------------------------------------------------------------ */
/* Downloading the pictures                                            */
/* ------------------------------------------------------------------ */
async function fetchImage(url) {
    const tryOne = async (u) => {
        const r = await fetch(u);
        if (!r.ok) throw new Error(String(r.status));
        const b = new Uint8Array(await r.arrayBuffer());
        if (!b.length) throw new Error('empty');
        return b;
    };
    try { return await tryOne(url); }
    catch { return await tryOne('/proxy/' + url); } // SillyTavern's CORS proxy, if it's on
}

/**
 * Downloads each picture to the SillyTavern server; keeps the link of those
 * that fail. One picture at a time (4k pictures fill a tablet's memory
 * quickly), and `save()` every few pictures so a crash keeps the progress.
 */
async function downloadAll(images, onProgress, { save, saveEvery = 10, signal } = {}) {
    const byUrl = new Map();
    for (const i of images) if (/^https?:/i.test(i.url)) (byUrl.get(i.url) ?? byUrl.set(i.url, []).get(i.url)).push(i);
    const urls = [...byUrl.keys()];
    const failed = [];
    for (let k = 0; k < urls.length; k++) {
        if (signal?.aborted) { failed.push(...urls.slice(k)); break; }
        const u = urls[k];
        try {
            let bytes = await fetchImage(u);
            const local = await uploadAsset(bytes, (u.split('?')[0].split('.').pop() || 'png').toLowerCase());
            bytes = null;
            for (const i of byUrl.get(u)) i.url = local;
        } catch { failed.push(u); }
        onProgress?.(k + 1, urls.length);
        if (save && (k + 1) % saveEvery === 0) { try { await save(); } catch { } }
        await new Promise(r => setTimeout(r, 0)); // let the browser free the last one
    }
    if (save) { try { await save(); } catch { } }
    return failed;
}

/* ------------------------------------------------------------------ */
/* Showing <img src="name"> as the picture                             */
/* ------------------------------------------------------------------ */
let lookupCache = null; // { avatar, list, byName }
function lookup() {
    const char = getCurrentSTCharacter();
    const list = imageList(char);
    if (!char || !list || list.disabled) return null;
    if (lookupCache?.avatar === char.avatar && lookupCache.list === list) return lookupCache;
    const byName = new Map(list.images.map(i => [i.name.toLowerCase(), i]));
    // names a picture had before it was renamed still show it (older messages use them)
    for (const i of list.images) for (const w of i.was ?? []) if (!byName.has(String(w).toLowerCase())) byName.set(String(w).toLowerCase(), i);
    lookupCache = { avatar: char.avatar, list, byName };
    return lookupCache;
}

function editDistance(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m || !n) return m + n;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
    }
    return prev[n];
}

/**
 * The picture for a name the AI wrote: the exact one, else the same
 * character's picture whose tags overlap most (the AI often reorders or
 * drops tags), else the nearest character name.
 */
export function resolveImage(name, images) {
    const want = String(name ?? '').trim().toLowerCase().replace(/\s+/g, '_');
    if (!want) return null;
    const exact = images.find(i => i.name.toLowerCase() === want);
    if (exact) return exact;
    const [c0, ...rest] = want.split('.');
    let pool = images.filter(i => i.char === c0);
    if (!pool.length) {
        const chars = [...new Set(images.map(i => i.char))];
        const near = chars.map(ch => [ch, editDistance(ch, c0)]).sort((a, b) => a[1] - b[1])[0];
        if (near && near[1] <= Math.max(1, Math.floor(near[0].length / 4))) pool = images.filter(i => i.char === near[0]);
        else return null;
    }
    const tags = new Set(rest.flatMap(t => t.split(/[_-]/).concat(t)).filter(Boolean));
    let best = null, bestScore = -1;
    for (const i of pool) {
        const it = new Set(i.tags.flatMap(t => t.split(/[_-]/).concat(t)));
        let inter = 0;
        for (const t of tags) if (it.has(t)) inter++;
        const score = inter / (tags.size + it.size - inter || 1);
        if (score > bestScore) { best = i; bestScore = score; }
    }
    return best;
}

let mediaAllowed = null;
async function externalAllowed() {
    try { mediaAllowed ??= (await import('/scripts/chats.js')).isExternalMediaAllowed; } catch { mediaAllowed = () => true; }
    try { return !!mediaAllowed(); } catch { return true; }
}

/** Swaps the image tags inside one message for their pictures. */
export async function fixImages(root) {
    const L = lookup();
    if (!L || isRisuBot(getCurrentSTCharacter())) return 0; // RisuAI bots show their own assets
    let n = 0;
    for (const img of root.querySelectorAll?.('img') ?? []) {
        if (img.dataset.risuImg) continue;
        const raw = img.getAttribute('src') ?? '';
        if (!raw || /^(?:[a-z]+:|\/|\.\/|#)/i.test(raw)) continue;
        const hit = L.byName.get(raw.toLowerCase()) ?? resolveImage(raw, L.list.images);
        img.dataset.risuImg = raw;
        if (!hit) { img.alt = raw; img.title = `No picture named “${raw}”`; continue; }
        if (/^https?:/i.test(hit.url) && !(await externalAllowed())) { img.alt = raw; img.title = 'External media is blocked for this character in SillyTavern\'s settings'; continue; }
        img.src = hit.url;
        img.title = hit.name;
        img.classList.add('risu-imgtag');
        n++;
    }
    n += await fixCssImages(root, L);
    return n;
}

/**
 * Pictures inside HTML/CSS: url(name) in style="…" and in <style> blocks.
 * Only image names count here (an exact name, or a known character's
 * name first), so a bot's own url(bg.png) is left alone.
 */
async function fixCssImages(root, L) {
    const chars = new Set(L.list.images.map(i => i.char));
    const allowExt = await externalAllowed();
    let n = 0;
    const swap = (css) => String(css).replace(/url\(\s*(["']?)([^"')\s]+)\1\s*\)/gi, (m, q, raw) => {
        if (/^(?:[a-z]+:|\/|\.\/|#)/i.test(raw) || /\.(?:png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(raw)) return m;
        const hit = L.byName.get(raw.toLowerCase()) ?? (chars.has(raw.toLowerCase().split('.')[0]) ? resolveImage(raw, L.list.images) : null);
        if (!hit || (/^https?:/i.test(hit.url) && !allowExt)) return m;
        n++;
        return `url("${hit.url.replace(/"/g, '%22')}")`;
    });
    const els = [...(root.matches?.('[style*="url("]') ? [root] : []), ...(root.querySelectorAll?.('[style*="url("]') ?? [])];
    for (const el of els) {
        const before = el.getAttribute('style');
        const after = swap(before);
        if (after !== before) el.setAttribute('style', after);
    }
    for (const st of root.querySelectorAll?.('style') ?? []) {
        if (!/url\(/i.test(st.textContent)) continue;
        const after = swap(st.textContent);
        if (after !== st.textContent) st.textContent = after;
    }
    return n;
}

let observer = null;
export function installImageTags() {
    const chat = document.getElementById('chat');
    if (!chat || observer) return;
    setTimeout(() => checkInterruptedConversion(), 1500);
    let pending = new Set();
    let timer = null;
    const flush = () => { timer = null; const list = [...pending]; pending = new Set(); for (const el of list) if (el.isConnected) fixImages(el); };
    observer = new MutationObserver((records) => {
        if (!lookup()) return;
        for (const r of records) {
            const t = r.target?.closest?.('.mes_text') ?? (r.target?.querySelector ? r.target : null);
            if (t) pending.add(t);
        }
        if (pending.size && !timer) timer = setTimeout(flush, 30);
    });
    observer.observe(chat, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'style'] });
    const c = ctx();
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => { lookupCache = null; setTimeout(() => fixImages(chat), 50); });
}

/* ------------------------------------------------------------------ */
/* Duplicate pictures                                                  */
/* ------------------------------------------------------------------ */
/** Which converted entry a picture came from. */
const fromKey = (x) => `${x.book}#${x.uid}`;

/**
 * The list's images for one converted entry, in the entry's picture order.
 * Uses the entry they were saved for; older lists match by link.
 */
function entryImages(list, x, pics) {
    const own = list.images.filter(i => i.from === fromKey(x));
    if (own.length === pics.length) return own;
    const byOrig = new Map();
    for (const i of list.images) (byOrig.get(i.orig) ?? byOrig.set(i.orig, []).get(i.orig)).push(i);
    const used = new Set();
    return pics.map(p => { const i = (byOrig.get(p.url) ?? []).find(v => !used.has(v)); if (i) used.add(i); return i ?? null; });
}

/** 64-bit difference hash (hex) and a small JPEG thumbnail of a picture. */
async function pictureFingerprint(bytes) {
    const blob = new Blob([bytes]);
    let src = null, url = null;
    try {
        if (typeof createImageBitmap === 'function') src = await createImageBitmap(blob);
        else throw new Error('no bitmap');
    } catch {
        url = URL.createObjectURL(blob);
        src = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('not a picture')); im.src = url; });
    }
    try {
        const w = src.width, h = src.height;
        const cv = document.createElement('canvas');
        cv.width = 9; cv.height = 8;
        const g = cv.getContext('2d', { willReadFrequently: true });
        g.drawImage(src, 0, 0, 9, 8);
        const d = g.getImageData(0, 0, 9, 8).data;
        const lum = (x, y) => { const k = (y * 9 + x) * 4; return d[k] * 0.299 + d[k + 1] * 0.587 + d[k + 2] * 0.114; };
        let bits = '';
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += lum(x, y) > lum(x + 1, y) ? '1' : '0';
        const dh = bits.match(/.{4}/g).map(b => parseInt(b, 2).toString(16)).join('');
        const tw = 160, th = Math.max(1, Math.round(160 * h / (w || 1)));
        cv.width = tw; cv.height = Math.min(th, 400);
        cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height);
        const thumb = cv.toDataURL('image/jpeg', 0.7);
        cv.width = cv.height = 0;
        return { dh, thumb, size: `${w}×${h}` };
    } finally {
        try { src.close?.(); } catch { }
        if (url) URL.revokeObjectURL(url);
    }
}

function hamming(a, b) {
    let n = 0;
    for (let k = 0; k < a.length; k++) { let x = parseInt(a[k], 16) ^ parseInt(b[k], 16); while (x) { n += x & 1; x >>= 1; } }
    return n;
}

/** The base of a name: "kita.excited_2" or "kita.excited.2" → "kita.excited". */
const baseName = (n) => String(n).replace(/_\d+$/, '').replace(/\.\d+$/, '');

/**
 * Groups of pictures that are the same. Exact: same link or the same file
 * (byte hash); probable: the pictures look alike (difference hash ≤ 5 bits).
 * `fp(img)` gives { sha, dh } (may be cached on the image).
 */
export async function findDuplicates(images, { fp, scope = 'quick', onProgress, signal } = {}) {
    const live = images.filter(i => !i.dupOf);
    const groups = [];
    const inGroup = new Set();
    // 1. the same link
    const byLink = new Map();
    for (const i of live) { const k = i.orig || i.url; (byLink.get(k) ?? byLink.set(k, []).get(k)).push(i); }
    for (const g of byLink.values()) if (g.length > 1) { groups.push({ kind: 'link', images: g }); g.forEach(i => inGroup.add(i)); }
    // 2. which pictures to fingerprint
    const byChar = new Map();
    for (const i of live) (byChar.get(i.char) ?? byChar.set(i.char, []).get(i.char)).push(i);
    let todo = [];
    if (scope === 'all') todo = live.filter(i => !inGroup.has(i) && (byChar.get(i.char)?.length ?? 0) > 1);
    else {
        const byBase = new Map();
        for (const i of live) { const k = baseName(i.name); (byBase.get(k) ?? byBase.set(k, []).get(k)).push(i); }
        for (const g of byBase.values()) if (g.length > 1) todo.push(...g.filter(i => !inGroup.has(i)));
    }
    // one representative per link is enough
    const seenLink = new Set();
    todo = todo.filter(i => { const k = i.orig || i.url; if (seenLink.has(k)) return false; seenLink.add(k); return true; });
    const prints = new Map();
    let failed = 0;
    for (let k = 0; k < todo.length; k++) {
        if (signal?.aborted) break;
        try { const f = await fp(todo[k]); if (f) prints.set(todo[k], f); } catch { failed++; }
        onProgress?.(k + 1, todo.length);
        await new Promise(r => setTimeout(r, 0));
    }
    // 3. same file / looks the same, within each character
    const fpd = [...prints.keys()];
    const parent = new Map(fpd.map(i => [i, i]));
    const kindOf = new Map();
    const root = (i) => { while (parent.get(i) !== i) i = parent.get(i); return i; };
    for (let a = 0; a < fpd.length; a++) for (let b = a + 1; b < fpd.length; b++) {
        const A = fpd[a], B = fpd[b];
        if (A.char !== B.char) continue;
        const pa = prints.get(A), pb = prints.get(B);
        const same = pa.sha && pa.sha === pb.sha;
        const near = !same && pa.dh && pb.dh && hamming(pa.dh, pb.dh) <= 5;
        if (!same && !near) continue;
        const ra = root(A), rb = root(B);
        if (ra !== rb) parent.set(rb, ra);
        const r = root(A);
        kindOf.set(r, same && kindOf.get(r) !== 'near' ? 'file' : 'near');
    }
    const clusters = new Map();
    for (const i of fpd) { const r = root(i); (clusters.get(r) ?? clusters.set(r, []).get(r)).push(i); }
    for (const [r, g] of clusters) if (g.length > 1) groups.push({ kind: kindOf.get(r) ?? 'near', images: g });
    return { groups, checked: prints.size, failed, stopped: !!signal?.aborted };
}

async function dupesFlow() {
    const c = ctx();
    const list = imageList();
    if (!list?.images?.length) { toast()?.info('Convert the picture lists first.', 'Image tags'); return; }
    const live = list.images.filter(i => !i.dupOf);
    const linkCount = live.filter(i => /^https?:/i.test(i.url)).length;
    const q = document.createElement('div');
    q.className = 'risu-imgtags';
    q.innerHTML = `<h3>Find duplicate pictures</h3><p>Looks for the same picture listed more than once for a character: the same link, the same file, or the same picture saved at another size or quality. You decide for each one.</p>
<label class="checkbox_label"><input type="radio" name="risu-dup-scope" value="quick" checked><span><b>Quick:</b> pictures with the same tags (like <code>kita.excited</code> and <code>kita.excited_2</code>)</span></label>
<label class="checkbox_label"><input type="radio" name="risu-dup-scope" value="all"><span><b>Everything:</b> every picture against the others of its character. Slower: each picture is fetched once${linkCount ? ` (${linkCount} are still links; on a tablet, big pictures take a while)` : ''}.</span></label>
<small>Pictures are fetched one at a time; what's checked is remembered, so a second run is quick.</small>`;
    if (await c.callGenericPopup(q, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Look', cancelButton: 'Cancel' }) !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const scope = q.querySelector('input[name="risu-dup-scope"]:checked')?.value ?? 'quick';
    const ac = new AbortController();
    const t = progressPill('Image tags: looking for duplicates…', { onStop: () => ac.abort(), stopLabel: 'Stop looking (shows what was found)' });
    const thumbs = new Map();
    const fp = async (img) => {
        const local = /^\/user\/files\/risu_([0-9a-f]{24})\./.exec(img.url);
        const cached = img.fp && (img.fp.dh || img.fp.sha) ? img.fp : null;
        if (cached && thumbs.has(img.url)) return cached;
        let bytes = local ? new Uint8Array(await (await fetch(img.url)).arrayBuffer()) : await fetchImage(img.url);
        const sha = local ? local[1] : await hashBytes(bytes);
        let f = { sha };
        try { const p = await pictureFingerprint(bytes); f.dh = p.dh; thumbs.set(img.url, p); } catch { }
        bytes = null;
        img.fp = { sha: f.sha, dh: f.dh };
        return img.fp;
    };
    let res;
    try {
        res = await findDuplicates(list.images, { fp, scope, signal: ac.signal, onProgress: (i, n) => t.set(`Image tags: checking pictures ${i}/${n}`) });
    } finally { t.done(); }
    try { await saveImageList({ ...list }); } catch { } // remember the fingerprints
    if (!res.groups.length) { toast()?.info(`No duplicates found (${res.checked} pictures checked${res.failed ? `, ${res.failed} couldn't be fetched` : ''}).`, 'Image tags'); return; }
    const kindText = { link: 'Same link', file: 'Same file', near: 'Probably the same (looks alike)' };
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    const keepFirst = (g) => [...g.images].sort((a, b) => (/_\d+$/.test(a.name) - /_\d+$/.test(b.name)) || a.name.length - b.name.length)[0];
    box.innerHTML = `<h3>Duplicate pictures</h3><p>${res.groups.length} group${res.groups.length === 1 ? '' : 's'} found${res.stopped ? ' (stopped early)' : ''}. <b>Merge</b> keeps one picture in the list; the other names keep working and show the same picture, so chats that used them aren't broken. Only the “(image tags)” copies change.</p>
${res.groups.map((g, k) => { const keep = keepFirst(g); return `<div class="risu-imgtags-review risu-it-dupe" data-k="${k}">
  <label class="checkbox_label"><input type="checkbox" class="risu-dup-merge" ${g.kind === 'near' ? '' : 'checked'}><b>Merge</b> <small>${kindText[g.kind]}</small></label>
  <div class="risu-it-picgrid">${g.images.map(i => { const th = thumbs.get(i.url); return `<label class="risu-it-pic"><input type="radio" name="risu-dup-keep-${k}" value="${esc(i.name)}" ${i === keep ? 'checked' : ''}>${th ? `<img src="${th.thumb}" alt="">` : ''}<div><b>${esc(i.name)}</b><br><small>${th ? th.size : ''} ${i === keep ? '' : ''}</small></div></label>`; }).join('')}</div>
  <small>The picked one is kept.</small>
</div>`; }).join('')}`;
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Merge the ticked ones', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true });
    const merges = [];
    if (ok === c.POPUP_RESULT.AFFIRMATIVE) {
        res.groups.forEach((g, k) => {
            const row = box.querySelector(`.risu-it-dupe[data-k="${k}"]`);
            if (!row.querySelector('.risu-dup-merge').checked) return;
            const keepName = row.querySelector(`input[name="risu-dup-keep-${k}"]:checked`)?.value;
            const keep = g.images.find(i => i.name === keepName) ?? g.images[0];
            for (const i of g.images) if (i !== keep) merges.push([i, keep]);
        });
    }
    box.replaceChildren(); thumbs.clear();
    if (!merges.length) return;
    for (const [i, keep] of merges) {
        i.dupOf = keep.name;
        i.url = keep.url;
        // other pictures merged into this one follow it
        for (const o of list.images) if (o.dupOf === i.name) { o.dupOf = keep.name; o.url = keep.url; }
    }
    const n = await rebuildCopies(list, new Set(merges.map(([i]) => i)));
    await saveImageList({ ...list });
    toast()?.success(`Merged ${merges.length} duplicate${merges.length === 1 ? '' : 's'}${n ? ` in ${n} entr${n === 1 ? 'y' : 'ies'}` : ''}.`, 'Image tags');
}

/** Writes the converted copies again (without merged duplicates) for the entries holding `changed`. */
async function rebuildCopies(list, changed, only = null) {
    const c = ctx();
    const books = new Map();
    let n = 0;
    for (const x of list.converted ?? []) {
        if (x.uid == null || (only && !only.has(x)) || x.pinned) continue; // fixed by the AI check: left as it is
        if (!books.has(x.book)) books.set(x.book, await c.loadWorldInfo(x.book));
        const data = books.get(x.book);
        const orig = data?.entries?.[x.uid], copy = data?.entries?.[x.copy];
        if (!orig || !copy) continue;
        const plan = replan(x, orig);
        if (!plan) continue;
        const imgs = entryImages(list, x, plan.pics);
        if (changed && !imgs.some(i => i && changed.has(i))) continue;
        // pictures the list doesn't have yet (found by newer detection) get automatic names, unique in the bot
        const others = new Set(list.images.filter(i => !imgs.includes(i)).map(i => i.name));
        const names = plan.pics.map((p, k) => imgs[k]?.name ?? null);
        const fresh = uniqueAcross([plan.pics.map((p, k) => names[k] ?? plan.names[k])], new Set([...others].filter(n => !names.includes(n))))[0];
        plan.pics.forEach((p, k) => { if (!names[k]) names[k] = fresh[k]; });
        const hidden = new Set(imgs.map((i, k) => (i?.dupOf ? k : -1)).filter(k => k >= 0));
        const b = buildEntry(orig.content, plan.pics, names, plan.info, hidden, x.drop);
        copy.content = b.newText;
        b.images.forEach((img, k) => { if (!imgs[k]) list.images.push({ ...img, from: fromKey(x) }); });
        const keep = new Set(imgs.filter(Boolean));
        const key = fromKey(x);
        list.images = list.images.filter(i => i.from !== key || keep.has(i) || !imgs.length || b.images.some(n => n.name === i.name) || list.images.some(o => o.dupOf === i.name));
        x.dirty = true;
        n++;
    }
    for (const [name, data] of books) {
        if (!(list.converted ?? []).some(x => x.book === name && x.dirty)) continue;
        await saveBook(name, data);
        try { c.reloadWorldInfoEditor?.(name); } catch { }
    }
    for (const x of list.converted ?? []) delete x.dirty;
    return n;
}

/* ------------------------------------------------------------------ */
/* Check: is anything missing compared with the originals?             */
/* ------------------------------------------------------------------ */
const pictureLinks = (text) => {
    const out = new Set();
    for (const line of String(text ?? '').split('\n')) for (const u of line.match(ANY_LINK) ?? []) { const v = u.replace(/[.,;:!?]+$/, ''); if (looksLikePicture(v, line)) out.add(v); }
    return out;
};

/**
 * Compares each converted copy with its original: picture links of the
 * original that aren't in the copy's list, links still left in the copy,
 * list lines that don't match the picture list, and entries with pictures
 * that weren't converted at all.
 */
export async function checkConverted(list) {
    const c = ctx();
    const { books, entries } = await loadConverted(list);
    const rows = [];
    for (const e of entries) {
        const key = fromKey(e.x);
        const mine = list.images.filter(i => i.from === key);
        const have = new Set((mine.length ? mine : entryImages(list, e.x, e.plan.pics).filter(Boolean)).map(i => i.orig));
        const missing = [...pictureLinks(e.orig.content)].filter(u => !have.has(u));
        const leftLinks = [...pictureLinks(e.copy.content), ...String(e.copy.content ?? '').split('\n').flatMap(macroLinks)];
        const imgs = entryImages(list, e.x, e.plan.pics);
        const shown = imgs.filter((i, k) => i && !i.dupOf && !e.plan.pics[k]?.inMacro); // macro pictures aren't in the written list
        const expected = shown.length ? listBlock(shown).split('\n').filter(l => l && !/^Example:/.test(l)) : [];
        const copyText = String(e.copy.content ?? '');
        const copyLines = new Set(copyText.split('\n').map(l => l.trim()));
        const offList = expected.filter(l => !copyLines.has(l.trim()));
        // the rest of the original must still be there: its lines, every {{macro}}, every video link
        const inPics = new Set();
        for (const p of e.plan.pics) for (let k = p.start; k <= p.end; k++) inPics.add(k);
        const dropped = new Set((e.x.drop ?? []).map(l => String(l).trim()));
        const lostLines = String(e.orig.content ?? '').split('\n').map((l, k) => (inPics.has(k) ? '' : l.trim())).filter(l => l && !copyLines.has(l) && (!dropped.has(l) || hasMacro(l) || MARKUP_LINE.test(l)));
        const macrosIn = (t) => { const m = new Map(); for (const x of String(t ?? '').match(/\{\{[\s\S]*?\}\}/g) ?? []) m.set(x, (m.get(x) ?? 0) + 1); return m; };
        // macros: the original's, with its picture links as the names they became
        const swapMap = new Map(e.plan.pics.map((p, k) => [p.url, imgs[k]?.name]).filter(([, n]) => n));
        const mo = macrosIn(String(e.orig.content ?? '').split('\n').map(l => (hasMacro(l) ? swapInMacros(l, swapMap) : l)).join('\n')), mc = macrosIn(copyText);
        const lostMacros = [...mo].filter(([x, n]) => (mc.get(x) ?? 0) < n).map(([x]) => x);
        const lostVideos = [...new Set((String(e.orig.content ?? '').match(ANY_LINK) ?? []).filter(u => isVideo(u) || /<\s*(?:video|source|iframe)\b[^>]*$/i.test(String(e.orig.content).slice(0, String(e.orig.content).indexOf(u)).split('\n').pop())))].filter(u => !copyText.includes(u));
        // "[ / Title / ]" left behind with nothing in it (its pictures went into the list)
        const emptyGroups = (copyText.match(/^[ \t]*\[[ \t]*\n(?:[ \t]*[^\n[\]<>{}]{0,80}\n){0,40}[ \t]*[\][][ \t]*$/gm) ?? []).filter(g => !/https?:\/\//.test(g)).concat(copyText.match(/^[ \t]*\[[^\n[\]<>{}]{0,80}\][ \t]*$/gm) ?? []);
        // would the current version write it differently (better detection since)?
        let differs = false;
        if (!e.x.pinned) {
            const names = e.plan.pics.map((p, k) => imgs[k]?.name ?? e.plan.names[k]);
            const hidden = new Set(imgs.map((i, k) => (i?.dupOf ? k : -1)).filter(k => k >= 0));
            differs = buildEntry(e.orig.content, e.plan.pics, names, e.plan.info, hidden, e.x.drop).newText.trim() !== copyText.trim();
        }
        if (missing.length || leftLinks.length || offList.length || lostLines.length || lostMacros.length || lostVideos.length || differs || emptyGroups.length) rows.push({ e, missing, leftLinks, offList, lostLines, lostMacros, lostVideos, differs, emptyGroups, pics: e.plan.pics.length, listed: shown.length });
    }
    // entries with pictures that weren't converted
    const done = new Set((list.converted ?? []).map(x => `${x.book}#${x.uid}`));
    const notConverted = [];
    for (const [name, data] of books) {
        for (const [uid, en] of Object.entries(data?.entries ?? {})) {
            if (en?.disable || done.has(`${name}#${uid}`) || (list.converted ?? []).some(x => x.book === name && String(x.copy) === String(uid))) continue;
            const n = pictureLinks(en.content).size;
            if (n >= 2) notConverted.push({ book: name, uid, comment: en.comment ?? '', n, hash: textHash(en.content) });
        }
    }
    void c;
    return { checked: entries.length, rows, notConverted };
}

/** "Fine as it is": remembered for this original and this copy; any change to either asks again. */
const okSig = (e) => `${textHash(e.orig?.content)}:${textHash(e.copy?.content)}`;

async function verifyFlow(showAll = false) {
    const c = ctx();
    const list = imageList();
    if (!list?.converted?.length) { toast()?.info('Convert the picture lists first.', 'Image tags'); return; }
    const t = progressPill('Image tags: comparing with the originals…');
    let r;
    try { r = await checkConverted(list); } finally { t.done(); }
    list.leaveAlone ??= {};
    const fine = (x) => x.e.x.ok && x.e.x.ok === okSig(x.e);
    const left = (n) => list.leaveAlone[`${n.book}#${n.uid}`] === n.hash;
    const rows = showAll ? r.rows : r.rows.filter(x => !fine(x));
    const notConv = showAll ? r.notConverted : r.notConverted.filter(n => !left(n));
    const hiddenCount = (r.rows.length - rows.length) + (r.notConverted.length - notConv.length);
    const canRebuild = (x) => !x.e.x.pinned && (x.missing.length || x.offList.length || x.lostLines.length || x.lostMacros.length || x.lostVideos.length || x.differs);
    const short = (u) => esc(u.length > 70 ? `…${u.slice(-60)}` : u);
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    box.innerHTML = `<h3>Check against the originals</h3>
<p>${r.checked} converted entr${r.checked === 1 ? 'y' : 'ies'} compared with ${r.checked === 1 ? 'its original' : 'their originals'}.${!rows.length && !notConv.length ? ' <b>Nothing to look at.</b>' : ''}${hiddenCount ? ` ${hiddenCount} you marked fine before ${hiddenCount === 1 ? 'is' : 'are'} not shown${showAll ? '' : ' <span class="menu_button risu-vf-all" style="display:inline-block;padding:1px 8px">Show them too</span>'}.` : ''}</p>
${rows.length ? `<p><small>For each entry: <b>Rebuild</b> makes it again from its original (your names stay), or <b>Fine as it is</b> stops asking about it until the original or the copy changes. Untick both to decide later.</small></p>
<div class="risu-imgtags-bar"><span class="menu_button risu-vf-allfine">All fine as they are</span><span class="menu_button risu-vf-allre">Rebuild all</span></div>` : ''}
${rows.map((x, k) => `<div class="risu-imgtags-review" data-k="${k}"><b>${esc(x.e.copy.comment || 'entry')}</b> <small>${x.listed} of the original's pictures listed${x.e.x.pinned ? ' · fixed by the AI check' : ''}${fine(x) ? ' · marked fine before' : ''}</small>
${x.missing.length ? `<p class="risu-imgtags-err">${x.missing.length} picture link${x.missing.length === 1 ? '' : 's'} of the original ${x.missing.length === 1 ? 'is' : 'are'} not in the list:</p><ul>${x.missing.slice(0, 12).map(u => `<li><code>${short(u)}</code></li>`).join('')}${x.missing.length > 12 ? `<li>… and ${x.missing.length - 12} more</li>` : ''}</ul>` : ''}
${x.leftLinks.length ? `<p>${x.leftLinks.length} picture link${x.leftLinks.length === 1 ? ' is' : 's are'} still in the converted entry as ${x.leftLinks.length === 1 ? 'a link' : 'links'}.</p>` : ''}
${x.lostMacros.length ? `<p class="risu-imgtags-err">${x.lostMacros.length} macro${x.lostMacros.length === 1 ? '' : 's'} of the original ${x.lostMacros.length === 1 ? 'is' : 'are'} missing or changed: <code>${esc(x.lostMacros.slice(0, 4).map(m => (m.length > 60 ? `${m.slice(0, 57)}…}}` : m)).join(' · '))}</code></p>` : ''}
${x.lostVideos.length ? `<p class="risu-imgtags-err">${x.lostVideos.length} video link${x.lostVideos.length === 1 ? '' : 's'} of the original ${x.lostVideos.length === 1 ? 'is' : 'are'} missing (videos are now always left as they are).</p>` : ''}
${x.lostLines.length ? `<p class="risu-imgtags-err">${x.lostLines.length} line${x.lostLines.length === 1 ? '' : 's'} of the original ${x.lostLines.length === 1 ? 'is' : 'are'} missing:</p><ul>${x.lostLines.slice(0, 6).map(l => `<li><code>${esc(l.length > 120 ? `${l.slice(0, 117)}…` : l)}</code></li>`).join('')}${x.lostLines.length > 6 ? `<li>… and ${x.lostLines.length - 6} more</li>` : ''}</ul>` : ''}
${x.differs && !x.missing.length && !x.lostLines.length && !x.lostMacros.length && !x.lostVideos.length && !x.offList.length ? '<p>The current version converts it a little differently (better detection since it was converted).</p>' : ''}
${x.offList.length ? `<p>${x.offList.length} line${x.offList.length === 1 ? '' : 's'} of the picture list ${x.offList.length === 1 ? 'is' : 'are'} not in the entry (edited by hand, or an older version): <code>${esc(x.offList.slice(0, 3).join(' · '))}</code></p>` : ''}
${x.emptyGroups?.length ? `<p class="risu-imgtags-err">${x.emptyGroups.length} empty group${x.emptyGroups.length === 1 ? '' : 's'} left over (brackets around nothing): <code>${esc(x.emptyGroups.slice(0, 3).map(g => g.replace(/\s+/g, ' ').trim()).join(' · '))}</code>. <b>Check with the AI</b> removes ${x.emptyGroups.length === 1 ? 'it' : 'them'} and puts the group's name into its pictures' names.</p>` : ''}
<div class="risu-vf-choice">${canRebuild(x) ? `<label class="checkbox_label"><input type="checkbox" class="risu-vf-re" ${fine(x) ? '' : 'checked'}><span>Rebuild</span></label>` : (x.e.x.pinned ? '<small>Fixed by the AI check: not rebuilt (use Check with the AI on it).</small>' : '')}
<label class="checkbox_label"><input type="checkbox" class="risu-vf-ok" ${fine(x) ? 'checked' : ''}><span>Fine as it is</span></label></div>
</div>`).join('')}
${notConv.length ? `<div class="risu-imgtags-review"><b>Not converted</b> <small>switched-on entries with picture links (“Look for more lists” converts them)</small>${notConv.slice(0, 60).map((n, i) => `<label class="checkbox_label risu-vf-nc" data-i="${i}"><input type="checkbox" ${left(n) ? 'checked' : ''}><span>${esc(n.comment || '(no name)')} <small>(${n.n} links)</small> · leave it unconverted</span></label>`).join('')}${notConv.length > 60 ? `<small>… and ${notConv.length - 60} more</small>` : ''}</div>` : ''}
<p><small><b>Rebuild</b>: everything that isn't a picture comes back exactly as in the original (macros, videos, instructions), the names you have stay, missing pictures are added with automatic names (Review converted entries can rename them). Clean-ups stay, except for macros and markup.</small></p>`;
    // "fine" and "rebuild" exclude each other
    box.querySelectorAll('.risu-imgtags-review[data-k]').forEach(row => {
        const re = row.querySelector('.risu-vf-re'), ok = row.querySelector('.risu-vf-ok');
        re?.addEventListener('change', () => { if (re.checked) ok.checked = false; });
        ok.addEventListener('change', () => { if (ok.checked && re) re.checked = false; });
    });
    box.querySelector('.risu-vf-allfine')?.addEventListener('click', () => box.querySelectorAll('.risu-imgtags-review[data-k]').forEach(row => { row.querySelector('.risu-vf-ok').checked = true; const re = row.querySelector('.risu-vf-re'); if (re) re.checked = false; }));
    box.querySelector('.risu-vf-allre')?.addEventListener('click', () => box.querySelectorAll('.risu-imgtags-review[data-k]').forEach(row => { const re = row.querySelector('.risu-vf-re'); if (re) { re.checked = true; row.querySelector('.risu-vf-ok').checked = false; } }));
    let again = false;
    box.querySelector('.risu-vf-all')?.addEventListener('click', () => { again = true; box.closest('dialog')?.querySelector('.popup-button-cancel, .popup-button-ok')?.click(); });
    const anything = rows.length || notConv.length;
    const res = await c.callGenericPopup(box, anything ? c.POPUP_TYPE.CONFIRM : c.POPUP_TYPE.TEXT, '', anything ? { okButton: 'Apply', cancelButton: 'Close', wide: true, allowVerticalScrolling: true } : { okButton: 'Close', wide: true, allowVerticalScrolling: true });
    if (again) { box.replaceChildren(); return verifyFlow(true); }
    if (!anything || res !== c.POPUP_RESULT.AFFIRMATIVE) { box.replaceChildren(); return; }
    const toRebuild = [];
    let marked = 0;
    rows.forEach((x, k) => {
        const row = box.querySelector(`.risu-imgtags-review[data-k="${k}"]`);
        if (row.querySelector('.risu-vf-re')?.checked) toRebuild.push(x);
        if (row.querySelector('.risu-vf-ok').checked) { if (x.e.x.ok !== okSig(x.e)) marked++; x.e.x.ok = okSig(x.e); }
        else delete x.e.x.ok;
    });
    notConv.slice(0, 60).forEach((n, i) => { const key = `${n.book}#${n.uid}`; if (box.querySelector(`.risu-vf-nc[data-i="${i}"] input`)?.checked) list.leaveAlone[key] = n.hash; else delete list.leaveAlone[key]; });
    box.replaceChildren();
    const t2 = progressPill('Image tags: saving…');
    let n = 0, added = 0;
    try {
        if (toRebuild.length) {
            markStep('rebuilding entries (Check against the originals)');
            const before = list.images.length;
            n = await rebuildCopies(list, null, new Set(toRebuild.map(x => x.e.x)));
            added = list.images.length - before;
        }
        markStep('saving the picture list (Check against the originals)');
        await saveImageList({ ...list });
    } finally { t2.done(); markStep(null); }
    lookupCache = null;
    toast()?.success(`${n ? `Rebuilt ${n} entr${n === 1 ? 'y' : 'ies'}${added ? `; ${added} picture${added === 1 ? '' : 's'} added` : ''}. ` : ''}${marked ? `${marked} marked fine.` : ''}`.trim() || 'Saved.', 'Image tags');
}

/* ------------------------------------------------------------------ */
/* Check with the AI: original vs converted, entry by entry            */
/* ------------------------------------------------------------------ */
const AICHECK_SYSTEM = `You check converted lorebook entries of a roleplay bot against their originals.
In the conversion, picture links were replaced by a short image list: a header like "Kita's images (kita.TAGS):" (or a longer one), then one name per line without the character prefix ("happy", "shy.bedroom", "dancing.1-4" = dancing.1 … dancing.4 in order), optionally followed by " — a note on when to use it", and maybe an "Example: <img src=…>" line. The bot shows a picture when the AI writes <img src="kita.happy">. PICTURES lists each name with the link it stands for.
That replacement is expected. Find anything ELSE that differs from the original and matters:
- text, instructions or notes that were lost or moved away from what they belong to (e.g. when to use a certain picture or video);
- {{macros}}, XML/HTML tags or other structure that is missing, changed or broken, or pictures moved out of the block (like {{#if}} … {{/if}}) they were in;
- video links or other non-picture links that were removed or turned into pictures (they must stay exactly as in the original);
- pictures of the original that are missing from the list;
- names that don't fit their picture (compare with the Tags lines, labels and notes of the original): they must describe the picture well enough to pick it from the story;
- leftovers of the old list: brackets, separators, group titles or old picture labels that now wrap nothing because their pictures went into the list, e.g. "[" / "Beach Series" / "Part 2" / "Part 3" / "]" with no link between them. Remove such a leftover, and put the group's title into the names of the pictures that were in it (for "Beach Series" with "Base Image", "Part 2", "Part 3": kita.beach_series.part.1, kita.beach_series.part.2, kita.beach_series.part.3, listed as beach_series.part.1-3), using "rename".
If the entry is fine, say so. Otherwise write the whole corrected converted entry: keep the image-list format, keep every name that is fine, restore everything else exactly as in the original. A name you change goes in "rename"; a picture that was missing goes in "add" with its link (and its name in the list).
Reply with JSON only: {"entries": {"E1": {"ok": true}, "E2": {"issues": ["short description", "…"], "text": "the whole corrected entry", "rename": {"kita.old": "kita.new"}, "add": [{"name": "kita.new_picture", "link": "https://…"}]}}}`;

/** Renames a picture inside an entry's text: its list line, and any <img src="…">. */
function renameInText(text, oldName, newName) {
    const oc = oldName.split('.')[0], nc = newName.split('.')[0];
    const oldRest = oldName.slice(oc.length + 1), newRest = newName.slice(nc.length + 1);
    const esc2 = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return String(text)
        .replace(MACRO, (seg) => seg.split(/(::)/).map(p => (p.trim() === oldName ? p.replace(oldName, newName) : p.replace(new RegExp(`^(\\{\\{[^:]*:)?${esc2(oldName)}(\\}\\})?$`), (m, a = '', b = '') => `${a}${newName}${b}`))).join(''))
        .replace(new RegExp(`(<img[^>]*src=["']?)${esc2(oldName)}(?=["'\\s>])`, 'g'), `$1${newName}`)
        .replace(new RegExp(`^(\\s*)${esc2(oldRest)}(\\s+—\\s.*)?$`, 'gm'), (m, sp, note) => `${sp}${newRest}${note ?? ''}`);
}

async function aiCheckFlow() {
    const c = ctx();
    const list = imageList();
    if (!list?.converted?.length) { toast()?.info('Convert the picture lists first.', 'Image tags'); return; }
    const t0 = progressPill('Image tags: loading the converted entries…');
    let loaded, auto;
    try { loaded = await loadConverted(list); auto = await checkConverted(list); } finally { t0.done(); }
    const { books, entries } = loaded;
    if (!entries.length) { toast()?.info('The converted entries couldn\'t be matched to their originals.', 'Image tags'); return; }
    const flagged = new Set(auto.rows.map(r => r.e.x));
    const st = getSettings();
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    box.innerHTML = `<h3>Check with the AI</h3><p>The AI reads each converted entry next to its original and looks for anything lost, broken or misnamed: instructions, macros, markup, videos, missing pictures, names that don't fit. You see what it found and its fix for each entry before anything is saved.</p>
<div class="risu-imgtags-bar"><input type="search" class="text_pole risu-ac-filter" placeholder="Search…">
  <div class="menu_button risu-ac-all">Select shown</div><div class="menu_button risu-ac-none">Clear shown</div></div>
<label class="checkbox_label"><input type="checkbox" class="risu-ac-flag"><span>Only entries the automatic check flagged (${flagged.size})</span></label>
<div class="risu-ac-count"><small></small></div>
<div class="risu-it-list risu-ac-list">${entries.map((e, k) => `<label class="checkbox_label risu-it-row" data-k="${k}" data-find="${esc(`${e.copy.comment ?? ''}`.toLowerCase())}"><input type="checkbox"><span>${esc(e.orig.comment || '(no name)')}</span><small>${e.plan.pics.length} pictures${flagged.has(e.x) ? ' · flagged' : ''}${e.x.pinned ? ' · fixed by the AI check before' : ''}</small></label>`).join('')}</div>
<label><input type="number" class="text_pole risu-ac-per" min="1" max="20" step="1" value="${Math.min(20, Math.max(1, Math.round(Number(st.imageTagsCheckPer) || 2)))}" style="width:5em"> entries per request <small>(the AI writes whole entries back, so keep this small)</small></label>
<label>In batches of: <select class="text_pole risu-ac-batch">${[[10, '10 entries'], [25, '25 entries'], [50, '50 entries'], [0, 'everything at once']].map(([n, t]) => `<option value="${n}" ${n === 25 ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
<label>Anything it should look out for (optional):<textarea class="text_pole risu-ac-wish" rows="2" placeholder="e.g. the videos have instructions under them; every CG has a scene name">${esc(st.imageTagsCheckWish ?? '')}</textarea></label>`;
    const rows = [...box.querySelectorAll('.risu-ac-list .risu-it-row')];
    const countEl = box.querySelector('.risu-ac-count small');
    const recount = () => { countEl.textContent = `${rows.filter(r => r.querySelector('input').checked).length} chosen`; };
    const filter = () => {
        const q = box.querySelector('.risu-ac-filter').value.trim().toLowerCase(), only = box.querySelector('.risu-ac-flag').checked;
        rows.forEach(r => { const e = entries[Number(r.dataset.k)]; r.style.display = (!q || r.dataset.find.includes(q)) && (!only || flagged.has(e.x)) ? '' : 'none'; });
    };
    rows.forEach(r => r.querySelector('input').addEventListener('change', recount));
    box.querySelector('.risu-ac-filter').addEventListener('input', filter);
    box.querySelector('.risu-ac-flag').addEventListener('change', filter);
    const setShown = (on) => { rows.forEach(r => { if (r.style.display !== 'none') r.querySelector('input').checked = on; }); recount(); };
    box.querySelector('.risu-ac-all').addEventListener('click', () => setShown(true));
    box.querySelector('.risu-ac-none').addEventListener('click', () => setShown(false));
    recount();
    if (await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Check', cancelButton: 'Cancel', wide: true, allowVerticalScrolling: true }) !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const chosen = rows.filter(r => r.querySelector('input').checked).map(r => entries[Number(r.dataset.k)]);
    if (!chosen.length) return;
    const per = Math.min(20, Math.max(1, Math.round(Number(box.querySelector('.risu-ac-per').value) || 2)));
    const batch = Number(box.querySelector('.risu-ac-batch').value);
    st.imageTagsCheckPer = per;
    st.imageTagsCheckWish = box.querySelector('.risu-ac-wish').value.trim();
    try { (await import('./settings.js')).saveSettings(); } catch { }
    const wish = st.imageTagsCheckWish;
    const step = batch > 0 ? batch : chosen.length;
    const parts = [];
    for (let k = 0; k < chosen.length; k += step) parts.push(chosen.slice(k, k + step));
    let fixedCount = 0, okCount = 0;
    try {
        for (let n = 0; n < parts.length; n++) {
            const of = parts.length > 1 ? ` (batch ${n + 1} of ${parts.length})` : '';
            markStep(`the AI was checking entries${of}`);
            const found = await aiCheckPart(parts[n], list, { per, wish, label: of });
            if (!found) break;
            okCount += found.ok;
            if (!found.fixes.length) continue;
            markStep(`the AI check's results were open${of}`);
            const use = await confirmFixes(found.fixes, of, n + 1 < parts.length);
            if (!use) break;
            if (!use.length) continue;
            markStep(`saving the fixes${of}`);
            await saveFixes(use, books, list);
            fixedCount += use.length;
        }
    } finally { markStep(null); }
    toast()?.success(`AI check: ${fixedCount} entr${fixedCount === 1 ? 'y' : 'ies'} fixed, ${okCount} found fine.`, 'Image tags');
}

/** Asks the AI about some entries. Returns { fixes: [{ e, issues, text, rename, add }], ok } or null if stopped. */
async function aiCheckPart(part, list, { per, wish, label }) {
    const ac = new AbortController();
    const t = progressPill(`Image tags: the AI is checking${label}…`, { onStop: () => ac.abort(), stopLabel: 'Stop (keeps what\'s checked)' });
    const st = getSettings();
    const opts = { maxTokens: Number(st.assistantMaxTokens) || 8000, signal: ac.signal };
    const sys = wish ? `${AICHECK_SYSTEM}\n\nTHE USER SAYS (keep it in mind): ${wish}` : AICHECK_SYSTEM;
    const groups = [];
    for (let k = 0; k < part.length; k += per) groups.push(part.slice(k, k + per));
    const fixes = [];
    let ok = 0, done = 0, next = 0;
    const par = [1, 2, 3, 4].includes(Number(st.imageTagsAtOnce)) ? Number(st.imageTagsAtOnce) : 3;
    const worker = async () => {
        while (next < groups.length && !ac.signal.aborted) {
            const g = groups[next++];
            const text = g.map((e, k) => {
                const imgs = entryImages(list, e.x, e.plan.pics);
                const pics = e.plan.pics.map((p, i) => `${imgs[i]?.name ?? '(none)'} = ${p.url}${imgs[i]?.dupOf ? ` (merged into ${imgs[i].dupOf})` : ''}`).join('\n');
                return `E${k + 1}: "${e.orig.comment || 'entry'}"\nORIGINAL:\n${e.orig.content ?? ''}\n\nCONVERTED:\n${e.copy.content ?? ''}\n\nPICTURES:\n${pics}`;
            }).join('\n\n=====\n\n');
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    const reply = String(await sendRisuRequest([{ role: 'system', content: sys }, { role: 'user', content: text }], 'assistant', opts) ?? '');
                    const j = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1));
                    g.forEach((e, k) => {
                        const r = j.entries?.[`E${k + 1}`];
                        if (!r || r.ok || !String(r.text ?? '').trim()) { if (r) ok++; return; }
                        fixes.push({ e, issues: (Array.isArray(r.issues) ? r.issues : []).map(String), text: String(r.text).trim(), rename: r.rename && typeof r.rename === 'object' ? r.rename : {}, add: Array.isArray(r.add) ? r.add.filter(a => a?.name && /^https?:/.test(a?.link ?? '')) : [] });
                    });
                    break;
                } catch (err) { if (ac.signal.aborted) break; }
            }
            done += g.length;
            t.set(`Image tags: the AI is checking${label} ${done}/${part.length}`);
        }
    };
    try { await Promise.all(Array.from({ length: Math.max(1, Math.min(par, groups.length)) }, worker)); } finally { t.done(); }
    return { fixes, ok };
}

/** Shows the AI's fixes; returns the ones to use ([] = none in this batch), or null to stop. */
async function confirmFixes(fixes, of, more) {
    const c = ctx();
    const macros = (t) => (String(t ?? '').match(/\{\{[\s\S]*?\}\}/g) ?? []).sort().join('\n');
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    box.innerHTML = `<h3>AI check${esc(of)}</h3><p>${fixes.length} entr${fixes.length === 1 ? 'y needs' : 'ies need'} a fix. Untick what you don't want; you can edit a fix before saving. Fixed entries are marked, so later automatic rebuilds leave them as they are.</p>
${fixes.map((f, k) => {
        const warn = [];
        if (macros(f.text) !== macros(f.e.orig.content)) warn.push('its macros differ from the original’s');
        const links = [...pictureLinks(f.e.orig.content)].filter(u => f.text.includes(u));
        if (links.length) warn.push(`${links.length} picture link${links.length === 1 ? ' is' : 's are'} still in it`);
        return `<div class="risu-imgtags-review" data-k="${k}"><label class="checkbox_label"><input type="checkbox" class="risu-ac-use" checked><b>${esc(f.e.orig.comment || 'entry')}</b></label>
<ul>${f.issues.map(i => `<li>${esc(i)}</li>`).join('')}${Object.keys(f.rename).length ? `<li>renames: ${esc(Object.entries(f.rename).map(([a, b]) => `${a} → ${b}`).join(', '))}</li>` : ''}${f.add.length ? `<li>adds: ${esc(f.add.map(a => a.name).join(', '))}</li>` : ''}</ul>
${warn.length ? `<p class="risu-imgtags-err">Careful: ${esc(warn.join('; '))}.</p>` : ''}
<div class="risu-imgtags-cmp"><div><b>Converted now</b><pre>${esc(f.e.copy.content ?? '')}</pre></div><div><b>The AI's fix</b> <small>(you can edit it)</small><textarea class="text_pole risu-ac-text" rows="12">${esc(f.text)}</textarea></div></div>
<details><summary>Original</summary><pre>${esc(f.e.orig.content ?? '')}</pre></details></div>`;
    }).join('')}`;
    const r = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Save the ticked fixes', cancelButton: more ? 'Stop' : 'Cancel', wide: true, large: true, allowVerticalScrolling: true });
    if (r !== c.POPUP_RESULT.AFFIRMATIVE) { box.replaceChildren(); return null; }
    const use = fixes.filter((f, k) => { const row = box.querySelector(`.risu-imgtags-review[data-k="${k}"]`); f.text = row.querySelector('.risu-ac-text').value.trim(); return row.querySelector('.risu-ac-use').checked && f.text; });
    box.replaceChildren();
    return use;
}

async function saveFixes(use, books, list) {
    const c = ctx();
    for (const f of use) {
        const key = fromKey(f.e.x);
        let text = f.text;
        // renames: the picture list follows (and merged duplicates point to the new name)
        for (const [from, to] of Object.entries(f.rename)) {
            const img = list.images.find(i => i.name === from && i.from === key) ?? list.images.find(i => i.name === from);
            if (!img || !/^[^.\s]+\.\S+$/.test(String(to))) continue;
            const taken = new Set(list.images.filter(i => i !== img).map(i => i.name));
            const name = uniqueAcross([[String(to)]], taken)[0][0];
            if (name !== to) text = renameInText(text, String(to), name);
            for (const o of list.images) if (o.dupOf === img.name) o.dupOf = name;
            img.name = name; img.char = name.split('.')[0];
            img.tags = name.split('.').slice(1).flatMap(t => [t, ...t.split(/[_-]/)]).filter(Boolean);
        }
        for (const a of f.add) {
            if (list.images.some(i => i.from === key && i.orig === a.link)) continue;
            const name = String(a.name);
            list.images.push({ name, char: name.split('.')[0], label: name.split('.')[0], tags: name.split('.').slice(1).flatMap(t => [t, ...t.split(/[_-]/)]).filter(Boolean), url: a.link, orig: a.link, from: key });
        }
        books.get(f.e.x.book).entries[f.e.x.copy].content = text;
        f.e.copy.content = text;
        f.e.x.pinned = true; // rebuilds leave it as it is now
        f.e.x.ok = okSig(f.e); // you confirmed it: the check doesn't ask again
    }
    for (const [name, data] of books) {
        if (!use.some(f => f.e.x.book === name)) continue;
        await saveBook(name, data);
        try { c.reloadWorldInfoEditor?.(name); } catch { }
    }
    await saveImageList({ ...list });
    lookupCache = null;
}

/* ------------------------------------------------------------------ */
/* The picture list: every name, its link, and a preview               */
/* ------------------------------------------------------------------ */
/** "Kita . Happy Beach" → "kita.happy_beach": the same shape as the names the conversion makes. */
export function cleanPictureName(raw) {
    const parts = String(raw ?? '').split('.').map(x => slugTag(x)).filter(Boolean);
    return parts.length >= 2 ? parts.join('.') : null;
}

/**
 * Renames one picture: the picture list, merged duplicates pointing to it,
 * and the converted entry it's in (rebuilt from its original, or for an
 * entry fixed by the AI check, the name swapped in its text). The old name
 * keeps showing the picture. Returns the new name.
 */
export async function renamePicture(img, raw) {
    const c = ctx();
    const list = imageList();
    if (!list) throw new Error('No picture list.');
    const name = cleanPictureName(raw);
    if (!name) throw new Error('A name is the character, a dot, then the tags: kita.happy_beach');
    if (name === img.name) return name;
    if (list.images.some(i => i !== img && (i.name === name))) throw new Error(`“${name}” is already the name of another picture.`);
    const old = img.name;
    img.was = [...new Set([...(img.was ?? []), old])].filter(w => w !== name);
    img.name = name;
    img.char = name.split('.')[0];
    img.tags = name.split('.').slice(1).flatMap(t => [t, ...t.split(/[_-]/)]).filter(Boolean);
    for (const o of list.images) if (o.dupOf === old) o.dupOf = name;
    // the converted entry it's in
    const x = (list.converted ?? []).find(r => img.from && fromKey(r) === img.from);
    if (x && x.pinned) {
        const data = await c.loadWorldInfo(x.book);
        const entry = data?.entries?.[x.copy];
        if (entry) { entry.content = renameInText(entry.content ?? '', old, name); await saveBook(x.book, data); try { c.reloadWorldInfoEditor?.(x.book); } catch { } }
    } else if (x) await rebuildCopies(list, null, new Set([x]));
    else {
        // older lists don't say which entry a picture came from: swap it in every converted copy that has it
        const books = new Map();
        for (const r of list.converted ?? []) {
            if (!books.has(r.book)) books.set(r.book, await c.loadWorldInfo(r.book));
            const entry = books.get(r.book)?.entries?.[r.copy];
            if (!entry) continue;
            const t = renameInText(entry.content ?? '', old, name);
            if (t !== entry.content) { entry.content = t; books.get(r.book).__touched = true; }
        }
        for (const [b, d] of books) if (d?.__touched) { delete d.__touched; await saveBook(b, d); }
    }
    await saveImageList({ ...list });
    lookupCache = null;
    return name;
}

async function browseFlow() {
    const c = ctx();
    const list = imageList();
    if (!list?.images?.length) { toast()?.info('No picture list yet: convert the picture lists first.', 'Image tags'); return; }
    const all = [...list.images].sort((a, b) => a.char.localeCompare(b.char) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    box.innerHTML = `<h3>Picture names and links</h3><p>${all.length} picture name${all.length === 1 ? '' : 's'} of this bot, with the link each one shows. <b>Preview</b> loads that picture (big pictures take a moment).</p>
<div class="risu-imgtags-bar"><input type="search" class="text_pole risu-pl-filter" placeholder="Search names, tags or links…"></div>
<label class="checkbox_label"><input type="checkbox" class="risu-pl-thumbs" ${getSettings().imageTagsPreviews === false ? '' : 'checked'}><span>Show previews (only the ones on screen are loaded; tap a preview to make it bigger)</span></label>
<div class="risu-pl-count"><small></small></div>
<div class="risu-pl-list"></div>`;
    const listEl = box.querySelector('.risu-pl-list');
    const countEl = box.querySelector('.risu-pl-count small');
    const thumbs = () => box.querySelector('.risu-pl-thumbs').checked;
    const row = (i) => {
        const k = all.indexOf(i);
        const local = !/^https?:/i.test(i.url);
        const th = thumbs();
        return `<div class="risu-pl-row${th ? ' has-thumb' : ''}" data-k="${k}">
  ${th ? `<img class="risu-pl-thumb" data-src="${esc(i.url)}" referrerpolicy="no-referrer" decoding="async" alt="">` : ''}
  <div class="risu-pl-body">
  <div class="risu-pl-head"><code class="risu-pl-name">${esc(i.name)}</code>${i.dupOf ? ` <small>(same picture as <code class="risu-pl-name">${esc(i.dupOf)}</code>)</small>` : ''}${i.note ? ` <small>— ${esc(i.note)}</small>` : ''}
    <span class="risu-pl-btns"><span class="menu_button risu-pl-ren" title="Change this picture's name (tags)">Rename</span>${th ? '' : '<span class="menu_button risu-pl-peek">Preview</span>'}<span class="menu_button risu-pl-copy" title="Copy the link">Copy</span></span></div>
  <div class="risu-pl-edit" style="display:none"><input type="text" class="text_pole risu-pl-newname" spellcheck="false" autocapitalize="off"><span class="menu_button risu-pl-save">Save</span><span class="menu_button risu-pl-cancel">Cancel</span><div class="risu-pl-msg"><small></small></div></div>${(i.was ?? []).length ? `<div><small>was: ${esc(i.was.join(', '))} (still works in older messages)</small></div>` : ''}
  <div class="risu-pl-link">${local ? `<small>on your server:</small> <a href="${esc(i.url)}" target="_blank" rel="noopener">${esc(i.url)}</a>${i.orig && i.orig !== i.url ? `<br><small>original link:</small> <a href="${esc(i.orig)}" target="_blank" rel="noopener noreferrer">${esc(i.orig)}</a>` : ''}` : `<a href="${esc(i.url)}" target="_blank" rel="noopener noreferrer">${esc(i.url)}</a>`}</div>
  <div class="risu-pl-prev" style="display:none"></div>
  </div>
</div>`;
    };
    // previews load while on screen (or near it) and are let go when scrolled far away
    const io = typeof IntersectionObserver === 'function' ? new IntersectionObserver((es) => {
        for (const e of es) {
            const img = e.target;
            if (e.isIntersecting) { if (!img.getAttribute('src')) img.src = img.dataset.src; }
            else if (img.getAttribute('src') && !img.classList.contains('big')) img.removeAttribute('src');
        }
    }, { root: listEl, rootMargin: '400px 0px' }) : null;
    const watchThumbs = (scope) => scope.querySelectorAll('.risu-pl-thumb').forEach(img => {
        img.addEventListener('click', () => img.classList.toggle('big'));
        if (io) io.observe(img); else img.src = img.dataset.src;
    });
    let shown = [], limit = 200;
    const bind = (scope) => {
        watchThumbs(scope);
        scope.querySelectorAll('.risu-pl-ren').forEach(b => b.addEventListener('click', () => {
            const r = b.closest('.risu-pl-row'), ed = r.querySelector('.risu-pl-edit'), inp = r.querySelector('.risu-pl-newname');
            inp.value = all[Number(r.dataset.k)].name;
            ed.style.display = ed.style.display === 'none' ? '' : 'none';
            if (ed.style.display === '') inp.focus();
        }));
        scope.querySelectorAll('.risu-pl-cancel').forEach(b => b.addEventListener('click', () => { b.closest('.risu-pl-edit').style.display = 'none'; }));
        scope.querySelectorAll('.risu-pl-save').forEach(b => b.addEventListener('click', async () => {
            const r = b.closest('.risu-pl-row'), i = all[Number(r.dataset.k)];
            const msg = r.querySelector('.risu-pl-msg small');
            if (b.classList.contains('disabled')) return;
            b.classList.add('disabled'); msg.textContent = 'Saving…';
            try {
                const name = await renamePicture(i, r.querySelector('.risu-pl-newname').value);
                r.querySelector('.risu-pl-name').textContent = name;
                r.querySelector('.risu-pl-edit').style.display = 'none';
                msg.textContent = '';
                toast()?.success(`Renamed to ${name}. The old name still works in older messages.`, 'Image tags');
            } catch (e) { msg.textContent = e?.message ?? String(e); }
            finally { b.classList.remove('disabled'); }
        }));
        scope.querySelectorAll('.risu-pl-newname').forEach(inp => inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.closest('.risu-pl-edit').querySelector('.risu-pl-save').click(); } }));
        scope.querySelectorAll('.risu-pl-peek').forEach(b => b.addEventListener('click', () => {
            const r = b.closest('.risu-pl-row'), pv = r.querySelector('.risu-pl-prev'), i = all[Number(r.dataset.k)];
            if (pv.style.display === 'none') { pv.innerHTML = `<img src="${esc(i.url)}" referrerpolicy="no-referrer" decoding="async" alt="${esc(i.name)}">`; pv.style.display = ''; b.textContent = 'Hide'; }
            else { pv.querySelector('img')?.removeAttribute('src'); pv.innerHTML = ''; pv.style.display = 'none'; b.textContent = 'Preview'; }
        }));
        scope.querySelectorAll('.risu-pl-copy').forEach(b => b.addEventListener('click', async () => {
            const i = all[Number(b.closest('.risu-pl-row').dataset.k)];
            try { await navigator.clipboard.writeText(i.orig || i.url); b.textContent = 'Copied'; } catch { b.textContent = 'Couldn\'t copy'; }
            setTimeout(() => { b.textContent = 'Copy'; }, 1500);
        }));
    };
    const more = () => {
        listEl.querySelector('.risu-it-mmore')?.remove();
        const left = shown.length - limit;
        if (left <= 0) return;
        const w = document.createElement('div');
        w.className = 'risu-it-mmore';
        w.innerHTML = `<div class="menu_button">Show ${Math.min(200, left)} more</div>${left > 200 ? `<div class="menu_button">Show all ${left}</div>` : ''}`;
        const add = (n) => { const from = limit; limit = Math.min(shown.length, limit + n); const tmp = document.createElement('div'); tmp.innerHTML = rows(shown.slice(from, limit), shown[from - 1]); bind(tmp); w.replaceWith(...tmp.childNodes); more(); };
        const [a, b] = w.querySelectorAll('.menu_button');
        a.addEventListener('click', () => add(200));
        b?.addEventListener('click', () => add(Infinity));
        listEl.append(w);
    };
    // a heading per character
    const rows = (items, prev = null) => items.map((i, n) => { const before = n ? items[n - 1] : prev; return `${!before || before.char !== i.char ? `<h4 class="risu-pl-char">${esc(i.char)}</h4>` : ''}${row(i)}`; }).join('');
    const draw = () => {
        listEl.querySelectorAll('.risu-pl-thumb').forEach(img => { io?.unobserve(img); img.removeAttribute('src'); });
        const q = box.querySelector('.risu-pl-filter').value.trim().toLowerCase();
        shown = q ? all.filter(i => `${i.name} ${(i.tags ?? []).join(' ')} ${i.url} ${i.orig ?? ''} ${i.note ?? ''}`.toLowerCase().includes(q)) : all;
        limit = Math.min(shown.length, 200);
        listEl.innerHTML = shown.length ? rows(shown.slice(0, limit)) : '<small>No picture matches.</small>';
        countEl.textContent = `${shown.length} shown`;
        bind(listEl);
        more();
    };
    box.querySelector('.risu-pl-filter').addEventListener('input', draw);
    box.querySelector('.risu-pl-thumbs').addEventListener('change', async (e) => {
        getSettings().imageTagsPreviews = e.target.checked;
        draw();
        try { (await import('./settings.js')).saveSettings(); } catch { }
    });
    draw();
    await c.callGenericPopup(box, c.POPUP_TYPE.TEXT, '', { okButton: 'Close', wide: true, large: true, allowVerticalScrolling: true });
    io?.disconnect();
    box.querySelectorAll('img').forEach(i => i.removeAttribute('src')); // let big pictures go
    box.replaceChildren();
}

/* ------------------------------------------------------------------ */
/* Clean up converted entries                                          */
/* ------------------------------------------------------------------ */
const CLEAN_GUIDE_SYSTEM = `You check the image instructions of a roleplay bot. Pictures are shown by writing <img src="character.tags">. Each character's lorebook entry has a short list of names under a line like "Kita's images (kita.TAGS):", e.g. "happy", "shy.bedroom", and sequences written as "dancing.1-4" (meaning dancing.1, dancing.2 … dancing.4, shown in that order).
Check that the INSTRUCTIONS explain, briefly: how to write a picture, that names come from those lists (closest tags are fine), and what a range like dancing.1-4 means. If something is missing, write a short addition in the instructions' own language and style. Don't repeat what's there.
Reply with JSON only: {"add": "text to add, or empty", "why": "a few words"}`;

const CLEAN_SYSTEM = `You tidy lorebook entries of a roleplay bot whose picture links were converted into short image lists. In each entry the list's lines are shown as [PICTURE LIST LINE]; they stay as they are.
The bot's IMAGE INSTRUCTIONS (given) already explain how pictures are shown. Find lines that are no longer needed:
- leftovers of the old picture lists, now that their pictures are in the list: a lone "[" or "]", a separator like "---", and everything left between such brackets without a link: the group title and the old labels of its pictures (e.g. "[" / "Beach Series" / "Base Image" / "Part 2" / "Part 3" / "]"). Remove every line of such a leftover, brackets included;
- text only about the old links themselves (e.g. "Her pictures are below", "use these links", "copy the URL");
- sentences that repeat the IMAGE INSTRUCTIONS word for word in meaning.
NEVER remove:
- XML or HTML tags and other markup (<kita>, </kita_images>, <details> …), even if they look empty; they structure the bot.
- instructions on when, where or how to use pictures, a certain picture or a certain character's pictures (e.g. "only use the bath pictures at night"), even if they seem similar to the IMAGE INSTRUCTIONS;
- macros like {{char}} or {{user}}, lore, personality, appearance, story, relationships or any other information.
When unsure, keep the line. It is fine to remove nothing.
Reply with JSON only: {"entries": {"E1": {"remove": [{"line": "the exact line", "why": "why this one can go"}]}}}. Copy each line exactly; leave out entries with nothing to remove.`;

/** FNV-1a: a short fingerprint of a text (is this the same entry?). */
export function textHash(s) {
    let h = 0x811c9dc5;
    s = String(s ?? '');
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
}

/** The converted picture entries and the instructions entries, loaded. */
async function loadConverted(list) {
    const c = ctx();
    const books = new Map();
    const entries = [], guides = [], orphans = [];
    for (const x of list.converted ?? []) {
        if (!books.has(x.book)) books.set(x.book, await c.loadWorldInfo(x.book));
        const data = books.get(x.book);
        const copy = data?.entries?.[x.copy];
        if (!copy) continue; // the copy was deleted: that entry isn't converted anymore
        const orig = x.uid != null ? data.entries[x.uid] : null;
        const plan = orig ? replan(x, orig) : null;
        const isGuide = x.uid == null || / \(image tags instructions\)$/.test(copy.comment ?? '');
        if (plan) entries.push({ x, orig, copy, plan });
        else if (isGuide) guides.push({ x, copy, orig });
        else orphans.push({ x, copy }); // a converted copy whose original was deleted
    }
    return { books, entries, guides, orphans };
}

/** What's left of an entry besides its picture list, as the AI sees it. */
const leftText = (e) => composeEntry(e.orig.content ?? '', e.plan.pics.filter(p => !p.inMacro), '[PICTURE LIST]', e.x.drop);

/** The lines a clean-up may remove: whole text lines of the original, outside the pictures. */
function removableLines(e) {
    const lines = String(e.orig.content ?? '').split('\n');
    const inPics = new Set();
    for (const p of e.plan.pics) for (let k = p.start; k <= p.end; k++) inPics.add(k);
    // markup and macros are never removed, whatever the AI says
    return new Set(lines.map((l, k) => (inPics.has(k) ? '' : l.trim())).filter(l => l && !/<\/?[\w:.-]+[^>]*>|\{\{/.test(l)));
}

async function cleanupFlow() {
    const c = ctx();
    const list = imageList();
    if (!list?.converted?.length) { toast()?.info('Convert the picture lists first.', 'Image tags'); return; }
    const { entries, guides } = await loadConverted(list);
    if (!entries.length) { toast()?.info('The converted entries couldn\'t be matched to their originals.', 'Image tags'); return; }
    const st = getSettings();
    const fmt = { ...DEFAULT_FORMAT, ...(list.format ?? {}) };
    const dropped = entries.filter(e => e.x.drop?.length).length;
    const q = document.createElement('div');
    q.className = 'risu-imgtags';
    q.innerHTML = `<h3>Clean up converted entries</h3><p>${entries.length} converted entr${entries.length === 1 ? 'y' : 'ies'}${guides.length ? `; image instructions: ${guides.map(g => `<b>${esc(g.copy.comment || 'entry')}</b>`).join(', ')}` : '; no image instructions entry was found'}.</p>
<h4>How the lists look</h4>
<label class="checkbox_label"><input type="checkbox" class="risu-cl-seq" ${fmt.seqNote ? 'checked' : ''}><span>Explain sequences in every list (“dancing.1-4 <i>(a sequence: show 1 to 4 in order)</i>”). Off: the instructions explain it once.</span></label>
<label class="checkbox_label"><input type="checkbox" class="risu-cl-head" ${fmt.header ? 'checked' : ''}><span>Full header line (“Kita's images (show one by writing &lt;img src="kita.TAGS"&gt;, with the tags that fit best from this list):”). Off: “Kita's images (kita.TAGS):”</span></label>
<label class="checkbox_label"><input type="checkbox" class="risu-cl-ex" ${fmt.example ? 'checked' : ''}><span>“Example: &lt;img src="…"&gt;” line under each list</span></label>
<small>The look applies to every converted entry (except the ones fixed by Check with the AI).</small>
<h4>The AI</h4>
<label class="checkbox_label"><input type="checkbox" class="risu-cl-ai" checked><span>Ask the AI to find lines that are no longer needed (text about the old links, repeats of the image instructions) in the entries below. You confirm each line before anything changes.</span></label>
${guides.length ? `<label class="checkbox_label"><input type="checkbox" class="risu-cl-guide" checked><span>Check that the image instructions explain everything the lists no longer say (like what “1-4” means)</span></label>` : ''}
${dropped ? `<label class="checkbox_label"><input type="checkbox" class="risu-cl-back"><span>Put back the lines removed by earlier clean-ups (${dropped} entries)</span></label>` : ''}
<div class="risu-imgtags-bar"><input type="search" class="text_pole risu-cl-filter" placeholder="Search entries…">
  <div class="menu_button risu-cl-all">Select shown</div><div class="menu_button risu-cl-none">Clear shown</div></div>
<div class="risu-cl-count"><small></small></div>
<div class="risu-it-list risu-cl-list">${entries.map((e, k) => `<label class="checkbox_label risu-it-row" data-k="${k}" data-find="${esc(`${e.orig.comment ?? ''} ${e.x.book}`.toLowerCase())}"><input type="checkbox" checked><span>${esc(e.orig.comment || '(no name)')}</span><small>${e.plan.pics.length} pictures${e.x.pinned ? ' · fixed by the AI check' : ''}${e.x.drop?.length ? ` · ${e.x.drop.length} line${e.x.drop.length === 1 ? '' : 's'} removed before` : ''}</small></label>`).join('')}</div>
<label><input type="number" class="text_pole risu-cl-per" min="1" max="100" step="1" value="${perRequestSetting(st.imageTagsPerRequest)}" style="width:5em"> entries per request</label>
<label>In batches of: <select class="text_pole risu-cl-batch">${[[10, '10 entries'], [25, '25 entries'], [50, '50 entries'], [100, '100 entries'], [0, 'everything at once']].map(([n, t]) => `<option value="${n}" ${n === ([0, 10, 25, 50, 100].includes(Number(st.imageTagsBatch)) ? Number(st.imageTagsBatch) : 25) ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
<small>Each batch is looked at, confirmed and saved before the next one starts. Only the “(image tags)” copies change; the originals stay as they are.</small>`;
    const rows = [...q.querySelectorAll('.risu-cl-list .risu-it-row')];
    const countEl = q.querySelector('.risu-cl-count small');
    const recount = () => { countEl.textContent = `${rows.filter(r => r.querySelector('input').checked).length} of ${entries.length} chosen for the AI`; };
    rows.forEach(r => r.querySelector('input').addEventListener('change', recount));
    q.querySelector('.risu-cl-filter').addEventListener('input', (ev) => { const s2 = ev.target.value.trim().toLowerCase(); rows.forEach(r => { r.style.display = !s2 || r.dataset.find.includes(s2) ? '' : 'none'; }); });
    const setShown = (on) => { rows.forEach(r => { if (r.style.display !== 'none') r.querySelector('input').checked = on; }); recount(); };
    q.querySelector('.risu-cl-all').addEventListener('click', () => setShown(true));
    q.querySelector('.risu-cl-none').addEventListener('click', () => setShown(false));
    recount();
    if (await c.callGenericPopup(q, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Continue', cancelButton: 'Cancel', wide: true, allowVerticalScrolling: true }) !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const newFmt = { seqNote: q.querySelector('.risu-cl-seq').checked, header: q.querySelector('.risu-cl-head').checked, example: q.querySelector('.risu-cl-ex').checked };
    const useAi = q.querySelector('.risu-cl-ai').checked;
    const checkGuide = !!q.querySelector('.risu-cl-guide')?.checked;
    const putBack = !!q.querySelector('.risu-cl-back')?.checked;
    const chosen = rows.filter(r => r.querySelector('input').checked).map(r => entries[Number(r.dataset.k)]);
    const per = perRequestSetting(q.querySelector('.risu-cl-per').value);
    const batch = Number(q.querySelector('.risu-cl-batch').value);
    st.imageTagsPerRequest = per; st.imageTagsBatch = batch;
    try { (await import('./settings.js')).saveSettings(); } catch { }
    const fmtChanged = !list.format || JSON.stringify(newFmt) !== JSON.stringify(fmt); // lists made before this setting have the old look
    let removed = 0, guideDone = false, failedAll = [];
    try {
        // 1. the look and "put back": every entry at once (no AI involved)
        if (fmtChanged || putBack) {
            markStep('rebuilding entries (Clean up)');
            const t = progressPill('Image tags: re-formatting the lists…');
            try {
                if (putBack) for (const e of entries) delete e.x.drop;
                list.format = newFmt;
                formatOverride = { ...DEFAULT_FORMAT, ...newFmt };
                try { await rebuildCopies(list, null); } finally { formatOverride = null; }
                await saveImageList({ ...list });
            } finally { t.done(); }
        }
        // 2. the instructions
        if (checkGuide) {
            markStep('the AI was checking the image instructions (Clean up)');
            const adds = await cleanupGuides(guides, entries, newFmt);
            if (adds === null) return;
            if (adds.length) {
                const keep = await confirmCleanup([], adds, '');
                if (keep === null) return;
                await applyCleanup(keep, list);
                guideDone = keep.adds.length > 0;
            }
        }
        // 3. the AI on the chosen entries, batch by batch
        if (useAi && chosen.length) {
            const step = batch > 0 ? batch : chosen.length;
            const parts = [];
            for (let k = 0; k < chosen.length; k += step) parts.push(chosen.slice(k, k + step));
            const guideText = guides.map(g => g.copy.content ?? '').join('\n\n---\n\n');
            for (let n = 0; n < parts.length; n++) {
                const of = parts.length > 1 ? ` (batch ${n + 1} of ${parts.length})` : '';
                markStep(`the AI was looking for lines to remove (Clean up)${of}`);
                const found = await cleanupLook(parts[n], list, guideText, per, of);
                if (!found) break;
                failedAll.push(...found.failed);
                if (!found.removals.size && !found.failed.length && !found.skipped.length) continue;
                markStep(`the clean-up confirmation was open${of}`);
                const keep = await confirmCleanup([...found.removals], [], of, found);
                if (keep === null) break;
                markStep(`saving the clean-up${of}`);
                removed += await applyCleanup(keep, list);
            }
        }
    } finally { markStep(null); }
    toast()?.success(`Cleaned up: ${removed} line${removed === 1 ? '' : 's'} removed${guideDone ? ', instructions updated' : ''}${fmtChanged ? ', lists re-formatted' : ''}${putBack ? ', earlier removals put back' : ''}${failedAll.length ? `; ${failedAll.length} entr${failedAll.length === 1 ? 'y' : 'ies'} couldn't be looked at (shown in the confirmation)` : ''}.`, 'Image tags');
}

/** What the clean-up AI may see and remove in an entry (AI-fixed entries: their own text, list lines kept out). */
function cleanupView(e, list) {
    // the copy as it really is (not as it would be made today), with its list lines masked
    const own = [...list.images.filter(i => i.from === fromKey(e.x)), ...entryImages(list, e.x, e.plan.pics).filter(Boolean)];
    const mine = [...new Set(own.map(i => i.name.slice(i.char.length + 1)))];
    const isList = (l) => /images \(|^Example:/.test(l) || mine.some(r => l === r || l.startsWith(`${r} —`) || new RegExp(`^${r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\.\d+$/, '')}\\.\\d+(?:[-/]\\d+)*(?:\\s—|$)`).test(l));
    const lines = String(e.copy.content ?? '').split('\n');
    return { text: lines.map(l => (isList(l.trim()) ? '[PICTURE LIST LINE]' : l)).join('\n'), ok: new Set(lines.map(l => l.trim()).filter(l => l && !isList(l) && !/<\/?[\w:.-]+[^>]*>|\{\{/.test(l))) };
}

/** Asks the AI about some entries. Returns { removals: Map(entry → {lines}), failed: [entry], skipped: [{e, lines}] } or null if stopped. */
async function cleanupLook(part, list, guideText, per, label) {
    const ac = new AbortController();
    const t = progressPill(`Image tags: the AI is looking${label}…`, { onStop: () => ac.abort(), stopLabel: 'Stop (keeps what\'s found)' });
    const st = getSettings();
    const opts = { maxTokens: Number(st.assistantMaxTokens) || 8000, signal: ac.signal };
    const par = [1, 2, 3, 4].includes(Number(st.imageTagsAtOnce)) ? Number(st.imageTagsAtOnce) : 3;
    const views = new Map(part.map(e => [e, cleanupView(e, list)]));
    const batches = [];
    let cur = [], size = 0;
    for (const e of part) { const n = views.get(e).text.length; if (cur.length && (cur.length >= per || size + n > requestChars(per))) { batches.push(cur); cur = []; size = 0; } cur.push(e); size += n; }
    if (cur.length) batches.push(cur);
    const removals = new Map(), failed = [], skipped = [];
    let next = 0, done = 0;
    const worker = async () => {
        while (next < batches.length && !ac.signal.aborted) {
            const b = batches[next++];
            const text = b.map((e, k) => `E${k + 1}: "${e.copy.comment || 'entry'}"\n${views.get(e).text}`).join('\n\n---\n\n');
            let j = null;
            for (let attempt = 0; attempt < 2 && !j && !ac.signal.aborted; attempt++) {
                try {
                    const reply = String(await sendRisuRequest([{ role: 'system', content: CLEAN_SYSTEM }, { role: 'user', content: `IMAGE INSTRUCTIONS:\n${guideText || '(none found: only remove leftovers of the old lists and text about the old links)'}\n\n===\n\n${text}` }], 'assistant', opts) ?? '');
                    j = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1));
                } catch { j = null; }
            }
            if (!j) { if (!ac.signal.aborted) failed.push(...b); }
            else b.forEach((e, k) => {
                const r = j.entries?.[`E${k + 1}`];
                if (!r) return;
                const ok = views.get(e).ok;
                const seenLine = new Set();
                const all = (Array.isArray(r.remove) ? r.remove : []).map(x => (typeof x === 'string' ? { text: x.trim(), why: String(r.why ?? '') } : { text: String(x?.line ?? '').trim(), why: String(x?.why ?? r.why ?? '') })).filter(x => x.text && !seenLine.has(x.text) && seenLine.add(x.text));
                const lines = all.filter(x => ok.has(x.text) && !(e.x.drop ?? []).includes(x.text));
                const no = all.filter(x => !ok.has(x.text));
                if (lines.length) removals.set(e, { lines });
                if (no.length) skipped.push({ e, lines: no });
            });
            done += b.length;
            t.set(`Image tags: the AI is looking${label} ${done}/${part.length}`);
        }
    };
    try { await Promise.all(Array.from({ length: Math.max(1, Math.min(par, batches.length)) }, worker)); } finally { t.done(); }
    return { removals, failed, skipped };
}

/** The instructions check: returns [{ g, add, why }] (null if stopped). */
async function cleanupGuides(guides, entries, fmt) {
    const ac = new AbortController();
    const t = progressPill('Image tags: checking the image instructions…', { onStop: () => ac.abort(), stopLabel: 'Stop' });
    const opts = { maxTokens: Number(getSettings().assistantMaxTokens) || 8000, signal: ac.signal };
    const adds = [];
    try {
        for (const g of guides) {
            try {
                const reply = String(await sendRisuRequest([{ role: 'system', content: CLEAN_GUIDE_SYSTEM }, { role: 'user', content: `INSTRUCTIONS:\n${g.copy.content ?? ''}\n\nEXAMPLE LIST:\n${listBlock(entries[0].plan.images, fmt).slice(0, 1500)}` }], 'assistant', opts) ?? '');
                const j = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1));
                if (String(j.add ?? '').trim()) adds.push({ g, add: String(j.add).trim(), why: String(j.why ?? '') });
            } catch { if (ac.signal.aborted) return null; }
        }
    } finally { t.done(); }
    return adds;
}

/** The confirmation: returns { rows: [[entry, lines]], adds: [{ a, text }] }, or null to stop. */
async function confirmCleanup(rows, guideAdds, of, found = null) {
    const c = ctx();
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    const failed = found?.failed ?? [], skipped = found?.skipped ?? [];
    box.innerHTML = `<h3>Clean up: confirm${esc(of)}</h3>
${guideAdds.map((a, k) => `<div class="risu-imgtags-review"><label class="checkbox_label"><input type="checkbox" class="risu-cl-gadd" data-k="${k}" checked><b>Add to “${esc(a.g.copy.comment || 'instructions')}”</b> <small>${esc(a.why)}</small></label><textarea class="text_pole risu-cl-gtext" data-k="${k}" rows="3">${esc(a.add)}</textarea></div>`).join('')}
${rows.length ? `<p>${rows.length} entr${rows.length === 1 ? 'y has' : 'ies have'} lines the AI would remove (struck through), each with its reason. Nothing is removed until you press Apply; untick what should stay. Markup like &lt;tags&gt; and {{macros}} are never removed.</p>` : (!guideAdds.length ? '<p>The AI found no lines to remove here.</p>' : '')}
${rows.map(([e, r], k) => `<div class="risu-imgtags-review"><label class="checkbox_label"><input type="checkbox" class="risu-cl-row" data-k="${k}" checked><b>${esc(e.copy.comment || 'entry')}</b>${e.x.pinned ? ' <small>(fixed by the AI check: removed straight from its text)</small>' : ''}</label>
${r.lines.map((l, i) => `<label class="checkbox_label risu-cl-line"><input type="checkbox" data-k="${k}" data-i="${i}" checked><span><del>${esc(l.text)}</del>${l.why ? ` <small>· ${esc(l.why)}</small>` : ''}</span></label>`).join('')}</div>`).join('')}
${failed.length ? `<div class="risu-imgtags-review"><p class="risu-imgtags-err">The AI's reply couldn't be read for ${failed.length} entr${failed.length === 1 ? 'y' : 'ies'} (asked twice). Try them again alone, or with fewer entries per request:</p><ul>${failed.map(e => `<li>${esc(e.copy.comment || 'entry')}</li>`).join('')}</ul></div>` : ''}
${skipped.length ? `<div class="risu-imgtags-review"><p>Lines the AI named that can't be removed (markup, {{macros}}, picture list lines, or not a whole line of the entry):</p><ul>${skipped.map(({ e, lines }) => `<li><b>${esc(e.copy.comment || 'entry')}</b>: ${lines.slice(0, 5).map(l => `<code>${esc(l.text.slice(0, 120))}</code>`).join(' · ')}</li>`).join('')}</ul></div>` : ''}`;
    const r = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: rows.length || guideAdds.length ? 'Apply' : 'Continue', cancelButton: 'Stop', wide: true, large: true, allowVerticalScrolling: true });
    if (r !== c.POPUP_RESULT.AFFIRMATIVE) { box.replaceChildren(); return null; }
    const keepRows = [];
    rows.forEach(([e, rr], k) => {
        if (!box.querySelector(`.risu-cl-row[data-k="${k}"]`)?.checked) return;
        const lines = rr.lines.filter((_, i) => box.querySelector(`.risu-cl-line input[data-k="${k}"][data-i="${i}"]`)?.checked).map(l => l.text);
        if (lines.length) keepRows.push([e, lines]);
    });
    const adds = guideAdds.map((a, k) => box.querySelector(`.risu-cl-gadd[data-k="${k}"]`)?.checked ? { a, text: box.querySelector(`.risu-cl-gtext[data-k="${k}"]`).value.trim() } : null).filter(x => x?.text);
    box.replaceChildren();
    return { rows: keepRows, adds };
}

/** Saves a confirmed clean-up. Returns how many lines were removed. */
async function applyCleanup(keep, list) {
    const c = ctx();
    if (!keep.rows.length && !keep.adds.length) return 0;
    const t = progressPill('Image tags: saving…');
    let removed = 0;
    try {
        // straight in the copy's text, on the lorebook as it is now; the lines are also
        // remembered, so a later rebuild from the original leaves them out too
        const books = new Map();
        const load = async (name) => { if (!books.has(name)) books.set(name, await c.loadWorldInfo(name)); return books.get(name); };
        for (const [e, lines] of keep.rows) {
            {
                removed += lines.length;
                // (not lone brackets or separators: those would match every other one in the entry)
                if (!e.x.pinned) e.x.drop = [...new Set([...(e.x.drop ?? []), ...lines.filter(l => /[\p{L}\p{N}]/u.test(l))])];
                const gone = new Set(lines);
                const data = await load(e.x.book);
                const entry = data.entries[e.x.copy];
                entry.content = String(entry.content ?? '').split('\n').filter(l => !gone.has(l.trim())).join('\n').replace(/\n{3,}/g, '\n\n').trim();
                e.copy.content = entry.content;
                data.__touched = true;
            }
        }
        for (const { a, text } of keep.adds) {
            const data = await load(a.g.x.book);
            const entry = data?.entries?.[a.g.x.copy];
            if (!entry) continue;
            entry.content = `${String(entry.content ?? '').trimEnd()}\n${text}`;
            a.g.copy.content = entry.content;
            data.__touched = true;
        }
        for (const [name, data] of books) {
            if (!data?.__touched) continue;
            delete data.__touched;
            await saveBook(name, data);
        }
        await saveImageList({ ...list });
    } finally { t.done(); }
    return removed;
}

/* ------------------------------------------------------------------ */
/* Links already in the chat → image tags                              */
/* ------------------------------------------------------------------ */
const URL_RE = /https?:\/\/[^\s"'<>()[\]{}`]+/g;

/** link → name, for the original links and any links still in the list. */
function namesByUrl(list) {
    const m = new Map();
    for (const i of list?.images ?? []) {
        if (i.orig) m.set(i.orig, i.name);
        if (/^https?:/i.test(i.url ?? '')) m.set(i.url, i.name);
    }
    return m;
}

/**
 * Replaces known picture links in a message:
 *   ![alt](link)              → <img src="name" alt="alt">
 *   src="link", url(link) …   → the name (inside HTML and CSS, so styled
 *                               pictures keep their layout)
 *   a bare link               → <img src="name">
 * Links in href="…" and [text](link) stay links. Returns { text, count }.
 */
export function linksToTags(text, byUrl) {
    let count = 0;
    const known = (u) => {
        if (byUrl.has(u)) return [u, ''];
        const t = u.replace(/[.,;:!?]+$/, ''); // a bare link at the end of a sentence
        return t !== u && byUrl.has(t) ? [t, u.slice(t.length)] : null;
    };
    let s = String(text ?? '').replace(/!\[([^\]]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g, (m, alt, u) => {
        if (!byUrl.has(u)) return m;
        count++;
        return `<img src="${byUrl.get(u)}"${alt ? ` alt="${alt.replace(/"/g, '&quot;')}"` : ''}>`;
    });
    s = s.replace(URL_RE, (u, at, all) => {
        const k = known(u);
        if (!k) return u;
        const before = all.slice(Math.max(0, at - 40), at);
        if (/href\s*=\s*["']?$/i.test(before) || /\]\(\s*<?$/.test(before)) return u; // a link, not a picture
        count++;
        const name = byUrl.get(k[0]);
        if (/(?:src|srcset|poster|data-src|background)\s*=\s*["']?$/i.test(before) || /url\(\s*["']?$/i.test(before) || /["']$/.test(before)) return name + k[1];
        return `<img src="${name}">${k[1]}`;
    });
    return { text: s, count };
}

/** What converting the chat would change: [{ i, mes?, swipes? }] and the link count. */
function planChatLinks(chat, byUrl) {
    const changes = [];
    let links = 0;
    chat.forEach((m, i) => {
        if (!m || m.is_system) return;
        const a = linksToTags(m.mes, byUrl);
        let sw = null, swCount = 0;
        if (Array.isArray(m.swipes)) {
            const out = m.swipes.map(x => { const r = linksToTags(x, byUrl); swCount += r.count; return r.text; });
            if (swCount) sw = out;
        }
        if (a.count || sw) { changes.push({ i, mes: a.count ? a.text : null, swipes: sw }); links += Math.max(a.count, swCount); }
    });
    return { changes, links };
}

async function chatLinksFlow() {
    const c = ctx();
    const list = imageList();
    if (!list?.images?.length) { toast()?.info('Convert the picture lists first.', 'Image tags'); return; }
    const chat = c.chat ?? [];
    const { changes, links } = planChatLinks(chat, namesByUrl(list));
    if (!changes.length) { toast()?.info('No links to this bot\'s pictures in this chat.', 'Image tags'); return; }
    const ok = await c.callGenericPopup(`<h3>Convert links in this chat</h3><p>${links} picture link${links === 1 ? '' : 's'} in ${changes.length} message${changes.length === 1 ? '' : 's'} (swipes included) become image tags. Pictures inside HTML or CSS keep their layout; only the link is swapped for the name. Links in <code>href</code> stay links.</p><p>Each changed message keeps its original text, so <b>Undo chat links</b> puts it back.</p>`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Convert', cancelButton: 'Cancel' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    for (const ch of changes) {
        const m = chat[ch.i];
        m.extra ??= {};
        m.extra.risu_imgtags_orig ??= { mes: m.mes, swipes: Array.isArray(m.swipes) ? [...m.swipes] : undefined };
        if (ch.mes != null) m.mes = ch.mes;
        if (ch.swipes) m.swipes = ch.swipes;
    }
    await c.saveChat?.();
    try { await c.reloadCurrentChat?.(); } catch { }
    toast()?.success(`Converted ${links} link${links === 1 ? '' : 's'} in ${changes.length} message${changes.length === 1 ? '' : 's'}.`, 'Image tags');
}

async function chatUndoFlow() {
    const c = ctx();
    const chat = c.chat ?? [];
    let n = 0;
    for (const m of chat) {
        const o = m?.extra?.risu_imgtags_orig;
        if (!o) continue;
        m.mes = o.mes;
        if (o.swipes) m.swipes = o.swipes;
        delete m.extra.risu_imgtags_orig;
        n++;
    }
    if (!n) { toast()?.info('Nothing to undo in this chat.', 'Image tags'); return; }
    await c.saveChat?.();
    try { await c.reloadCurrentChat?.(); } catch { }
    toast()?.success(`Put back ${n} message${n === 1 ? '' : 's'}.`, 'Image tags');
}

/* ------------------------------------------------------------------ */
/* The window                                                          */
/* ------------------------------------------------------------------ */
export async function openImageTags() {
    const c = ctx();
    const char = getCurrentSTCharacter();
    if (!char) { toast()?.info('Open a chat with the bot first.'); return; }
    if (isRisuBot(char)) { toast()?.info('This is a RisuAI bot: it already shows its images by name. This tool is for SillyTavern bots that list picture links in their lorebook.'); return; }
    const list = imageList(char);
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    box.innerHTML = `<h3><i class="fa-solid fa-images"></i> Image tags for ${esc(char.name)}</h3>
<p>For SillyTavern bots whose lorebook lists pictures as <b>Tags: …</b> lines with a link under each. Those lists are replaced by short ones the AI can use: <code>&lt;img src="kita.excited.happy"&gt;</code>, and the extension shows that tag as the picture. Nothing else about the bot changes; the original lorebook is kept as a copy.</p>
${list ? `<p class="risu-imgtags-status">This bot has <b>${list.images.length}</b> pictures${list.images.some(i => /^https?:/i.test(i.url)) ? ` (${list.images.filter(i => /^https?:/i.test(i.url)).length} still as links)` : ', all saved on your server'}${list.disabled ? ', <b>turned off</b>' : ''}.</p>` : ''}
<div class="risu-imgtags-actions">
  <div class="menu_button menu_button_icon" data-act="scan"><i class="fa-solid fa-magnifying-glass"></i><span>${list ? 'Look for more lists' : 'Find picture lists'}</span></div>
  ${list ? `<div class="menu_button menu_button_icon" data-act="again"><i class="fa-solid fa-pen-to-square"></i><span>Review converted entries</span></div>
  <div class="menu_button menu_button_icon" data-act="browse"><i class="fa-solid fa-images"></i><span>Picture names and links</span></div>
  <div class="menu_button menu_button_icon" data-act="verify"><i class="fa-solid fa-list-check"></i><span>Check against the originals</span></div>
  <div class="menu_button menu_button_icon" data-act="aicheck"><i class="fa-solid fa-user-check"></i><span>Check with the AI</span></div>
  <div class="menu_button menu_button_icon" data-act="cleanup"><i class="fa-solid fa-broom"></i><span>Clean up converted entries</span></div>
  <div class="menu_button menu_button_icon" data-act="dupes"><i class="fa-solid fa-clone"></i><span>Find duplicates</span></div>
  <div class="menu_button menu_button_icon" data-act="chatlinks"><i class="fa-solid fa-link-slash"></i><span>Convert links in this chat</span></div>
  ${(ctx().chat ?? []).some(m => m?.extra?.risu_imgtags_orig) ? `<div class="menu_button menu_button_icon" data-act="chatundo"><i class="fa-solid fa-rotate-left"></i><span>Undo chat links</span></div>` : ''}
  <div class="menu_button menu_button_icon" data-act="download"><i class="fa-solid fa-download"></i><span>Download linked pictures</span></div>
  <div class="menu_button menu_button_icon" data-act="export"><i class="fa-solid fa-file-export"></i><span>Export pack</span></div>
  <div class="menu_button menu_button_icon" data-act="toggle"><i class="fa-solid fa-power-off"></i><span>${list.disabled ? 'Turn on' : 'Turn off'}</span></div>
  <div class="menu_button menu_button_icon" data-act="restore"><i class="fa-solid fa-rotate-left"></i><span>Restore original lorebook</span></div>` : ''}
  <div class="menu_button menu_button_icon" data-act="import"><i class="fa-solid fa-file-import"></i><span>Import pack</span></div>
</div>
<small>A pack holds only the conversion (which entries, the picture names, the pictures), not your lorebooks, so your own edits don't travel. Importing it on a fresh copy of the bot redoes the conversion on that bot's own entries in seconds, without the AI.</small>`;
    let chosen = null;
    let picked = null;
    box.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => {
        chosen = b.dataset.act;
        if (chosen === 'import') picked = pickFiles(); // right in the tap, or iPad Safari won't open it
        box.closest('dialog')?.querySelector('.popup-button-ok, .popup-button-cancel')?.click();
    }));
    await c.callGenericPopup(box, c.POPUP_TYPE.TEXT, '', { okButton: 'Close', wide: true });
    const run = { scan: convertFlow, again: reviewAgainFlow, chatlinks: chatLinksFlow, dupes: dupesFlow, cleanup: cleanupFlow, verify: verifyFlow, aicheck: aiCheckFlow, browse: browseFlow, chatundo: chatUndoFlow, download: downloadFlow, export: exportPack, import: () => importPack(picked), toggle: toggleFlow, restore: restoreFlow }[chosen];
    if (run) {
        try { await run(); } catch (e) { toast()?.error(e?.message ?? String(e), 'Image tags'); }
    }
}

const GUIDE_SYSTEM = `You rewrite the part of a roleplay bot's instructions that tells the AI how to show pictures.
The pictures used to be links listed in lorebook entries. Now each character's entry has a short list of image names instead, like the EXAMPLE LIST below, and a picture is shown by writing <img src="character.tags"> with a name from such a list (the closest tags are fine). A list line like dancing.1-4 is a sequence (dancing.1 … dancing.4, shown in order); the lists don't explain this themselves, so the instructions must.
Rewrite the INSTRUCTIONS so they use the new way: say how to write a picture and how to choose it from the lists; remove anything about links or URLs. Keep everything else as it is (when and how often to show pictures, where to put them, the bot's rules and style, its language and its macros such as {{char}} or {{user}}).
Reply with the new instructions only, no comments.`;

const DEFAULT_GUIDE = 'To show a picture, write <img src="NAME"> with a name from the character\'s image list in the lorebook (character.tags: pick the tags that fit best). A list line like dancing.1-4 is a sequence: dancing.1, dancing.2 … dancing.4, shown in that order across your replies. Never write picture links.';

/** Entries that look like they tell the AI how to show pictures (for the guideline picker). */
function looksLikeGuide(text) {
    return /<img|!\[|https?:\/\/|\bimage|\bpicture|\bphoto|이미지|사진|画像/i.test(text) && findPictures(text).length < 2;
}

/** The AI's version of the image instructions. */
async function rewriteGuide(text, exampleList, signal) {
    const reply = await sendRisuRequest([
        { role: 'system', content: GUIDE_SYSTEM },
        { role: 'user', content: `EXAMPLE LIST:\n${exampleList}\n\nINSTRUCTIONS:\n${text}` },
    ], 'assistant', { maxTokens: Number(getSettings().assistantMaxTokens) || 8000, signal });
    return String(reply ?? '').replace(/^```\w*\n?|```\s*$/g, '').trim();
}

/** The window for choosing what to convert: entries with pictures and the image instructions. */
async function chooseWork(books, changes) {
    const c = ctx();
    const all = books.flatMap(b => Object.entries(b.data.entries).filter(([, e]) => !e?.disable).map(([uid, e]) => ({ book: b.name, uid, e })));
    const guessGuide = all.filter(x => !changes.some(ch => ch.book === x.book && ch.uid === x.uid) && looksLikeGuide(x.e.content ?? ''));
    const st = getSettings();
    const per = perRequestSetting(st.imageTagsPerRequest);
    const par = [1, 2, 3, 4].includes(Number(st.imageTagsAtOnce)) ? Number(st.imageTagsAtOnce) : 3;
    const batch = [0, 10, 25, 50, 100].includes(Number(st.imageTagsBatch)) ? Number(st.imageTagsBatch) : 25;
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    box.innerHTML = `<h3>Choose what to convert</h3>
<p>${changes.length ? `${changes.length} entr${changes.length === 1 ? 'y has' : 'ies have'} picture lists (${changes.reduce((n, ch) => n + ch.pics.length, 0)} pictures), out of ${all.length} entries.` : `No “Tags: … / link” lists were found automatically in the ${all.length} entries. You can pick entries yourself below.`}</p>
<div class="risu-imgtags-bar"><input type="search" class="text_pole risu-it-filter" placeholder="Search entries (name, text)…">
  <div class="menu_button risu-it-all">Select shown</div><div class="menu_button risu-it-none">Clear shown</div></div>
<div class="risu-it-count"></div>
<div class="risu-it-list"></div>
<details class="risu-it-more" ${changes.length ? '' : 'open'}><summary><b>Not found automatically? Pick other entries</b></summary>
<p><small>For picture lists in another format. Every link in a picked entry counts as a picture, and the text next to it (or the short line above it) becomes its tags. These entries always get the AI review (unless it's off), and you see them in the comparison before anything is saved.</small></p>
<div class="risu-imgtags-bar"><input type="search" class="text_pole risu-it-mfilter" placeholder="Search the other entries (name, text)…">
  <div class="menu_button risu-it-mall" title="Every entry that matches, also the ones further down">Select shown</div><div class="menu_button risu-it-mnone">Clear shown</div></div>
<label class="checkbox_label"><input type="checkbox" class="risu-it-monly" checked><span>Only entries with links (<span class="risu-it-mtotal"></span>)</span></label>
<label class="checkbox_label"><input type="checkbox" class="risu-it-mpics"><span>Only picture links (a picture file ending, a picture host, or an img tag)</span></label>
<div class="risu-it-mcount"><small></small></div>
<div class="risu-it-mlist"></div>
</details>
<h4>Image instructions</h4>
<p><small>The part of the bot that tells the AI how to show pictures (usually one lorebook entry) needs to use the new tags too. Pick it here; the AI rewrites it and you compare before saving. Or add a short new instruction entry instead.</small></p>
<input type="search" class="text_pole risu-it-gfilter" placeholder="Search all ${all.length} entries for the instructions…">
<div class="risu-it-glist"></div>
<label class="checkbox_label"><input type="checkbox" class="risu-it-gnew" ${guessGuide.length ? '' : 'checked'}><span>Add a short instruction entry (always on) explaining the image tags</span></label>
<h4>Options</h4>
<label class="checkbox_label"><input type="checkbox" class="risu-imgtags-dl"><span>Download the pictures to your SillyTavern server (they keep working if the links go away, and packs can carry them). Off: they stay links. Big pictures take a while; you can also do it later with “Download linked pictures”.</span></label>
<label>AI review of the names: <select class="text_pole risu-imgtags-ai">
  <option value="none">No, use the automatic names</option>
  <option value="tricky" selected>Chosen entries with sequences or doubles</option>
  <option value="all">All chosen entries</option>
</select></label>
<label>Your wishes for the names (optional, kept for next time):<textarea class="text_pole risu-imgtags-wish" rows="2" placeholder="e.g. always say the outfit and the place; use Korean tags; name CGs after the scene">${esc(st.imageTagsWish ?? '')}</textarea></label>
<label>AI speed: <input type="number" class="text_pole risu-imgtags-per" min="1" max="100" step="1" value="${per}" style="width:5em"> entries per request</label>
<label>
<select class="text_pole risu-imgtags-par">${[1, 2, 3, 4].map(n => `<option value="${n}" ${n === par ? 'selected' : ''}>${n} request${n === 1 ? '' : 's'} at once</option>`).join('')}</select></label>
<small>Any number from 1 to 100. More entries per request means fewer requests (good for providers that count requests), but each reply is longer, so a model with a small output limit may cut it off. A cut-off reply is asked for once more; if that fails too, those entries keep their automatic names (you'll see it in the comparison). Raise the assistant's max reply length if that happens.</small>
<label>Convert in batches of: <select class="text_pole risu-imgtags-batch">${[[10, '10 entries'], [25, '25 entries'], [50, '50 entries'], [100, '100 entries'], [0, 'everything at once']].map(([n, t]) => `<option value="${n}" ${n === batch ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
<small>Each batch is reviewed, compared and saved before the next one starts, so a crash or reload only loses the batch it was on, and less is kept in memory. Good for big bots and tablets.</small>
<small>More entries per request and more requests at once finish much sooner; lower them if your provider limits requests per minute or the replies come back cut off. Stopping the review keeps what's done.</small>
<small>Converted entries are copies: the original entry is switched off, not changed, and “Restore original lorebook” switches it back on.</small>`;
    const picked = new Set(changes.map((ch, k) => ((ch.sure ?? ch.pics.length) >= 2 ? k : -1)).filter(k => k >= 0));
    const listEl = box.querySelector('.risu-it-list');
    const count = box.querySelector('.risu-it-count');
    const shown = () => [...listEl.querySelectorAll('.risu-it-row')].filter(r => r.style.display !== 'none');
    const sum = () => {
        const sel = [...changes.filter((_, k) => picked.has(k)), ...extra.values()];
        count.textContent = `${sel.length} chosen · ${sel.reduce((n, ch) => n + ch.pics.length, 0)} pictures · about ${sel.reduce((n, ch) => n + estTok(ch.before), 0).toLocaleString()} → ${sel.reduce((n, ch) => n + estTok(ch.newText), 0).toLocaleString()} tokens`;
    };
    listEl.innerHTML = changes.map((ch, k) => `<label class="checkbox_label risu-it-row" data-k="${k}" data-find="${esc(`${ch.comment} ${ch.book} ${ch.before.slice(0, 400)}`.toLowerCase())}"><input type="checkbox" ${picked.has(k) ? 'checked' : ''}><span>${esc(ch.comment || '(no name)')}</span><small>${ch.pics.length} pictures${ch.guessed ? ` · ${ch.guessed} guessed` : ''}${ch.hasSeq ? ' · sequences' : ''}${ch.unclear.length ? ' · doubles' : ''}${ch.otherLinks ? ` · ${ch.otherLinks} other link${ch.otherLinks === 1 ? '' : 's'} kept` : ''}</small></label>`).join('');
    listEl.querySelectorAll('.risu-it-row input').forEach(cb => cb.addEventListener('change', () => { const k = Number(cb.closest('.risu-it-row').dataset.k); cb.checked ? picked.add(k) : picked.delete(k); sum(); }));
    box.querySelector('.risu-it-filter').addEventListener('input', (e) => {
        const q = e.target.value.trim().toLowerCase();
        listEl.querySelectorAll('.risu-it-row').forEach(r => { r.style.display = !q || r.dataset.find.includes(q) ? '' : 'none'; });
    });
    const extra = new Map(); // all-index → plan
    // every other switched-on entry (not one of the converted copies)
    const others = all.filter(x => !changes.some(ch => ch.book === x.book && String(ch.uid) === String(x.uid)) && !/ \(image tags(?: instructions)?\)$/.test(x.e.comment ?? ''));
    const counts = new Map(others.map(x => { const t = String(x.e.content ?? ''); return [x, { links: (t.match(ANY_LINK) ?? []).length, pics: pictureLinks(t).size }]; }));
    const mList = box.querySelector('.risu-it-mlist');
    const mCount = box.querySelector('.risu-it-mcount small');
    box.querySelector('.risu-it-mtotal').textContent = `${others.filter(x => counts.get(x).links).length} of ${others.length}`;
    const pick = (id, on) => {
        if (!on) { extra.delete(id); return true; }
        const x = all[id];
        const plan = planLoose(x.e.content ?? '', x.e.comment ?? '');
        if (!plan) return false;
        extra.set(id, { uid: x.uid, book: x.book, comment: x.e.comment ?? '', before: x.e.content ?? '', ...plan });
        return true;
    };
    const mRow = (x) => {
        const id = all.indexOf(x), n = counts.get(x);
        return `<div class="risu-it-mrow" data-id="${id}"><label class="checkbox_label risu-it-row"><input type="checkbox" ${extra.has(id) ? 'checked' : ''} ${n.links ? '' : 'disabled'}><span>${esc(x.e.comment || '(no name)')}</span><small>${n.links ? `${n.links} link${n.links === 1 ? '' : 's'}${n.pics !== n.links ? `, ${n.pics} to pictures` : ''}` : 'no links'} · ${esc(x.book)}</small></label><div class="menu_button risu-it-peek" title="Show the entry">Show</div><div class="risu-it-preview" style="display:none"></div></div>`;
    };
    // the entry's text, links marked, so you can tell without opening the lorebook
    const preview = (x) => esc(String(x.e.content ?? '').slice(0, 4000)).replace(/https?:\/\/[^\s<>"'`)\]&]+/g, (u) => `<mark>${u}</mark>`) + (String(x.e.content ?? '').length > 4000 ? '\n…' : '');
    let shownM = [];
    let limit = 200; // drawn so far; "Show more" adds the next ones
    const bindRows = (scope) => {
        scope.querySelectorAll('.risu-it-row input').forEach(cb => cb.addEventListener('change', () => {
            const id = Number(cb.closest('.risu-it-mrow').dataset.id);
            if (!pick(id, cb.checked)) { cb.checked = false; toast()?.info('No links found in that entry.', 'Image tags'); }
            mCount.textContent = `${shownM.length} shown · ${extra.size} picked`;
            sum();
        }));
        scope.querySelectorAll('.risu-it-peek').forEach(b => b.addEventListener('click', () => {
            const row = b.closest('.risu-it-mrow'), pv = row.querySelector('.risu-it-preview');
            if (pv.style.display === 'none') { pv.innerHTML = `<pre>${preview(all[Number(row.dataset.id)])}</pre>`; pv.style.display = ''; b.textContent = 'Hide'; }
            else { pv.style.display = 'none'; pv.innerHTML = ''; b.textContent = 'Show'; }
        }));
    };
    const moreButton = () => {
        mList.querySelector('.risu-it-mmore')?.remove();
        const left = shownM.length - limit;
        if (left <= 0) return;
        const wrap = document.createElement('div');
        wrap.className = 'risu-it-mmore';
        wrap.innerHTML = `<div class="menu_button">Show ${Math.min(200, left)} more</div>${left > 200 ? `<div class="menu_button">Show all ${left}</div>` : ''}`;
        const [more, everything] = wrap.querySelectorAll('.menu_button');
        const add = (n) => {
            const from = limit;
            limit = Math.min(shownM.length, limit + n);
            const tmp = document.createElement('div');
            tmp.innerHTML = shownM.slice(from, limit).map(mRow).join('');
            bindRows(tmp);
            wrap.replaceWith(...tmp.childNodes);
            moreButton();
        };
        more.addEventListener('click', () => add(200));
        everything?.addEventListener('click', () => add(Infinity));
        mList.append(wrap);
    };
    const drawM = () => {
        const q = box.querySelector('.risu-it-mfilter').value.trim().toLowerCase();
        const onlyLinks = box.querySelector('.risu-it-monly').checked, onlyPics = box.querySelector('.risu-it-mpics').checked;
        shownM = others.filter(x => (!onlyLinks || counts.get(x).links) && (!onlyPics || counts.get(x).pics) && (!q || `${x.e.comment ?? ''} ${x.e.content ?? ''}`.toLowerCase().includes(q)))
            .sort((a, b) => counts.get(b).pics - counts.get(a).pics || counts.get(b).links - counts.get(a).links);
        limit = Math.min(shownM.length, Math.max(limit, 200));
        mList.innerHTML = shownM.length ? shownM.slice(0, limit).map(mRow).join('') : `<small>${q ? 'No entry matches.' : 'No other entry has links.'}</small>`;
        mCount.textContent = `${shownM.length} shown · ${extra.size} picked`;
        bindRows(mList);
        moreButton();
    };
    box.querySelector('.risu-it-mfilter').addEventListener('input', drawM);
    box.querySelector('.risu-it-monly').addEventListener('change', drawM);
    box.querySelector('.risu-it-mpics').addEventListener('change', drawM);
    const setShownM = (on) => { for (const x of shownM) { const id = all.indexOf(x); if (counts.get(x).links) pick(id, on); } drawM(); sum(); }; // every match, also the ones not drawn yet
    box.querySelector('.risu-it-mall').addEventListener('click', () => setShownM(true));
    box.querySelector('.risu-it-mnone').addEventListener('click', () => setShownM(false));
    drawM();
    const setShown = (on) => { for (const r of shown()) { const cb = r.querySelector('input'); cb.checked = on; on ? picked.add(Number(r.dataset.k)) : picked.delete(Number(r.dataset.k)); } sum(); };
    box.querySelector('.risu-it-all').addEventListener('click', () => setShown(true));
    box.querySelector('.risu-it-none').addEventListener('click', () => setShown(false));
    // instructions picker: suggestions first, a search over everything
    const gPicked = new Set();
    const gList = box.querySelector('.risu-it-glist');
    const gRow = (x) => `<label class="checkbox_label risu-it-row" data-id="${all.indexOf(x)}"><input type="checkbox" ${gPicked.has(String(all.indexOf(x))) ? 'checked' : ''}><span>${esc(x.e.comment || '(no name)')}</span><small>${esc(x.book)} · ${esc(String(x.e.content ?? '').slice(0, 80))}</small></label>`;
    const drawG = (q) => {
        const hits = q ? all.filter(x => `${x.e.comment ?? ''} ${x.e.content ?? ''}`.toLowerCase().includes(q)).slice(0, 40) : guessGuide.slice(0, 15);
        gList.innerHTML = hits.length ? hits.map(gRow).join('') : `<small>${q ? 'No entry matches.' : 'No entry looks like image instructions; search for one, or add the short entry below.'}</small>`;
        gList.querySelectorAll('.risu-it-row input').forEach(cb => cb.addEventListener('change', () => { const id = cb.closest('.risu-it-row').dataset.id; cb.checked ? gPicked.add(id) : gPicked.delete(id); }));
    };
    box.querySelector('.risu-it-gfilter').addEventListener('input', (e) => drawG(e.target.value.trim().toLowerCase()));
    drawG('');
    sum();
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Continue', cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return null;
    return {
        chosen: [...changes.filter((_, k) => picked.has(k)), ...extra.values()],
        guides: [...gPicked].map(id => all[Number(id)]).filter(Boolean),
        newGuide: box.querySelector('.risu-it-gnew').checked,
        download: box.querySelector('.risu-imgtags-dl').checked,
        aiMode: box.querySelector('.risu-imgtags-ai').value,
        perRequest: (st.imageTagsPerRequest = perRequestSetting(box.querySelector('.risu-imgtags-per').value)),
        atOnce: (st.imageTagsAtOnce = Number(box.querySelector('.risu-imgtags-par').value)),
        batch: (st.imageTagsBatch = Number(box.querySelector('.risu-imgtags-batch').value)),
        wish: (st.imageTagsWish = box.querySelector('.risu-imgtags-wish').value.trim()),
    };
}

/** A copy of an entry with new text, placed right after the original; the original is switched off. */
function copyEntry(data, uid, content, suffix = 'image tags') {
    const orig = data.entries[uid];
    const ids = Object.keys(data.entries).map(Number).filter(Number.isFinite);
    const nid = (ids.length ? Math.max(...ids) : 0) + 1;
    const copy = structuredClone(orig);
    copy.uid = nid;
    copy.comment = `${orig.comment || 'entry'} (${suffix})`;
    copy.content = content;
    copy.disable = false;
    data.entries[nid] = copy;
    orig.disable = true;
    return nid;
}

/**
 * Saves a big lorebook without making one huge string: the body is built
 * from small pieces (a Blob, flushed every 100 entries), so a tablet doesn't
 * need twice the lorebook's size in memory at once. Falls back to
 * SillyTavern's own save if anything about it is unexpected.
 */
export async function saveBook(name, data) {
    const c = ctx();
    let wi = null;
    try { wi = await import('/scripts/world-info.js'); } catch { }
    const small = !data?.entries || Object.keys(data.entries).length < 300;
    if (small || !wi?.worldInfoCache || typeof Blob === 'undefined') return c.saveWorldInfo(name, data, true);
    const chunks = [];
    let parts = ['{"name":', JSON.stringify(name), ',"data":{'];
    const keys = Object.keys(data);
    keys.forEach((k, ki) => {
        if (ki) parts.push(',');
        parts.push(JSON.stringify(k), ':');
        if (k !== 'entries' || !data.entries || typeof data.entries !== 'object') { parts.push(JSON.stringify(data[k]) ?? 'null'); return; }
        parts.push('{');
        const ek = Object.keys(data.entries);
        ek.forEach((id, n) => {
            const v = JSON.stringify(data.entries[id]);
            if (v === undefined) return;
            parts.push(n ? ',' : '', JSON.stringify(id), ':', v);
            if (parts.length > 400) { chunks.push(new Blob(parts)); parts = []; }
        });
        parts.push('}');
    });
    parts.push('}}');
    chunks.push(new Blob(parts));
    parts = null;
    const body = new Blob(chunks, { type: 'application/json' });
    chunks.length = 0;
    const res = await fetch('/api/worldinfo/edit', { method: 'POST', headers: c.getRequestHeaders(), body });
    if (!res.ok) throw new Error(`Saving the lorebook failed (${res.status}).`);
    wi.worldInfoCache.set(name, data);
    try { await c.eventSource.emit(c.eventTypes.WORLDINFO_UPDATED, name, data); } catch { }
}

/** Where a conversion is, kept in localStorage so a page reload can say where it stopped. */
const STEP_KEY = 'risuCompat.imageTagsStep';
function markStep(text) { try { text ? localStorage.setItem(STEP_KEY, JSON.stringify({ text, at: Date.now() })) : localStorage.removeItem(STEP_KEY); } catch { } }
/** After a reload: if a conversion was cut off, say where. */
export function checkInterruptedConversion() {
    let v = null;
    try { v = JSON.parse(localStorage.getItem(STEP_KEY) || 'null'); localStorage.removeItem(STEP_KEY); } catch { }
    if (!v?.text || Date.now() - v.at > 6 * 3600e3) return null;
    toast()?.warning(`The last image tags conversion stopped while ${v.text} (the page reloaded). Batches saved before that are kept; “Find picture lists” shows what's left. Smaller batches use less memory.`, 'Image tags', { timeOut: 0, extendedTimeOut: 0, closeButton: true });
    return v.text;
}

async function convertFlow() {
    const c = ctx();
    const books = await scanBot();
    const changes = books.flatMap(b => b.changes.map(ch => ({ ...ch, book: b.name })));
    if (!books.some(b => Object.keys(b.data.entries ?? {}).length)) { toast()?.info('This bot has no lorebook linked.', 'Image tags'); return; }
    const work = await chooseWork(books, changes);
    if (!work || (!work.chosen.length && !work.guides.length && !work.newGuide)) return;
    try { (await import('./settings.js')).saveSettings(); } catch { }
    work.memory = reviewMemory(); // answers carry over to later batches
    const size = work.batch > 0 ? work.batch : work.chosen.length || 1;
    const parts = [];
    for (let k = 0; k < work.chosen.length; k += size) parts.push(work.chosen.slice(k, k + size));
    if (!parts.length) parts.push([]); // only the instructions
    let total = 0, pictures = 0, failedAll = 0, guidesDone = false;
    try {
        for (let p = 0; p < parts.length; p++) {
            const label = parts.length > 1 ? `batch ${p + 1} of ${parts.length}` : '';
            const r = await convertPart(parts[p], books, work, { label, first: p === 0 });
            if (!r) break; // cancelled: what's saved stays
            total += r.entries; pictures += r.pictures; failedAll += r.failed; guidesDone ||= r.guides;
        }
    } finally { markStep(null); }
    if (!total && !guidesDone) return;
    const msg = `Converted ${pictures} pictures in ${total} entries${guidesDone ? ', and the image instructions' : ''}${parts.length > 1 ? ` (${parts.length} batches)` : ''}. The originals are switched off, not deleted.`;
    if (failedAll) toast()?.warning(`${msg} ${failedAll} picture(s) couldn't be downloaded and stay as links (try “Download linked pictures” later; if none download, turn on enableCorsProxy in SillyTavern's config.yaml).`, 'Image tags', { timeOut: 15000 });
    else toast()?.success(msg, 'Image tags');
}

/** One batch: AI review, compare, save. Returns counts, or null if cancelled. */
async function convertPart(chosen, books, work, { label = '', first = true } = {}) {
    const c = ctx();
    const of = label ? ` (${label})` : '';
    // AI review of the names
    const tricky = chosen.filter(ch => ch.loose || ch.guessed || ch.hasSeq || ch.labeled || ch.unclear.length);
    const toReview = work.aiMode === 'all' ? chosen : work.aiMode === 'tricky' ? tricky : [];
    let reviewed = [];
    markStep(`the AI was reviewing names${of}`);
    if (toReview.length) { reviewed = await reviewAll(toReview, work); if (!reviewed) return null; }
    // names unique across entries (and earlier batches), then the texts
    const taken = new Set((imageList()?.images ?? []).map(i => i.name));
    const rebuild = () => {
        const fixed = uniqueAcross(chosen.map(ch => ch.names), taken);
        chosen.forEach((ch, k) => { ch.names = fixed[k]; const b = buildEntry(ch.before, ch.pics, ch.names, ch.info); ch.images = b.images; ch.newText = b.newText; });
    };
    rebuild();
    // the image instructions, rewritten by the AI (with the first batch)
    const guides = [];
    if (first && work.guides.length) {
        markStep('the AI was rewriting the image instructions');
        const example = chosen[0] ? listBlock(chosen[0].images).slice(0, 2500) : '';
        const t = progressPill('Image tags: rewriting the image instructions…');
        try {
            for (const g of work.guides) {
                try { guides.push({ ...g, before: g.e.content ?? '', after: await rewriteGuide(g.e.content ?? '', example) }); }
                catch (e) { guides.push({ ...g, before: g.e.content ?? '', error: e?.message ?? String(e) }); }
            }
        } finally { t.done(); }
    }
    markStep(`the comparison was open${of}`);
    if (!(await compareAndChoose(reviewed, guides, { title: `Compare and choose${label ? ` · ${label}` : ''}`, okButton: label ? 'Convert this batch' : 'Convert' }))) return null;
    rebuild(); // the choices may have changed names
    const images = chosen.flatMap(ch => ch.images);
    const t = progressPill(`Image tags: saving${of}…`);
    const say = (m) => t.set(`Image tags: ${m}`);
    try {
        const list = imageList() ?? { version: 2, images: [], converted: [] };
        list.converted ??= [];
        markStep(`copying the entries${of}`);
        const touched = new Set();
        for (const ch of chosen) {
            const b = books.find(x => x.name === ch.book);
            const copy = copyEntry(b.data, ch.uid, ch.newText);
            list.converted.push({ book: ch.book, uid: Number(ch.uid), copy, ...(ch.loose ? { loose: true } : {}) });
            touched.add(b);
        }
        const useGuides = guides.filter(g => g.use && g.after);
        for (const g of useGuides) {
            const b = books.find(x => x.name === g.book);
            const copy = copyEntry(b.data, g.uid, g.after, 'image tags instructions');
            list.converted.push({ book: g.book, uid: Number(g.uid), copy });
            touched.add(b);
        }
        if (first && work.newGuide && books[0]) {
            const b = books[0];
            const ids = Object.keys(b.data.entries).map(Number).filter(Number.isFinite);
            const nid = (ids.length ? Math.max(...ids) : 0) + 1;
            b.data.entries[nid] = { uid: nid, key: [], keysecondary: [], comment: 'Image tags (how to show pictures)', content: DEFAULT_GUIDE, constant: true, selective: false, order: 100, position: 0, disable: false, displayIndex: nid, addMemo: true, depth: 4, probability: 100, useProbability: false };
            list.converted.push({ book: b.name, uid: null, copy: nid });
            touched.add(b);
        }
        for (const b of touched) {
            markStep(`saving the lorebook “${b.name}”${of}`);
            say(`saving the lorebook${of}…`);
            await saveBook(b.name, b.data);
        }
        markStep(`saving the picture list${of}`);
        for (const ch of chosen) for (const i of ch.images) i.from = `${ch.book}#${ch.uid}`;
        list.images.push(...images);
        list.disabled = false;
        list.at = Date.now();
        await saveImageList(list);
        for (const b of touched) { try { c.reloadWorldInfoEditor?.(b.name); } catch { } }
        await c.updateWorldInfoList?.();
        // the conversion is saved; now the pictures, one by one, saving as it goes
        let failed = [];
        if (work.download && images.length) {
            markStep(`downloading pictures${of}`);
            failed = await downloadAll(images, (i, n) => say(`downloading pictures ${i}/${n}${of} (the conversion is already saved)`), { save: () => saveImageList({ ...list }) });
        }
        lookupCache = null;
        fixImages(document.getElementById('chat'));
        return { entries: chosen.length, pictures: images.length, failed: failed.length, guides: useGuides.length > 0 };
    } finally {
        t.done();
    }
}

/**
 * Runs the AI review: entries go in batches (several per request) and
 * several requests run at once. Stopping keeps what's done; the rest keep
 * their automatic names. Returns [{ ch, ai?, error? }], or null if stopped
 * before anything came back.
 */
async function reviewAll(list, { perRequest = 5, atOnce = 3, memory: shared = null } = {}) {
    const controller = new AbortController();
    let stopped = false;
    const t = progressPill('AI review: starting…', { onStop: () => { stopped = true; controller.abort(); }, stopLabel: 'Stop the review' });
    // batches: up to perRequest entries and about 16k characters each
    const batches = [];
    let cur = [], size = 0;
    for (const ch of list) {
        const n = ch.before.length;
        if (cur.length && (cur.length >= perRequest || size + n > requestChars(perRequest))) { batches.push(cur); cur = []; size = 0; }
        cur.push(ch); size += n;
    }
    if (cur.length) batches.push(cur);
    const results = new Map();
    const errors = new Map();
    let doneCount = 0, running = 0, next = 0;
    const show = () => t.set(`AI review: ${doneCount}/${list.length} entries done${running ? ` · ${running} request${running === 1 ? '' : 's'} running` : ''}`);
    // one question window at a time (the memory's turn); nothing new starts meanwhile
    const memory = shared ?? reviewMemory();
    const ask = async (ch, qs) => {
        t.hide();
        try { return await askQuestions(ch, qs); } finally { t.show(); show(); }
    };
    const worker = async () => {
        while (next < batches.length && !stopped) {
            await memory.idle();
            if (stopped || next >= batches.length) break;
            const batch = batches[next++];
            running++; show();
            try {
                const r = await reviewBatch(batch, ask, controller.signal, memory);
                for (const ch of batch) { if (r.has(ch)) results.set(ch, r.get(ch)); else errors.set(ch, 'The AI gave no names for this entry.'); }
            } catch (e) {
                if (!stopped) for (const ch of batch) errors.set(ch, e?.message ?? String(e));
            } finally {
                running--;
                doneCount += batch.length;
                show();
            }
        }
    };
    show();
    try {
        await Promise.all(Array.from({ length: Math.max(1, Math.min(atOnce, batches.length)) }, worker));
    } finally {
        t.done();
    }
    if (stopped && !results.size) return null;
    return list.map(ch => results.has(ch) ? { ch, ai: results.get(ch) } : { ch, error: errors.get(ch) ?? 'Not reviewed (the review was stopped).' });
}

/** The picture numbers a question mentions: "#33", "#33 and #34", "#3-#7", "#3 to 7". */
export function mentionedPictures(text, count) {
    const out = new Set();
    for (const m of String(text ?? '').matchAll(/#(\d+)(?:\s*(?:-|–|~|to|through)\s*#?(\d+))?/gi)) {
        const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
        for (let k = Math.min(a, b); k <= Math.max(a, b) && k - Math.min(a, b) < 200; k++) if (k >= 1 && k <= count) out.add(k);
    }
    return out;
}

/** How a picture reads in the entry: its Tags line (and label), e.g. "Kita, dancing · step 2". */
const pictureLabel = (p) => `${p.tags.join(', ')}${p.label ? ` · ${p.label}` : ''}`;

/** Shows the AI's questions about one entry, with the pictures they mean; returns the answers or null. */
async function askQuestions(ch, questions) {
    const c = ctx();
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    const hit = new Set(questions.flatMap(q => [...mentionedPictures(q, ch.pics.length)]));
    // in the question itself, "#33" also says which picture that is
    const explain = (q) => esc(q).replace(/#(\d+)/g, (m, n) => { const p = ch.pics[Number(n) - 1]; return p ? `<mark title="${esc(ch.names[Number(n) - 1])}">${m} (${esc(pictureLabel(p))})</mark>` : m; });
    box.innerHTML = `<h3>The AI asks about “${esc(ch.comment || 'entry')}”</h3>
${questions.map((q, k) => `<p><b>${k + 1}.</b> ${explain(q)}</p><textarea class="text_pole" rows="2" data-k="${k}" placeholder="Your answer (empty: let it decide)"></textarea>`).join('')}
<details class="risu-it-pics" ${hit.size ? 'open' : ''}><summary>The entry's ${ch.pics.length} pictures${hit.size ? ` (the ${hit.size} it asks about are highlighted)` : ''}</summary>
<div class="risu-it-picgrid">${ch.pics.map((p, k) => { const show = hit.has(k + 1) || (!hit.size && k < 6); return `<div class="risu-it-pic${hit.has(k + 1) ? ' risu-it-hit' : ''}" data-n="${k + 1}"><img loading="lazy" decoding="async" referrerpolicy="no-referrer" ${show ? `src="${esc(p.url)}"` : `data-src="${esc(p.url)}"`} alt=""><div><b>#${k + 1}</b> ${esc(pictureLabel(p))}<br><small>${esc(ch.names[k])}</small></div></div>`; }).join('')}</div>
${ch.pics.length > (hit.size || 6) ? `<div class="menu_button risu-it-showall">Show all ${ch.pics.length} pictures</div>` : ''}
</details>
<details><summary>The entry's text</summary><pre class="risu-it-entrytext">${esc(ch.before)}</pre></details>`;
    // bring the first picture it asks about into view
    setTimeout(() => box.querySelector('.risu-it-hit')?.scrollIntoView({ block: 'nearest' }), 100);
    box.querySelector('.risu-it-showall')?.addEventListener('click', (e) => { box.querySelectorAll('img[data-src]').forEach(i => { i.src = i.dataset.src; i.removeAttribute('data-src'); }); e.currentTarget.remove(); });
    const r = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Answer', cancelButton: 'Let it decide', wide: true, allowVerticalScrolling: true });
    const answers = [...box.querySelectorAll('textarea')].map(x => x.value.trim());
    // big (4k) pictures: let them go right away instead of when the page feels like it
    box.querySelectorAll('img').forEach(i => { i.removeAttribute('src'); });
    box.replaceChildren();
    return r === c.POPUP_RESULT.AFFIRMATIVE ? answers : null;
}

/** Asks the AI to change an entry's names the way the user says. Returns the new names. */
export async function reviseEntry(ch, current, request, signal) {
    const prompt = `${entryPrompt('E1', { ...ch, names: current })}\n\nTHE USER WANTS: ${request}\nChange the names of E1 accordingly. List only the names you change. No questions.`;
    const reply = await sendRisuRequest([{ role: 'system', content: aiSystem() }, { role: 'user', content: prompt }], 'assistant', { maxTokens: Number(getSettings().assistantMaxTokens) || 8000, signal });
    const r = readBatch(reply, ['E1']);
    const d = r.done.get('E1') ?? { names: {}, notes: '' };
    return { names: mergeNames(current, d.names), notes: d.notes };
}

/** Asks the AI to change its rewrite of the image instructions. */
async function reviseGuide(before, current, request, signal) {
    const reply = await sendRisuRequest([
        { role: 'system', content: GUIDE_SYSTEM },
        { role: 'user', content: `INSTRUCTIONS (original):\n${before}\n\nYOUR REWRITE SO FAR:\n${current}\n\nTHE USER WANTS: ${request}\nReply with the new instructions only.` },
    ], 'assistant', { maxTokens: Number(getSettings().assistantMaxTokens) || 8000, signal });
    return String(reply ?? '').replace(/^```\w*\n?|```\s*$/g, '').trim();
}

/**
 * Before / automatic / AI side by side, with "ask for changes" under each.
 * The choice per entry goes into ch.names; the instructions get .use/.after.
 */
async function compareAndChoose(reviewed, guides = [], { okButton = 'Convert', title = 'Compare and choose' } = {}) {
    const c = ctx();
    if (!reviewed.length && !guides.length) return true;
    const box = document.createElement('div');
    box.className = 'risu-imgtags';
    const block = (ch, names) => listBlock(buildEntry(ch.before, ch.pics, names, ch.info).images.filter((_, k) => !ch.hidden?.has(k)));
    const reused = reviewed.filter(x => x.ai?.applied);
    box.innerHTML = `<h3>${esc(title)}</h3><p>Nothing is saved until you press ${esc(okButton)}. Under each entry you can tell the AI what to change, as often as you like.</p>
${reviewed.map(({ ch, ai, error }, k) => `<div class="risu-imgtags-review" data-k="${k}">
  <b>${esc(ch.comment || 'entry')}</b> <small>(${ch.pics.length} pictures${ch.guessed ? `, <b>${ch.guessed} guessed</b> from links in an unusual format: check them` : ''}${ch.otherLinks ? `, ${ch.otherLinks} other link${ch.otherLinks === 1 ? '' : 's'} left as ${ch.otherLinks === 1 ? 'it is' : 'they are'}` : ''}, ${esc(ch.book)})</small>
  ${error ? `<p class="risu-imgtags-err">${esc(error)}${/stopped/i.test(error) ? '' : ' The automatic names are used.'}</p>` : ''}
  <div class="risu-imgtags-cmp3">
    <div><b>Original</b><pre>${esc(ch.before.slice(0, 1200))}${ch.before.length > 1200 ? '\n…' : ''}</pre></div>
    <div><label class="checkbox_label"><input type="radio" name="risu-pick-${k}" value="auto" ${ai ? '' : 'checked'}><b>${esc(ch.currentLabel ?? 'Automatic')}</b></label><pre>${esc(block(ch, ch.names))}</pre></div>
    <div class="risu-it-aicol"><label class="checkbox_label"><input type="radio" name="risu-pick-${k}" value="ai" ${ai ? 'checked' : 'disabled'}><b>AI</b></label><small class="risu-it-ainote">${esc(ai ? `${ai.notes ?? ''}${ai.applied ? ` (Used your earlier answer: ${ai.applied}.)` : ''}` : 'Not reviewed: ask below.')}</small><pre class="risu-it-aipre">${ai ? esc(block(ch, ai.names)) : ''}</pre></div>
  </div>
  <div class="risu-it-ask"><textarea class="text_pole" rows="1" placeholder="Ask for changes, e.g. “the bath pictures are one sequence” or “use blush, not blushing”"></textarea><div class="menu_button risu-it-askbtn">Ask the AI</div></div>
  <div class="risu-it-asknote"></div>
</div>`).join('')}
${guides.map((g, k) => `<div class="risu-imgtags-review">
  <b>Image instructions: ${esc(g.e.comment || 'entry')}</b> <small>(${esc(g.book)})</small>
  ${g.error ? `<p class="risu-imgtags-err">The AI couldn't rewrite it: ${esc(g.error)}. It stays as it is.</p>` : `<label class="checkbox_label"><input type="checkbox" class="risu-guide-use" data-k="${k}" checked><span>Use the new version (the old entry is switched off, not changed)</span></label>`}
  <div class="risu-imgtags-cmp">
    <div><b>Before</b><pre>${esc(g.before.slice(0, 3000))}</pre></div>
    ${g.after ? `<div><b>After</b> <small>(you can edit it)</small><textarea class="text_pole risu-guide-text" data-k="${k}" rows="10">${esc(g.after)}</textarea>
      <div class="risu-it-ask"><textarea class="text_pole risu-guide-ask" data-k="${k}" rows="1" placeholder="Ask for changes to the instructions"></textarea><div class="menu_button risu-guide-askbtn" data-k="${k}">Ask the AI</div></div><div class="risu-it-asknote risu-guide-note" data-k="${k}"></div></div>` : ''}
  </div>
</div>`).join('')}
${reused.length ? `<div class="risu-imgtags-review risu-it-reused"><b>Notes: answers reused</b><p>These entries weren't asked about again; the AI applied an answer you gave for another entry.</p><ul>${reused.map(({ ch, ai }) => `<li><b>${esc(ch.comment || 'entry')}</b>: ${esc(ai.applied)}</li>`).join('')}</ul></div>` : ''}`;
    // ask for changes: names
    box.querySelectorAll('.risu-imgtags-review[data-k]').forEach(row => {
        const item = reviewed[Number(row.dataset.k)];
        const btn = row.querySelector('.risu-it-askbtn');
        const ta = row.querySelector('.risu-it-ask textarea');
        const note = row.querySelector('.risu-it-asknote');
        btn.addEventListener('click', async () => {
            const req = ta.value.trim();
            if (!req || btn.classList.contains('disabled')) return;
            btn.classList.add('disabled'); note.textContent = 'Asking the AI…';
            try {
                const r = await reviseEntry(item.ch, item.ai?.names ?? item.ch.names, req);
                item.ai = r;
                row.querySelector('.risu-it-aipre').textContent = block(item.ch, r.names);
                row.querySelector('.risu-it-ainote').textContent = r.notes || 'Changed as asked.';
                const radio = row.querySelector('input[value="ai"]');
                radio.disabled = false; radio.checked = true;
                note.textContent = `Done: “${req}”`; ta.value = '';
            } catch (e) { note.textContent = `Didn't work: ${e?.message ?? e}`; }
            finally { btn.classList.remove('disabled'); }
        });
    });
    // ask for changes: instructions
    box.querySelectorAll('.risu-guide-askbtn').forEach(btn => btn.addEventListener('click', async () => {
        const k = Number(btn.dataset.k);
        const ta = box.querySelector(`.risu-guide-ask[data-k="${k}"]`);
        const out = box.querySelector(`.risu-guide-text[data-k="${k}"]`);
        const note = box.querySelector(`.risu-guide-note[data-k="${k}"]`);
        const req = ta.value.trim();
        if (!req || btn.classList.contains('disabled')) return;
        btn.classList.add('disabled'); note.textContent = 'Asking the AI…';
        try { out.value = await reviseGuide(guides[k].before, out.value, req); note.textContent = `Done: “${req}”`; ta.value = ''; }
        catch (e) { note.textContent = `Didn't work: ${e?.message ?? e}`; }
        finally { btn.classList.remove('disabled'); }
    }));
    const r = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton, cancelButton: 'Cancel', wide: true, large: true, allowVerticalScrolling: true });
    if (r !== c.POPUP_RESULT.AFFIRMATIVE) return false;
    reviewed.forEach((item, k) => {
        const pick = box.querySelector(`input[name="risu-pick-${k}"]:checked`)?.value;
        if (pick === 'ai' && item.ai) item.ch.names = item.ai.names;
    });
    guides.forEach((g, k) => {
        g.use = !!box.querySelector(`.risu-guide-use[data-k="${k}"]`)?.checked;
        const edited = box.querySelector(`.risu-guide-text[data-k="${k}"]`)?.value;
        if (edited != null) g.after = edited.trim();
    });
    box.replaceChildren(); // let the browser drop the big screen before saving
    return true;
}

/**
 * After converting: go over converted entries again (from their switched-off
 * originals), ask the AI for changes, and write the result into their copies.
 */
async function reviewAgainFlow() {
    const c = ctx();
    const list = imageList();
    const done = (list?.converted ?? []).filter(x => x.uid != null);
    if (!done.length) { toast()?.info('No converted picture lists yet.', 'Image tags'); return; }
    const books = new Map();
    const items = [];
    for (const x of done) {
        if (!books.has(x.book)) books.set(x.book, await c.loadWorldInfo(x.book));
        const data = books.get(x.book);
        const orig = data?.entries?.[x.uid], copy = data?.entries?.[x.copy];
        if (!orig || !copy) continue;
        const plan = replan(x, orig);
        if (!plan) continue; // the instructions entry, or not a picture list
        const imgs = entryImages(list, x, plan.pics);
        const names = plan.pics.map((p, k) => imgs[k]?.name ?? plan.names[k]);
        const hidden = new Set(imgs.map((i, k) => (i?.dupOf ? k : -1)).filter(k => k >= 0));
        items.push({ x, imgs, hidden, ch: { ...plan, hidden, uid: x.uid, book: x.book, comment: orig.comment ?? '', before: orig.content, names, currentLabel: 'Now' } });
    }
    if (!items.length) { toast()?.info('The converted entries couldn\'t be matched to their originals.', 'Image tags'); return; }
    // which ones to look at
    const pickBox = document.createElement('div');
    pickBox.className = 'risu-imgtags';
    const st = getSettings();
    pickBox.innerHTML = `<h3>Review converted entries</h3><p>Choose the entries to go over again. You'll see their names as they are now next to the AI's, and can still ask for changes per entry before saving.</p>
<div class="risu-imgtags-bar"><input type="search" class="text_pole risu-it-filter" placeholder="Search…">
  <div class="menu_button risu-it-all">Select shown</div><div class="menu_button risu-it-none">Clear shown</div></div>
<div class="risu-it-count"><small>0 chosen</small></div>
<label class="checkbox_label"><input type="checkbox" class="risu-ra-ai" checked><span><b>Let the AI redo the names of all chosen entries first</b> (in batches, like the conversion; your answers to its questions are reused)</span></label>
<label><input type="number" class="text_pole risu-ra-per" min="1" max="100" step="1" value="${perRequestSetting(st.imageTagsPerRequest)}" style="width:5em"> entries per request</label>
<label>In batches of: <select class="text_pole risu-ra-batch">${[[10, '10 entries'], [25, '25 entries'], [50, '50 entries'], [100, '100 entries'], [0, 'everything at once']].map(([n, t]) => `<option value="${n}" ${n === ([0, 10, 25, 50, 100].includes(Number(st.imageTagsBatch)) ? Number(st.imageTagsBatch) : 25) ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
<small>Each batch is redone, compared and saved before the next one starts, so a crash or reload only loses the batch it was on.</small>
<label>What the AI should do (optional; also saved as your wishes for the names):<textarea class="text_pole risu-ra-wish" rows="2" placeholder="e.g. make the tags more descriptive: expression, outfit, place, who else is there">${esc(st.imageTagsWish ?? '')}</textarea></label>
<div class="risu-it-list">${items.map((it, k) => `<label class="checkbox_label risu-it-row" data-k="${k}" data-find="${esc(`${it.ch.comment} ${it.x.book}`.toLowerCase())}"><input type="checkbox"><span>${esc(it.ch.comment || '(no name)')}</span><small>${it.ch.pics.length} pictures</small></label>`).join('')}</div>`;
    pickBox.querySelector('.risu-it-filter').addEventListener('input', (e) => { const q = e.target.value.trim().toLowerCase(); pickBox.querySelectorAll('.risu-it-row').forEach(r => { r.style.display = !q || r.dataset.find.includes(q) ? '' : 'none'; }); });
    const countEl = pickBox.querySelector('.risu-it-count');
    const recount = () => { const sel = [...pickBox.querySelectorAll('.risu-it-row input:checked')].map(cb => items[Number(cb.closest('.risu-it-row').dataset.k)]); countEl.innerHTML = `<small>${sel.length} chosen · ${sel.reduce((n, it) => n + it.ch.pics.length, 0)} pictures</small>`; };
    pickBox.querySelectorAll('.risu-it-row input').forEach(cb => cb.addEventListener('change', recount));
    const setShown = (on) => { pickBox.querySelectorAll('.risu-it-row').forEach(r => { if (r.style.display !== 'none') r.querySelector('input').checked = on; }); recount(); };
    pickBox.querySelector('.risu-it-all').addEventListener('click', () => setShown(true));
    pickBox.querySelector('.risu-it-none').addEventListener('click', () => setShown(false));
    const ok = await c.callGenericPopup(pickBox, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Continue', cancelButton: 'Cancel', wide: true, allowVerticalScrolling: true });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const chosen = [...pickBox.querySelectorAll('.risu-it-row input:checked')].map(cb => items[Number(cb.closest('.risu-it-row').dataset.k)]);
    if (!chosen.length) return;
    const redo = pickBox.querySelector('.risu-ra-ai').checked;
    st.imageTagsWish = pickBox.querySelector('.risu-ra-wish').value.trim();
    st.imageTagsPerRequest = perRequestSetting(pickBox.querySelector('.risu-ra-per').value);
    try { (await import('./settings.js')).saveSettings(); } catch { }
    const size = [0, 10, 25, 50, 100].includes(Number(st.imageTagsBatch)) ? Number(st.imageTagsBatch) : 25;
    const batch = Number(pickBox.querySelector('.risu-ra-batch')?.value ?? size);
    st.imageTagsBatch = batch;
    const step = batch > 0 ? batch : chosen.length;
    const parts = [];
    for (let k = 0; k < chosen.length; k += step) parts.push(chosen.slice(k, k + step));
    const memory = reviewMemory(); // answers carry over between batches
    let saved = 0;
    try {
        for (let n = 0; n < parts.length; n++) {
            const of = parts.length > 1 ? ` (batch ${n + 1} of ${parts.length})` : '';
            let reviewed = parts[n].map(it => ({ ch: it.ch }));
            if (redo) {
                markStep(`the AI was redoing names${of}`);
                const per = perRequestSetting(st.imageTagsPerRequest);
                const par = [1, 2, 3, 4].includes(Number(st.imageTagsAtOnce)) ? Number(st.imageTagsAtOnce) : 3;
                const r = await reviewAll(parts[n].map(it => it.ch), { perRequest: per, atOnce: par, memory });
                if (!r) break;
                reviewed = r;
            }
            markStep(`the comparison was open${of}`);
            if (!(await compareAndChoose(reviewed, [], { okButton: parts.length > 1 ? 'Save this batch' : 'Save', title: `Review converted entries${parts.length > 1 ? ` · batch ${n + 1} of ${parts.length}` : ''}` }))) break;
            reviewed = null;
            await saveReviewed(parts[n], books, list, of);
            saved += parts[n].length;
        }
    } finally { markStep(null); }
    if (saved) toast()?.success(`Saved ${saved} entr${saved === 1 ? 'y' : 'ies'}${parts.length > 1 ? ` (${Math.ceil(saved / step)} of ${parts.length} batches)` : ''}.`, 'Image tags');
}

/** Writes the chosen names of some reviewed entries into their copies and the picture list (names stay unique in the bot). */
async function saveReviewed(chosen, books, list, of = '') {
    const c = ctx();
    markStep(`saving the names${of}`);
    for (const it of chosen) {
        const others = new Set(list.images.filter(i => !it.imgs.includes(i)).map(i => i.name));
        it.ch.names = uniqueAcross([it.ch.names], others)[0];
        const b = buildEntry(it.ch.before, it.ch.pics, it.ch.names, it.ch.info, it.hidden, it.x.drop);
        const copyEntry_ = books.get(it.x.book).entries[it.x.copy];
        if (it.x.pinned) {
            // fixed by the AI check: keep its text, only swap the renamed names
            let t = copyEntry_.content ?? '';
            b.images.forEach((img, k) => { const old = it.imgs[k]; if (old && !old.dupOf && old.name !== img.name) t = renameInText(t, old.name, img.name); });
            copyEntry_.content = t;
        } else copyEntry_.content = b.newText;
        b.images.forEach((img, k) => {
            const old = it.imgs[k];
            if (!old) { list.images.push({ ...img, from: fromKey(it.x) }); return; }
            if (old.dupOf) return; // merged duplicates keep their name
            if (old.name !== img.name) for (const o of list.images) if (o.dupOf === old.name) o.dupOf = img.name;
            Object.assign(old, { name: img.name, char: img.char, tags: img.tags, label: img.label, from: fromKey(it.x) });
        });
    }
    for (const [name, data] of books) {
        if (!chosen.some(it => it.x.book === name)) continue;
        markStep(`saving the lorebook “${name}”${of}`);
        await saveBook(name, data);
        try { c.reloadWorldInfoEditor?.(name); } catch { }
    }
    markStep(`saving the picture list${of}`);
    await saveImageList({ ...list });
    lookupCache = null;
}

async function downloadFlow() {
    const list = imageList();
    if (!list) return;
    const ac = new AbortController();
    const t = progressPill('Image tags: downloading…', { onStop: () => ac.abort(), stopLabel: 'Stop downloading (what\'s done is kept)' });
    let failed;
    try {
        failed = await downloadAll(list.images, (i, n) => t.set(`Image tags: downloading pictures ${i}/${n}`), { save: () => saveImageList({ ...list, images: list.images }), signal: ac.signal });
    } finally { t.done(); lookupCache = null; }
    if (ac.signal.aborted) toast()?.info('Stopped. The pictures downloaded so far are kept; the rest stay links.', 'Image tags');
    else if (failed.length) toast()?.warning(`${failed.length} picture(s) couldn't be downloaded and stay as links.`, 'Image tags');
    else toast()?.success('All pictures are on your server now.', 'Image tags');
}

async function toggleFlow() {
    const list = imageList();
    if (!list) return;
    await saveImageList({ ...list, disabled: !list.disabled });
    toast()?.info(list.disabled ? 'Image tags are on again.' : 'Image tags are off for this bot (the converted lorebook stays).', 'Image tags');
    ctx().reloadCurrentChat?.();
}

async function restoreFlow() {
    const c = ctx();
    const list = imageList();
    if (!list) return;
    const ok = await c.callGenericPopup('<h3>Restore the original lorebook?</h3><p>The converted copies are removed and the original entries are switched back on. Image tags are turned off. Downloaded pictures stay on your server (Clean up can remove them later); you can convert again any time.</p>', c.POPUP_TYPE.CONFIRM, '', { okButton: 'Restore', cancelButton: 'Cancel' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    const byBook = new Map();
    for (const x of list.converted ?? []) (byBook.get(x.book) ?? byBook.set(x.book, []).get(x.book)).push(x);
    for (const [name, items] of byBook) {
        const data = await c.loadWorldInfo(name);
        if (!data?.entries) continue;
        for (const x of items) {
            delete data.entries[x.copy];
            if (x.uid != null && data.entries[x.uid]) data.entries[x.uid].disable = false;
        }
        await c.saveWorldInfo(name, data, true);
        try { c.reloadWorldInfoEditor?.(name); } catch { }
    }
    // older conversions (before copies): a whole-book copy was kept
    for (const [name, copy] of Object.entries(list.backups ?? {})) {
        const data = await c.loadWorldInfo(copy);
        if (data?.entries) await c.saveWorldInfo(name, data, true);
    }
    await saveImageList({ ...list, images: [], converted: [], backups: {}, disabled: true });
    await c.updateWorldInfoList?.();
    toast()?.success('The original entries are back.', 'Image tags');
}

/* ------------------------------------------------------------------ */
/* Packs: converted entries + picture list + pictures, to share        */
/* ------------------------------------------------------------------ */
export const __test = { convert: () => convertFlow(), packBytes: () => packBytes(), restore: () => restoreFlow(), reviewAll: (l, o) => reviewAll(l, o), again: () => reviewAgainFlow(), chatLinks: () => chatLinksFlow(), dupes: () => dupesFlow(), cleanup: () => cleanupFlow(), verify: () => verifyFlow(), browse: () => browseFlow(), aicheck: () => aiCheckFlow(), chatUndo: () => chatUndoFlow(), compare: (r, g, o) => compareAndChoose(r, g, o), packFromFiles: (l) => packFromFiles(l) };

async function exportPack() {
    const char = getCurrentSTCharacter();
    if (!imageList(char)) return;
    const t = progressPill('Image tags: packing…');
    let bytes;
    try { bytes = await packBytes((i, n) => t.set(`Image tags: packing pictures ${i}/${n}`)); }
    finally { t.done(); }
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${String(char.name).replace(/[\\/:*?"<>|]/g, '_')} image tags.zip`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast()?.success(`Saved ${a.download} (${(bytes.length / 1048576).toFixed(1)} MB).`, 'Image tags');
}

/**
 * Opens the file picker. Must be called right in a tap's handler: iPad Safari
 * only opens it then. No file-type filter (Safari greys out .zip files with
 * one); several files are allowed, for a pack the Files app has unzipped.
 */
function pickFiles() {
    return new Promise((res) => {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.multiple = true;
        inp.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.append(inp);
        const done = (v) => { res(v); inp.remove(); };
        inp.addEventListener('change', () => done(inp.files?.length ? [...inp.files] : null));
        inp.addEventListener('cancel', () => done(null));
        inp.click();
    });
}

/** The pack's files: from its .zip, or from its unzipped files (manifest.json and the pictures). */
async function packFromFiles(list) {
    if (!list?.length) return null;
    const zipFile = list.find(f => /\.zip$/i.test(f.name)) ?? (list.length === 1 ? list[0] : null);
    if (zipFile) {
        const bytes = new Uint8Array(await zipFile.arrayBuffer());
        if (isZip(bytes)) return unzip(bytes);
    }
    const man = list.find(f => /manifest\.json$/i.test(f.name));
    if (!man) throw new Error('Pick the image tags pack (.zip), or the manifest.json and pictures of an unzipped one.');
    const files = new Map([['manifest.json', new Uint8Array(await man.arrayBuffer())]]);
    for (const f of list) if (f !== man) files.set(`images/${f.name}`, new Uint8Array(await f.arrayBuffer()));
    return files;
}

/** Builds the pack's bytes (exportPack downloads them). Only the conversion: no lorebooks, so your own edits don't travel. */
async function packBytes(onProgress) {
    const c = ctx();
    const char = getCurrentSTCharacter();
    const list = imageList(char);
    if (!list) return null;
    const files = [];
    const seen = new Map();
    const manifest = { kind: 'risucompat-image-tags', version: 3, bot: char.name, images: [], converted: [], guides: [], format: list.format ?? null };
    let i = 0;
    for (const img of list.images) {
        onProgress?.(++i, list.images.length);
        let file = '';
        if (!/^https?:/i.test(img.url)) {
            file = seen.get(img.url) ?? '';
            if (!file) {
                try {
                    const r = await fetch(img.url);
                    if (r.ok) {
                        file = `images/${seen.size + 1}.${(img.url.split('.').pop() || 'png').toLowerCase()}`;
                        files.push([file, new Uint8Array(await r.arrayBuffer())]);
                        seen.set(img.url, file);
                    }
                } catch { }
            }
        }
        manifest.images.push({ name: img.name, char: img.char, label: img.label, tags: img.tags, orig: img.orig, file, ...(img.dupOf ? { dupOf: img.dupOf } : {}), ...(img.from ? { from: img.from } : {}), ...(img.fp ? { fp: img.fp } : {}) });
    }
    const { entries, guides, orphans } = await loadConverted(list);
    for (const o of orphans) manifest.converted.push({ book: o.x.book, uid: o.x.uid, comment: String(o.copy.comment ?? '').replace(/ \(image tags\)$/, ''), hash: null, pinned: true, text: o.copy.content ?? '', ...(o.x.loose ? { loose: true } : {}) });
    for (const e of entries) manifest.converted.push({ book: e.x.book, uid: e.x.uid, comment: e.orig.comment ?? '', hash: textHash(e.orig.content), ...(e.x.loose ? { loose: true } : {}), ...(e.x.drop?.length ? { drop: e.x.drop } : {}), ...(e.x.pinned ? { pinned: true, text: e.copy.content ?? '' } : {}) });
    for (const g of guides) manifest.guides.push({ book: g.x.book, uid: g.x.uid, comment: g.orig?.comment ?? '', hash: g.orig ? textHash(g.orig.content) : null, entry: g.copy });
    files.unshift(['manifest.json', new TextEncoder().encode(JSON.stringify(manifest))]);
    return zipStore(files);
}

/** The entry in `data` that a pack's record means: same uid and text/name, else the same text, else the same name. */
function findOriginal(data, r) {
    const E = data?.entries ?? {};
    const byUid = r.uid != null ? E[r.uid] : null;
    if (byUid && (textHash(byUid.content) === r.hash || (byUid.comment ?? '') === r.comment)) return byUid;
    if (!r.hash && !r.comment) return null; // nothing to tell it by
    const all = Object.values(E);
    return all.find(e => r.hash && textHash(e.content) === r.hash) ?? (r.comment ? all.filter(e => (e.comment ?? '') === r.comment).sort((a, b) => !!a.disable - !!b.disable)[0] : null) ?? null;
}

/**
 * Applies a pack to the open bot: the conversion is redone on the bot's own
 * entries (copies, originals switched off) with the pack's names, and the
 * pictures are added. Returns a report.
 */
export async function applyPack(input) {
    const c = ctx();
    const char = getCurrentSTCharacter();
    let files = input instanceof Map ? input : null;
    if (!files) {
        if (!isZip(input)) throw new Error('That isn\'t an image tags pack (.zip).');
        files = await unzip(input);
    }
    const raw = files.get('manifest.json');
    if (!raw) throw new Error('No manifest.json in the pack.');
    const m = JSON.parse(new TextDecoder().decode(raw));
    if (m.kind !== 'risucompat-image-tags') throw new Error('That isn\'t an image tags pack.');
    // older packs carried whole lorebooks: take only the conversion from them
    let records = m.converted ?? [], guides = m.guides ?? [];
    if ((m.version ?? 1) < 3) {
        const recs = [];
        guides = [];
        for (const x of records) {
            const b = m.books?.[x.book];
            const orig = x.uid != null ? b?.entries?.[x.uid] : null, copy = b?.entries?.[x.copy];
            if (!copy) continue;
            if (orig && replan(x, orig)) recs.push({ book: x.book, uid: x.uid, comment: orig.comment ?? '', hash: textHash(orig.content), loose: x.loose, drop: x.drop });
            else guides.push({ book: x.book, uid: x.uid, comment: orig?.comment ?? '', hash: orig ? textHash(orig.content) : null, entry: copy });
        }
        records = recs;
    }
    const list = imageList(char) ?? { version: 2, images: [], converted: [] };
    list.converted ??= [];
    if (m.format) list.format = m.format;
    const fmt = { ...DEFAULT_FORMAT, ...(list.format ?? {}) };
    // pictures in the pack → uploaded once
    const urls = new Map();
    for (const img of m.images ?? []) {
        if (img.file && files.has(img.file) && !urls.has(img.file)) {
            try { urls.set(img.file, await uploadAsset(files.get(img.file), img.file.split('.').pop())); } catch { }
        }
    }
    const urlOf = (img) => urls.get(img.file) ?? img.orig;
    const mine = await characterBooks(char);
    if (!mine.length) throw new Error('This bot has no lorebook linked. Import its lorebook first (SillyTavern asks when you import the bot), then the pack.');
    const books = new Map();
    const load = async (name) => { if (!books.has(name)) books.set(name, await c.loadWorldInfo(name)); return books.get(name); };
    // the pack's lorebook names may differ here ("Bot (1)"): use the linked book where its entries are
    const targets = new Map();
    for (const name of new Set([...records, ...guides].map(r => r.book))) {
        if (mine.includes(name)) { targets.set(name, name); continue; }
        let best = mine[0], hits = -1;
        for (const b of mine) {
            const d = await load(b);
            const n = [...records, ...guides].filter(r => r.book === name && d && findOriginal(d, r)).length;
            if (n > hits) { best = b; hits = n; }
        }
        targets.set(name, best);
    }
    const target = (name) => targets.get(name) ?? mine[0];
    const report = { applied: [], already: [], missing: [], changed: [], guides: 0 };
    const packList = { images: m.images ?? [] };
    formatOverride = fmt;
    try {
        for (const r of records) {
            const name = target(r.book);
            const data = await load(name);
            const orig = data ? findOriginal(data, r) : null;
            if (!orig) { report.missing.push(r.comment || `entry ${r.uid}`); continue; }
            const copyName = `${orig.comment || 'entry'} (image tags)`;
            if (orig.disable && Object.values(data.entries).some(e => e.comment === copyName && !e.disable)) { report.already.push(r.comment); continue; }
            const plan = r.loose ? planLoose(orig.content ?? '', orig.comment ?? '') : planEntry(orig.content ?? '');
            if (!plan) { report.missing.push(r.comment || `entry ${r.uid}`); continue; }
            const imgs = entryImages(packList, r, plan.pics);
            const names = uniqueAcross([plan.pics.map((p, k) => imgs[k]?.name ?? plan.names[k])], new Set(list.images.map(i => i.name).filter(n => !imgs.some(i => i?.name === n))))[0];
            const hidden = new Set(imgs.map((i, k) => (i?.dupOf ? k : -1)).filter(k => k >= 0));
            const b = buildEntry(orig.content, plan.pics, names, plan.info, hidden, r.drop);
            const uid = Object.entries(data.entries).find(([, e]) => e === orig)[0];
            // an entry fixed by the AI check keeps its text, if the original is the same one
            const keepText = r.pinned && r.text && (r.hash ? textHash(orig.content) === r.hash : true);
            const copy = copyEntry(data, uid, keepText ? r.text : b.newText);
            list.converted.push({ book: name, uid: Number(uid), copy, ...(r.loose ? { loose: true } : {}), ...(r.drop?.length ? { drop: r.drop } : {}), ...(keepText ? { pinned: true } : {}) });
            const from = `${name}#${uid}`;
            b.images.forEach((img, k) => {
                const p = imgs[k];
                list.images.push({ ...img, ...(p ? { label: p.label ?? img.label, url: urlOf(p), ...(p.dupOf ? { dupOf: p.dupOf } : {}), ...(p.fp ? { fp: p.fp } : {}) } : {}), from });
            });
            if (keepText) for (const p of packList.images.filter(i => i.from === `${r.book}#${r.uid}` && !imgs.includes(i))) list.images.push({ name: p.name, char: p.char, label: p.label, tags: p.tags ?? [], orig: p.orig, url: urlOf(p), from });
            if (r.hash && textHash(orig.content) !== r.hash) report.changed.push(r.comment || orig.comment);
            report.applied.push(r.comment || orig.comment);
            data.__touched = true;
        }
    } finally { formatOverride = null; }
    for (const g of guides) {
        const name = target(g.book);
        const data = await load(name);
        if (!data?.entries) continue;
        const suffix = 'image tags instructions';
        if (g.uid == null) {
            if (Object.values(data.entries).some(e => e.comment === g.entry?.comment && e.content === g.entry?.content)) continue;
            const ids = Object.keys(data.entries).map(Number).filter(Number.isFinite);
            const nid = (ids.length ? Math.max(...ids) : 0) + 1;
            data.entries[nid] = { ...structuredClone(g.entry), uid: nid, displayIndex: nid, disable: false };
            list.converted.push({ book: name, uid: null, copy: nid });
        } else {
            const orig = findOriginal(data, g);
            if (!orig) { report.missing.push(`${g.comment || 'instructions'} (instructions)`); continue; }
            if (orig.disable && Object.values(data.entries).some(e => e.comment === `${orig.comment || 'entry'} (${suffix})`)) continue;
            const uid = Object.entries(data.entries).find(([, e]) => e === orig)[0];
            const copy = copyEntry(data, uid, g.entry?.content ?? '', suffix);
            list.converted.push({ book: name, uid: Number(uid), copy });
        }
        report.guides++;
        data.__touched = true;
    }
    for (const [name, data] of books) {
        if (!data?.__touched) continue;
        delete data.__touched;
        await saveBook(name, data);
        try { c.reloadWorldInfoEditor?.(name); } catch { }
    }
    list.disabled = false;
    list.at = Date.now();
    await saveImageList(list);
    await c.updateWorldInfoList?.();
    return { ...report, images: list.images.length };
}

async function importPack(picked = null) {
    const chosenFiles = await (picked ?? pickFiles());
    if (!chosenFiles) return;
    const t = progressPill('Image tags: applying the pack…');
    let r;
    try { r = await applyPack(await packFromFiles(chosenFiles)); } finally { t.done(); }
    fixImages(document.getElementById('chat'));
    const c = ctx();
    const li = (a) => `<ul>${a.slice(0, 30).map(x => `<li>${esc(x)}</li>`).join('')}${a.length > 30 ? `<li>… and ${a.length - 30} more</li>` : ''}</ul>`;
    await c.callGenericPopup(`<h3>Pack applied</h3><p><b>${r.applied.length}</b> entr${r.applied.length === 1 ? 'y' : 'ies'} converted${r.guides ? `, image instructions added` : ''}${r.already.length ? `; ${r.already.length} were already converted` : ''}. The originals are switched off, not changed.</p>
${r.changed.length ? `<p><b>${r.changed.length}</b> entr${r.changed.length === 1 ? 'y differs' : 'ies differ'} from the one the pack was made from. This bot's own text was used; pictures not in the pack got automatic names (Review converted entries can fix them):</p>${li(r.changed)}` : ''}
${r.missing.length ? `<p><b>${r.missing.length}</b> entr${r.missing.length === 1 ? 'y wasn\'t' : 'ies weren\'t'} found in this bot's lorebook:</p>${li(r.missing)}` : ''}`, c.POPUP_TYPE.TEXT, '', { okButton: 'OK', wide: true, allowVerticalScrolling: true });
}
