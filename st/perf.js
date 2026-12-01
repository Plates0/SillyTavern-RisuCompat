// Busy indicator and performance report.
//
// The indicator is a CSS-only spinner: the browser animates it on the
// compositor, so it keeps spinning even while the page's main thread is stuck.
// It stays until RisuCompat's work is done AND the page has been responsive
// for a moment, so "spinner gone" means "you can tap things again".
//
// The report attributes frozen frames (Long Animation Frames API where the
// browser has it, Long Tasks otherwise) to RisuCompat, SillyTavern, other
// extensions or style/layout work, and lists the timings of RisuCompat's own
// steps, so a slow bot can be diagnosed from a copy-pasted report.

import { explainFreeze, slowCallsSummary } from './freeze.js';
import { perfStats, perfAdd } from '../risu/shim.js';
import { getSettings } from './settings.js';

const EXT_DIR = new URL('..', import.meta.url).pathname; // e.g. /scripts/extensions/third-party/SillyTavern-RisuCompat/

/** Version of the code that is actually running (catches a stale browser cache after an update). */
export let extVersion = '?';
fetch(new URL('../manifest.json', import.meta.url), { cache: 'no-store' }).then(r => r.json()).then(m => { extVersion = m.version ?? '?'; }).catch(() => { });
export const CODE_VERSION = '0.9.36';

/* ------------------------------------------------------------------ */
/* Timings                                                             */
/* ------------------------------------------------------------------ */
export { perfAdd };

/** Times an async (or sync) step under `label`. */
export async function timed(label, fn) {
    const t = performance.now();
    try { return await fn(); } finally { perfAdd(label, performance.now() - t); }
}

let since = performance.now();
let sinceLabel = 'page load';
const frames = { count: 0, total: 0, blocking: 0, styleLayout: 0, worst: [], byScript: new Map(), api: 'none' };
let lastLongFrameEnd = 0;

/*
 * Event-loop lag monitor: works in every browser (Safari has no Long
 * Animation Frames API). A 100 ms timer that fires late means the page
 * was frozen for that long — by scripts or by style/layout work.
 */
const lag = { count: 0, total: 0, worst: [], hidden: 0 };
let lagTimer = null;
function startLagMonitor() {
    if (lagTimer) return;
    let expected = performance.now() + 100;
    const tick = () => {
        const now = performance.now();
        const late = now - expected;
        if (late > 50) {
            const why = explainFreeze(expected, now);
            if (why.kind === 'hidden') { lag.hidden += late; expected = performance.now() + 100; lagTimer = setTimeout(tick, 100); return; }
            lag.count++;
            lag.total += late;
            lag.worst.push({ at: now - late - since, duration: late, why: late >= 1000 ? why.text : '', start: expected, end: now });
            lag.worst.sort((a, b) => b.duration - a.duration);
            if (lag.worst.length > 8) lag.worst.length = 8;
            if (late > 100) lastLongFrameEnd = Math.max(lastLongFrameEnd, now);
        }
        expected = performance.now() + 100;
        lagTimer = setTimeout(tick, 100);
    };
    lagTimer = setTimeout(tick, 100);
}

/** Starts a new measuring window (called when a chat opens). */
export function resetPerf(label) {
    since = performance.now();
    sinceLabel = label;
    perfStats.clear();
    lag.count = lag.total = lag.hidden = 0;
    lag.worst = [];
    frames.count = frames.total = frames.blocking = frames.styleLayout = 0;
    frames.worst = [];
    frames.byScript.clear();
}

