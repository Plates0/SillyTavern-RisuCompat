// Lorebook inspector: which RisuAI lorebook entries went into a reply, why
// each one activated (key + where it matched, or which entry it recursed
// from), and which were left out by the token budget.

import { getSettings } from './settings.js';
import { sizeHtml } from './promptsize.js';
import { requestsHtml } from './requestlog.js';

const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PREVIEW = 1500;

/** The report of the most recent prompt (also kept when no reply arrived). */
export let lastLoreReport = null;

function posLabel(a) {
    if (a.inject?.lore) return `merged into "${a.inject.location}"`;
    if (a.inject) return `injected into ${a.inject.location || 'prompt'}`;
    switch (a.pos) {
        case 'depth': return `depth ${a.depth} · ${a.role}`;
        case 'reverse_depth': return `reverse depth ${a.depth} · ${a.role}`;
        case 'before_desc': return 'before description';
        case 'after_desc': return 'after description';
        case 'personality': return 'personality';
        case 'scenario': return 'scenario';
        case '': case undefined: case null: return 'lorebook slot';
        default: return a.pos.startsWith('pt_') ? `{{position::${a.pos.slice(3)}}}` : a.pos;
    }
}

/** Letters and digits only, lower case: survives spacing, quotes, markup and formatting changes. */
export function normalizeForMatch(text) {
    return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** A few pieces of `text` (start, middle, end) to look for in the final prompt. */
export function probeOf(text) {
    const n = normalizeForMatch(text);
    if (n.length < 8) return null;
    const L = 24;
    if (n.length <= L * 2) return [n];
    const mid = Math.floor((n.length - L) / 2);
    return [n.slice(0, L), n.slice(mid, mid + L), n.slice(n.length - L)];
}

/** First message index that the lorebook scanned (mirrors Array#slice semantics). */
function scanStart(chatLen, depth) {
    const d = Number.isFinite(depth) ? depth : 0;
    const s = chatLen - d;
    return s < 0 ? Math.max(0, chatLen + s) : s;
}

/**
 * Turns the lorebook engine's result into a small, storable report.
 * @param {object} res result of loadLoreBookV3Prompt (with __all/__why)
 * @param {number} greetingOff SillyTavern index of RisuAI message 0
 */
export function buildLoreReport(res, greetingOff = 0, resolved = null) {
    const finals = new Set(res?.actives ?? []);
    const all = res?.__all ?? res?.actives ?? [];
    const entries = all.map((a) => {
        const w = a.__why ?? {};
        const start = scanStart(w.chatLen ?? 0, w.scanDepth);
        const matches = (w.matches ?? []).map((m) => {
            const msg = /^message (\d+) by (user|char)$/.exec(m.source ?? '');
            if (msg) return { key: m.activated, kind: 'message', mesId: start + Number(msg[1]) + greetingOff, role: msg[2] };
            const lore = /^lorebook ([\s\S]*)$/.exec(m.source ?? '');
            if (lore) return { key: m.activated, kind: 'lore', parent: lore[1] };
            return { key: m.activated, kind: 'other', source: m.source };
        });
        let state = finals.has(a) ? 'injected' : 'budget';
        if (a.inject?.lore) state = all.some(b => b !== a && b.source === a.inject.location && finals.has(b)) ? 'merged' : 'dropped';
        const text = String(a.prompt ?? '');
        return {
            name: a.source,
            index: w.index,
            round: w.round ?? 1,
            where: posLabel(a),
            tokens: a.tokens ?? 0,
            state,
            always: !!w.always,
            forced: w.forced && w.forced !== 'none' ? w.forced : '',
            matches,
            // the entry as written, and what was sent after macros and variables ran
            fullText: capText(text),
            sentText: resolved?.has(a) ? capText(String(resolved.get(a) ?? '')) : null,
            probe: resolved?.has(a) ? probeOf(resolved.get(a)) : null,
        };
    });
    const used = entries.filter(e => e.state === 'injected').reduce((n, e) => n + e.tokens, 0);
    return { at: Date.now(), budget: res?.__budget ?? null, used, entries };
}

const TEXT_CAP = 20000;
function capText(t) { return t.length > TEXT_CAP ? t.slice(0, TEXT_CAP) + `\n… (${t.length - TEXT_CAP} more characters)` : t; }

/** Full texts are kept on the latest reply only (they change every turn), so chat files stay small. */
const KEEP_FULL = 1;
function trimReport(r) {
    if (!r?.entries || r.trimmed) return;
    for (const e of r.entries) {
        if (e.fullText !== undefined && e.preview === undefined) e.preview = e.fullText.length > PREVIEW ? e.fullText.slice(0, PREVIEW) + '…' : e.fullText;
        delete e.fullText;
        delete e.sentText;
    }
    r.trimmed = true;
}
export function trimOldLoreReports(chat = ctx().chat) {
    let kept = 0;
    for (let i = (chat?.length ?? 0) - 1; i >= 0; i--) {
        const m = chat[i];
        const reports = [m?.extra?.risu_lore, ...(m?.swipe_info ?? []).map(sw => sw?.extra?.risu_lore)].filter(Boolean);
        if (!reports.length) continue;
        if (kept++ < KEEP_FULL) continue;
        reports.forEach(trimReport);
    }
}

export function setLastLoreReport(r) { lastLoreReport = r; }

/** Saves the last prompt's report on the reply it produced. */
export function attachLoreReport(stMsg) {
    if (!stMsg || !lastLoreReport) return false;
    stMsg.extra ??= {};
    stMsg.extra.risu_lore = lastLoreReport;
    const sw = stMsg.swipe_info?.[stMsg.swipe_id ?? 0];
    if (sw) { sw.extra ??= {}; sw.extra.risu_lore = lastLoreReport; }
    try { trimOldLoreReports(); } catch { }
    return true;
}

/* ------------------------------------------------------------------ */
/* Message button                                                      */
/* ------------------------------------------------------------------ */
export function ensureLoreButton(mesEl) {
    if (!mesEl) return;
    const id = Number(mesEl.getAttribute('mesid'));
    const has = !!ctx().chat?.[id]?.extra?.risu_lore && getSettings().showLoreButton !== false;
    const existing = mesEl.querySelector('.risu-lore-btn');
    if (!has) { existing?.remove(); return; }
    if (existing) return;
    const buttons = mesEl.querySelector('.mes_buttons');
    if (!buttons) return;
    const btn = document.createElement('div');
    btn.className = 'mes_button risu-lore-btn fa-solid fa-book-open interactable';
    btn.title = 'RisuAI lorebook entries and prompt size for this reply';
    btn.tabIndex = 0;
    const edit = buttons.querySelector('.mes_edit');
    if (edit) edit.before(btn); else buttons.append(btn);
}

export function installLoreButtonHandler() {
    document.addEventListener('click', (event) => {
        const btn = event.target instanceof Element ? event.target.closest('.risu-lore-btn') : null;
        if (!btn) return;
        event.preventDefault();
        event.stopPropagation();
        const id = Number(btn.closest('.mes')?.getAttribute('mesid'));
        openLoreReport(ctx().chat?.[id]?.extra?.risu_lore, id);
    }, true);
}

/* ------------------------------------------------------------------ */
/* Popup                                                               */
/* ------------------------------------------------------------------ */
function reason(e) {
    const parts = [];
    if (e.always) parts.push('always active');
    if (e.forced === 'activate') parts.push('forced on by a decorator');
    for (const m of e.matches) {
        if (m.kind === 'message') parts.push(`key <b>${esc(m.key)}</b> in message #${m.mesId} (${m.role === 'user' ? 'user' : 'character'})`);
        else if (m.kind === 'lore') parts.push(`key <b>${esc(m.key)}</b> in entry <b>${esc(m.parent)}</b>`);
        else parts.push(`key <b>${esc(m.key)}</b> in ${esc(m.source)}`);
    }
    return parts.join('; ') || 'activated';
}

function where(sent) {
    return sent.role === 'prompt' ? 'found in the prompt' : `found in prompt message ${sent.at} of ${sent.of} (${esc(sent.role)})`;
}
function deliveryLine(e) {
    if (e.state !== 'injected' || e.sent === undefined || e.sent === null) return '';
    return e.sent
        ? `<div class="risu-lore-sent ok"><i class="fa-solid fa-check"></i> Sent: ${where(e.sent)}</div>`
        : `<div class="risu-lore-sent bad"><i class="fa-solid fa-xmark"></i> Not found in the prompt that was sent (cut for length, or changed by another script)${Array.isArray(e.probe) ? ` <small>· looked for “${esc(e.probe[Math.floor(e.probe.length / 2)])}”</small>` : ''}</div>`;
}

function entryHtml(e, children, depth) {
    if (depth > 30) return '';
    const badge = { injected: '', budget: '<span class="risu-lore-tag warn">over token budget</span>', merged: '<span class="risu-lore-tag">merged</span>', dropped: '<span class="risu-lore-tag warn">target not active</span>' }[e.state];
    const kids = children.get(e) ?? [];
    return `<li class="risu-lore-entry${e.state !== 'injected' && e.state !== 'merged' ? ' risu-lore-off' : ''}">
<details><summary><span class="risu-lore-name">${depth ? '<i class="fa-solid fa-arrow-turn-up fa-rotate-90"></i> ' : ''}${esc(e.name)}</span>
<span class="risu-lore-tag">${esc(e.where)}</span><span class="risu-lore-tag">${e.tokens} tok</span>${badge}
<div class="risu-lore-why">${reason(e)}</div>${deliveryLine(e)}</summary>
${textsHtml(e)}</details>
${kids.length ? `<ul class="risu-lore-tree">${kids.map(k => entryHtml(k, children, depth + 1)).join('')}</ul>` : ''}
</li>`;
}

function textsHtml(e) {
    if (e.fullText === undefined) {
        // older replies keep only the start of the text
        return `<pre class="risu-lore-content">${esc(e.preview ?? '')}</pre><small class="risu-lore-note">The full text and what was sent are kept for the latest reply only.</small>`;
    }
    const sent = e.sentText == null
        ? `<div class="risu-lore-note">${e.state === 'merged' ? 'Sent as part of the entry it was merged into.' : 'Not sent to the AI: ' + (e.state === 'budget' ? 'over the token budget.' : e.state === 'dropped' ? 'the entry it should go into wasn\'t active.' : 'it goes in through a {{position}} slot.')}</div>`
        : e.sentText === e.fullText
            ? `<pre class="risu-lore-content">${esc(e.sentText)}</pre><small class="risu-lore-note">Same as the entry text: nothing in it changed.</small>`
            : `<pre class="risu-lore-content">${esc(e.sentText)}</pre>`;
    return `<details class="risu-lore-sub" open><summary>Entry text (as written)</summary><pre class="risu-lore-content">${esc(e.fullText)}</pre></details>
<details class="risu-lore-sub"><summary>Sent to the AI (macros run, variables filled in)</summary>${sent}</details>`;
}

function phiHtml(phi) {
    if (!phi) return '';
    const sent = phi.sent ? `<i class="fa-solid fa-check"></i> ${where(phi.sent)}` : phi.sent === false ? '<i class="fa-solid fa-xmark"></i> not found in the prompt that was sent' : '';
    const text = phi.preview ? `<details><summary>Show the text after RisuAI syntax and toggles were applied</summary><pre class="risu-lore-content">${esc(phi.preview)}</pre></details>` : '';
    return `<div class="risu-lore-phi"><b>Post-history instructions / global note:</b> ${esc(phi.status)}${sent ? `<br>${sent}` : ''}${text}</div>`;
}

/** Builds the popup body: entries as a tree, recursion children under their parent. */
/** SillyTavern's own lorebooks in this reply: what it activated, whether it was sent, and why not. */
function stHtml(st) {
    if (!st) return '';
    const rows = st.entries ?? [];
    const notes = [];
    if (st.slots && !st.slots.before && !st.slots.after) notes.push('Your Chat Completion preset has neither “World Info (before)” nor “World Info (after)” switched on, so SillyTavern doesn\'t send entries placed before/after the character, constant ones included. Switch one on in the preset\'s prompt list (or place the entries at a depth).');
    else if (st.slots && (!st.slots.before || !st.slots.after)) notes.push(`Your preset only sends “World Info (${st.slots.before ? 'before' : 'after'})”: entries placed ${st.slots.before ? 'after' : 'before'} the character aren't sent.`);
    if (!rows.length) notes.push(st.chatWorld ? `SillyTavern activated no entries for this reply, also none from the chat lorebook “${esc(st.chatWorld)}”. Check that its entries are switched on, have keys that appear in the chat (or are constant), and aren't limited to other characters.` : 'SillyTavern activated no entries of your own lorebooks for this reply.');
    const missing = rows.filter(r => r.sent === false).length;
    return `<div class="risu-lore-st"><b>SillyTavern lorebooks</b> <small>(yours, run by SillyTavern next to the RisuAI one)</small>
${rows.length ? `<div><small>${rows.length} entr${rows.length === 1 ? 'y' : 'ies'} activated${missing ? ` · <span class="risu-lore-sent bad">${missing} not found in the sent prompt</span>` : rows.some(r => r.sent) ? ' · <span class="risu-lore-sent ok">all found in the sent prompt</span>' : ''}</small></div>
<ul class="risu-lore-tree">${rows.map(r => `<li><span>${r.sent ? '✓' : r.sent === false ? '✗' : '·'} ${esc(r.name)}</span> <small>${esc(r.world)} · ${esc(r.where)}${r.constant ? ' · constant' : ''}${r.sent === false ? ' · not in the sent prompt' : ''}</small></li>`).join('')}</ul>` : ''}
${notes.map(n => `<p class="risu-lore-sent bad"><small>${n}</small></p>`).join('')}</div>`;
}

export function renderLoreReport(report) {
    if (!report?.entries?.length) return `<p>No RisuAI lorebook entries were activated for this reply.</p>${stHtml(report?.st)}${sizeHtml(report?.size, esc)}${requestsHtml(report?.requests, esc)}`;
    const byName = new Map();
    for (const e of report.entries) if (!byName.has(e.name)) byName.set(e.name, e);
    const children = new Map();
    const roots = [];
    for (const e of report.entries) {
        const viaLore = e.matches.find(m => m.kind === 'lore');
        const fromMsg = e.matches.some(m => m.kind === 'message') || e.always || e.forced;
        const parent = viaLore && !fromMsg ? byName.get(viaLore.parent) : null;
        if (parent && parent !== e) {
            if (!children.has(parent)) children.set(parent, []);
            children.get(parent).push(e);
        } else roots.push(e);
    }
    const injected = report.entries.filter(e => e.state === 'injected').length;
    const recursed = report.entries.filter(e => e.matches.some(m => m.kind === 'lore')).length;
    const when = new Date(report.at).toLocaleString();
    const checked = report.entries.filter(e => e.state === 'injected' && e.sent !== undefined && e.sent !== null);
    const missing = report.entries.filter(e => e.state === 'injected' && e.sent === false).length;
    const deliv = checked.length ? (missing ? ` · <span class="risu-lore-sent bad">${missing} not found in the sent prompt</span>` : ' · <span class="risu-lore-sent ok">all found in the sent prompt</span>') : '';
    return `<div class="risu-lore-report">
<div class="risu-lore-summary"><b>${injected}</b> entr${injected === 1 ? 'y' : 'ies'} injected · ${report.used}${report.budget == null ? '' : report.budget < 1e9 ? ` / ${report.budget}` : ' (no limit)'} tokens${recursed ? ` · ${recursed} via recursion` : ''}${deliv}<br><small>${esc(when)} · tap an entry to see its text</small></div>
<ul class="risu-lore-tree">${roots.map(e => entryHtml(e, children, 0)).join('')}</ul>${stHtml(report.st)}${phiHtml(report.phi)}${sizeHtml(report.size, esc)}${requestsHtml(report.requests, esc)}</div>`;
}

export async function openLoreReport(report = null, mesId = null) {
    const c = ctx();
    if (!report) {
        // Last reply that has one, else the last prompt.
        for (let i = (c.chat?.length ?? 0) - 1; i >= 0 && !report; i--) if (c.chat[i]?.extra?.risu_lore) { report = c.chat[i].extra.risu_lore; mesId = i; }
        report ??= lastLoreReport;
    }
    const wrap = document.createElement('div');
    wrap.innerHTML = `<h3>Lorebooks${mesId != null ? ` · message #${mesId}` : ''}</h3>` + (report ? renderLoreReport(report) : '<p>Nothing recorded yet. Send a message to a RisuAI bot with a lorebook, then check again.</p>');
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, large: false, okButton: 'Close', allowVerticalScrolling: true });
}