function scriptOwner(url) {
    if (!url) return 'browser / inline code';
    let path = url;
    try { const u = new URL(url, location.href); if (u.origin !== location.origin) return 'external: ' + u.host; path = u.pathname; } catch { }
    path = decodeURIComponent(path);
    if (path.startsWith(decodeURIComponent(EXT_DIR))) return 'RisuCompat';
    const third = path.match(/\/scripts\/extensions\/third-party\/([^/]+)\//);
    if (third) return 'extension: ' + third[1];
    const builtin = path.match(/\/scripts\/extensions\/([^/]+)\//);
    if (builtin) return 'SillyTavern (' + builtin[1] + ')';
    if (path.startsWith('/lib') || path.includes('/lib/')) return 'SillyTavern libraries';
    return 'SillyTavern';
}

/** A script address without the site part: /scripts/foo.js, /lib/bar.js… */
function shortScript(url) {
    try { const u = new URL(url, location.href); return u.origin === location.origin ? u.pathname : `${u.host}${u.pathname}`; } catch { return String(url || 'unknown').slice(0, 80); }
}

function addOwner(owner, ms) {
    frames.byScript.set(owner, (frames.byScript.get(owner) ?? 0) + ms);
}

function recordWorst(entry) {
    frames.worst.push(entry);
    frames.worst.sort((a, b) => b.duration - a.duration);
    if (frames.worst.length > 8) frames.worst.length = 8;
}

let perfObserver = null;
export function startPerfObserver() {
    startLagMonitor();
    if (perfObserver || typeof PerformanceObserver === 'undefined') return;
    const types = PerformanceObserver.supportedEntryTypes ?? [];
    try {
        if (types.includes('long-animation-frame')) {
            frames.api = 'long-animation-frame';
            perfObserver = new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                    frames.count++;
                    frames.total += e.duration;
                    frames.blocking += e.blockingDuration ?? 0;
                    const end = e.startTime + e.duration;
                    if (e.duration > 100) lastLongFrameEnd = Math.max(lastLongFrameEnd, end);
                    const sl = e.styleAndLayoutStart ? end - e.styleAndLayoutStart : 0;
                    frames.styleLayout += sl;
                    let scripted = 0;
                    const owners = new Map();
                    for (const s of e.scripts ?? []) {
                        const o = scriptOwner(s.sourceURL);
                        addOwner(o, s.duration);
                        owners.set(o, (owners.get(o) ?? 0) + s.duration);
                        scripted += s.duration;
                    }
                    const top = [...owners].sort((a, b) => b[1] - a[1])[0];
                    // the scripts that ran longest in this frame: which function, from where, started how
                    const detail = e.duration > 300 ? [...(e.scripts ?? [])].sort((a, b) => b.duration - a.duration).slice(0, 3).filter(x => x.duration > 50).map(x => {
                        const file = shortScript(x.sourceURL);
                        const forced = x.forcedStyleAndLayoutDuration > 20 ? `, of which forced style/layout ${Math.round(x.forcedStyleAndLayoutDuration)} ms` : '';
                        return `${Math.round(x.duration)} ms in ${x.sourceFunctionName || '(anonymous function)'} (${file}${x.sourceCharPosition >= 0 ? ` at char ${x.sourceCharPosition}` : ''}), started by ${x.invoker || x.invokerType || '?'}${forced}`;
                    }) : [];
                    recordWorst({ at: e.startTime - since, duration: e.duration, main: top ? `${top[0]} ${Math.round(top[1])} ms` : 'no script', styleLayout: sl, other: Math.max(0, e.duration - scripted - sl), detail });
                }
            });
            perfObserver.observe({ type: 'long-animation-frame', buffered: false });
        } else if (types.includes('longtask')) {
            frames.api = 'longtask';
            perfObserver = new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                    frames.count++;
                    frames.total += e.duration;
                    frames.blocking += Math.max(0, e.duration - 50);
                    if (e.duration > 100) lastLongFrameEnd = Math.max(lastLongFrameEnd, e.startTime + e.duration);
                    recordWorst({ at: e.startTime - since, duration: e.duration, main: 'unknown (browser has no attribution)', styleLayout: 0, other: 0 });
                }
            });
            perfObserver.observe({ type: 'longtask', buffered: false });
        }
    } catch (e) {
        console.warn('[RisuCompat] performance observer unavailable', e);
    }
}

const fmt = (ms) => ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms';

/** Plain-text report for the Diagnostics popup / bug reports. */
export function perfReport(extra = []) {
    const lines = [];
    const elapsed = performance.now() - since;
    lines.push(`RisuCompat ${CODE_VERSION}${extVersion !== CODE_VERSION && extVersion !== '?' ? ` (installed files are ${extVersion}: reload the page to run them)` : ''}`);
    lines.push(`Measured since ${sinceLabel}, ${fmt(elapsed)} ago`);
    lines.push(`Browser: ${navigator.userAgent}`);
    for (const l of extra) lines.push(l);
    lines.push(`Page frozen (timer check): ${lag.count}×, total ${fmt(lag.total)}${lag.worst.length ? `, worst ${lag.worst.map(w => `${fmt(w.duration)} ${w.at < 0 ? 'starting before the chat opened' : `at +${fmt(w.at)}`}${w.duration >= 1000 ? ` (${explainFreeze(w.start, w.end, { after: true }).text})` : ''}`).join(', ')}` : ''}${lag.hidden > 1000 ? ` · not counted: ${fmt(lag.hidden)} with the tab in the background` : ''}`);
    const slow = slowCallsSummary(0);
    lines.push(slow.length
        ? `Slow calls since the page loaded (over 0.15 s; count · total · slowest):\n${slow.map(g => `  ${g.k}: ${g.n}× · ${fmt(g.total)} · ${fmt(g.worst)}${g.size ? ` · up to ${g.size} chars` : ''}`).join('\n')}`
        : 'Slow calls since the page loaded: none over 0.15 s (SillyTavern events, macros, markdown, sanitizing, JSON, timers)');
    if (frames.api === 'none') {
        lines.push('Frozen-frame attribution: not supported by this browser');
    } else {
        lines.push(`Frozen frames (${frames.api}): ${frames.count}, total ${fmt(frames.total)}, blocking ${fmt(frames.blocking)}`);
        if (frames.api === 'long-animation-frame') {
            const owners = [...frames.byScript].sort((a, b) => b[1] - a[1]);
            lines.push('  Script time in those frames by owner:');
            for (const [o, ms] of owners.slice(0, 8)) lines.push(`    ${o}: ${fmt(ms)}`);
            lines.push(`  Style/layout (CSS, page size): ${fmt(frames.styleLayout)}`);
        }
        if (frames.worst.length) {
            lines.push('  Worst frames:');
            for (const w of frames.worst) {
                lines.push(`    ${fmt(w.duration)} ${w.at < 0 ? 'starting before the chat opened' : `at +${fmt(w.at)}`} — ${w.main}${w.styleLayout ? `, style/layout ${fmt(w.styleLayout)}` : ''}`);
                for (const d of w.detail ?? []) lines.push(`      ${d}`);
            }
        }
    }
    const steps = [...perfStats].sort((a, b) => b[1].total - a[1].total);
    lines.push('RisuCompat steps (total · count · slowest):');
    if (!steps.length) lines.push('  none yet');
    for (const [k, v] of steps.slice(0, 20)) lines.push(`  ${k}: ${fmt(v.total)} · ${v.n}× · ${fmt(v.max)}`);
    return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Page weight: how expensive is it for the browser to restyle the page? */
/* ------------------------------------------------------------------ */
function median(a) { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)] ?? 0; }

/** Time for one full style recalculation, and for one full re-layout. */
function timeRestyle() {
    const root = document.documentElement;
    const body = document.body;
    void body.offsetHeight;
    const t0 = performance.now();
    root.style.setProperty('--risu-restyle-probe', String(Math.random()));
    void body.offsetHeight;
    const t1 = performance.now();
    const w = body.style.width;
    body.style.width = 'calc(100% - 1px)';
    void body.offsetHeight;
    body.style.width = w;
    void body.offsetHeight;
    const t2 = performance.now();
    return { style: t1 - t0, layout: (t2 - t1) / 2 };
}

function measure(n = 3) {
    const r = [];
    for (let i = 0; i < n; i++) r.push(timeRestyle());
    return { style: median(r.map(x => x.style)), layout: median(r.map(x => x.layout)) };
}

function risuSheets() {
    return [...document.querySelectorAll('#risu-compat-bg style, #chat .risu-chattext style')].map(el => el.sheet).filter(Boolean);
}

/**
 * Measures restyle/layout cost of the page as it is, without the bot's CSS,
 * and without the bot's content. Freezes the page briefly; restores everything.
 */
export function measurePageWeight() {
    const sheets = risuSheets();
    const hidden = [...document.querySelectorAll('#risu-compat-bg, #chat .risu-chattext')];
    const out = {};
    const wasDisabled = sheets.map(s => s.disabled);
    const wasDisplay = hidden.map(el => el.style.display);
    try {
        out.asIs = measure();
        sheets.forEach(s => { s.disabled = true; });
        out.noCss = measure();
        hidden.forEach(el => { el.style.display = 'none'; });
        out.noContent = measure();
    } finally {
        sheets.forEach((s, i) => { s.disabled = wasDisabled[i]; });
        hidden.forEach((el, i) => { el.style.display = wasDisplay[i]; });
    }
    return out;
}

/** Counts CSS features that are known to be slow, especially in Safari. */
export function scanBotCss() {
    const css = [...document.querySelectorAll('#risu-compat-bg style, #chat .risu-chattext style')].map(el => el.textContent).join('\n');
    const inline = [...document.querySelectorAll('#risu-compat-bg [style], #chat .risu-chattext [style]')].map(el => el.getAttribute('style')).join(';');
    const all = css + '\n' + inline;
    const count = (re) => (all.match(re) ?? []).length;
    const blurs = [...all.matchAll(/blur\(\s*([\d.]+)px/g)].map(m => Number(m[1]));
    return {
        kb: Math.round(all.length / 1024),
        rules: (css.match(/\{/g) ?? []).length,
        backdrop: count(/backdrop-filter\s*:/g),
        filter: count(/(?<!backdrop-)filter\s*:/g),
        maxBlur: blurs.length ? Math.max(...blurs) : 0,
        has: count(/:has\(/g),
        animations: count(/animation(-name)?\s*:/g),
        infinite: count(/infinite/g),
        shadows: count(/box-shadow\s*:/g),
        blend: count(/mix-blend-mode\s*:/g),
        fixed: count(/position\s*:\s*fixed/g),
        universal: count(/(^|[\s,>{}])\*\s*[{,:]/g),
        images: count(/url\(/g),
        imports: count(/@import/g),
    };
}

export function pageWeightLines() {
    const lines = [];
    const n = (sel) => document.querySelectorAll(sel).length;
    const total = document.getElementsByTagName('*').length;
    const chat = n('#chat *'), bg = n('#risu-compat-bg *'), chars = n('#rm_print_characters_block *');
    lines.push(`Elements: ${total} total — chat ${chat}, RisuAI background ${bg}, character list ${chars}, rest ${total - chat - bg - chars}`);
    const c = scanBotCss();
    lines.push(`Bot CSS on screen: ${c.kb} KB, ~${c.rules} rules; backdrop-filter ${c.backdrop}, filter ${c.filter}${c.maxBlur ? ` (max blur ${c.maxBlur}px)` : ''}, :has() ${c.has}, animations ${c.animations} (${c.infinite} infinite), box-shadow ${c.shadows}, blend modes ${c.blend}, position:fixed ${c.fixed}, universal * ${c.universal}, images ${c.images}, @import ${c.imports}`);
    try {
        const w = measurePageWeight();
        const f = (x) => `restyle ${fmt(x.style)}, relayout ${fmt(x.layout)}`;
        lines.push(`One full page update: as is ${f(w.asIs)} · without bot CSS ${f(w.noCss)} · without bot content ${f(w.noContent)}`);
    } catch (e) {
        lines.push('Page update timing failed: ' + e.message);
    }
    return lines;
}

/* ------------------------------------------------------------------ */
/* Busy indicator                                                      */
/* ------------------------------------------------------------------ */
let busyCount = 0;
let busyEl = null;
let busyLabel = '';
let probeTimer = null;
let probeStarted = 0;
let safetyTimer = null;
let busySince = 0;

function ensureEl() {
    if (busyEl?.isConnected) return busyEl;
    busyEl = document.createElement('div');
    busyEl.id = 'risu-compat-busy';
    busyEl.setAttribute('role', 'status');
    busyEl.innerHTML = '<span class="risu-busy-spin" aria-hidden="true"></span><span class="risu-busy-text"></span>';
    document.body.append(busyEl);
    return busyEl;
}

function setLabel(text) {
    busyLabel = text;
    if (busyEl) busyEl.querySelector('.risu-busy-text').textContent = text;
}

function hide() {
    clearTimeout(probeTimer); probeTimer = null;
    busyEl?.remove();
    busyEl = null;
}

/** Shows the indicator (it fades in after a short delay, so quick work never flashes it). */
export function busyStart(label = 'RisuAI: working…') {
    if (getSettings().showBusyIndicator === false) return () => { };
    if (!busyEl?.isConnected) busySince = performance.now();
    busyCount++;
    clearTimeout(probeTimer); probeTimer = null;
    ensureEl();
    setLabel(label);
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        busyCount = Math.max(0, busyCount - 1);
        if (!busyCount) startProbe();
    };
}

/** Runs `fn` with the indicator shown. */
export async function busy(label, fn) {
    const end = busyStart(label);
    try { return await fn(); } finally { end(); }
}

/** Lets the browser paint (so the indicator is on screen before heavy work). */
export function paintFrame() {
    return new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
}

/**
 * After the work ends, keep the indicator until the main thread answers
 * timers on time and no long frame happened for a while.
 */
function startProbe() {
    if (!busyEl) return;
    setLabel('Finishing up…');
    probeStarted = performance.now();
    // Short work with no frozen frame: hide almost at once (before the
    // indicator has even faded in). Otherwise require ~0.6 s of calm.
    const quick = probeStarted - busySince < 300 && lastLongFrameEnd < busySince;
    const needed = quick ? 50 : 600;
    let calmSince = 0;
    let expected = performance.now() + 50;
    const tick = () => {
        if (busyCount) return;
        const now = performance.now();
        const lag = now - expected;
        const recentLong = now - lastLongFrameEnd < 500;
        if (lag < 60 && !recentLong) {
            calmSince ||= now;
        } else {
            calmSince = 0;
            setLabel('Page is still busy…');
        }
        if ((calmSince && now - calmSince >= needed) || now - probeStarted > 180000) return hide();
        const step = quick ? 50 : 100;
        expected = performance.now() + step;
        probeTimer = setTimeout(tick, step);
    };
    probeTimer = setTimeout(tick, 50);
}

/**
 * Shows the indicator as soon as a RisuAI chat is clicked open, before
 * SillyTavern starts loading it (CHAT_CHANGED only fires after the chat has
 * been printed).
 */
export function installChatOpenWatcher(isRisuCharacter) {
    document.addEventListener('click', (event) => {
        const t = event.target instanceof Element ? event.target : null;
        if (!t) return;
        const c = SillyTavern.getContext();
        const sel = t.closest('.character_select, .select_chat_block, .recentChat');
        if (!sel) return;
        let risu = false;
        if (sel.matches('.character_select')) {
            // SillyTavern stores the index in data-chid (older versions: chid).
            const chid = sel.getAttribute('data-chid') ?? sel.getAttribute('chid');
            if (chid === null || chid === '') return; // group or persona entry
            if (String(chid) === String(c.characterId)) return; // already open: nothing will load
            risu = isRisuCharacter(chid);
        } else if (sel.matches('.recentChat')) {
            if (sel.classList.contains('group')) return;
            const chid = c.characters?.findIndex(ch => ch.avatar === sel.getAttribute('data-avatar'));
            risu = chid >= 0 && isRisuCharacter(chid);
        } else {
            risu = isRisuCharacter(c.characterId);
        }
        // Shown for every chat that opens: a fast one hides before it fades in.
        pendingChatOpen(risu ? 'RisuAI: loading chat…' : 'Loading chat…');
    }, true);
}

let chatOpenEnd = null;
function pendingChatOpen(label) {
    chatOpenEnd?.();
    chatOpenEnd = busyStart(label);
    clearTimeout(safetyTimer);
    // If no chat change follows, stop waiting for it; the indicator then
    // still stays for as long as the page is unresponsive.
    safetyTimer = setTimeout(() => { chatOpenEnd?.(); chatOpenEnd = null; }, 15000);
}

/** Called from onChatChanged: ends the "clicked" phase. */
export function chatOpenHandled() {
    clearTimeout(safetyTimer);
    chatOpenEnd?.();
    chatOpenEnd = null;
}

export const _test = { get busyCount() { return busyCount; }, get el() { return busyEl; }, scriptOwner, frames };
