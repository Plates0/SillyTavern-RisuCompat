// Freeze recorder. A page that stops responding can't show any report, so
// the step that is running is noted in localStorage while it runs. When the
// browser reloads (or the tab is killed) in the middle of a step, the note is
// still there on the next start: the extension says what it was doing, and
// can pause RisuAI for that bot so its chat opens normally.

const STAGE_KEY = 'risuCompat.stage';
const PAUSE_KEY = 'risuCompat.paused';

const stack = [];
// Recent steps and page writes with their times, so the freeze timer can
// tell whose a freeze was (Safari can't attribute frozen frames itself).
const timeline = [];   // { label, start, end }
const draws = [];      // { label, at } RisuCompat put new HTML on the page
const hiddenSpans = []; // { start, end } the tab was in the background
const work = [];       // { label, start, end } timed RisuCompat work (perf steps)
globalThis.__risuWorkDone = (label, ms) => {
    const end = performance.now();
    work.push({ label, start: end - ms, end });
    if (work.length > 300) work.splice(0, work.length - 300);
};

/** Notes that new HTML went on the page: the browser styles and lays it out right after. */
export function noteDraw(label) {
    draws.push({ label, at: performance.now() });
    if (draws.length > 100) draws.splice(0, draws.length - 100);
}

/**
 * What was going on during a freeze from `start` to `end` (performance.now()
 * times): a RisuCompat step, the browser drawing what RisuCompat just put on
 * the page, the tab being in the background, or none of those.
 */
export function explainFreeze(start, end, { after = false } = {}) {
    if (hiddenSpans.some(h => h.start < end && (h.end ?? Infinity) > start)) return { kind: 'hidden', text: 'the tab was in the background (not a real freeze)' };
    const steps = timeline.filter(t => t.start < end && (t.end ?? Infinity) > start);
    const running = steps.some(t => t.end == null || t.end >= end - 5);
    const lastEnd = steps.length ? Math.max(...steps.map(t => t.end ?? end)) : start;
    const d = [...draws].reverse().find(x => x.at <= end && x.at >= start - 250);
    // the step had ended and the page stayed frozen: the browser was busy with what it got
    if (d && !running && end - Math.max(start, lastEnd) > (end - start) / 2) {
        return { kind: 'draw', text: `right after RisuCompat put ${d.label} on the page: the browser was applying its CSS and layout` };
    }
    if (steps.length) {
        const top = steps.sort((x, y) => ((x.end ?? end) - x.start) - ((y.end ?? end) - y.start))[0];
        // Steps wait for SillyTavern at times: only timed RisuCompat work that
        // covers most of the freeze makes it RisuCompat's.
        const covered = Math.max(0, ...work.map(w => Math.min(end, w.end) - Math.max(start, w.start)));
        if (covered < (end - start) / 2) return { kind: 'other', text: `while RisuCompat was ${top.label}, but its own work took little of that time: most likely SillyTavern, another extension or the browser` };
        return { kind: 'step', text: `while RisuCompat was ${top.label}` };
    }
    return { kind: 'other', text: 'outside RisuCompat steps (SillyTavern, another extension or the browser)' + clues(start, end, after) };
}

// Clues for freezes that weren't RisuCompat's: requests the page was waiting
// for (a synchronous one locks the page until the server answers) and the
// SillyTavern events being handled.
const syncReqs = [];  // { url, start, end }
const fetches = [];   // { url, start, end }
const events = [];    // { name, start, end }
const keep = (list, item, max = 2000) => { list.push(item); if (list.length > max) list.splice(0, list.length - max); return item; };
const shortUrl = (u) => { try { const x = new URL(String(u), location.href); return (x.origin === location.origin ? '' : x.host) + x.pathname; } catch { return String(u).slice(0, 80); } };
const overlaps = (x, start, end) => x.start < end && (x.end ?? Infinity) > start;

function clues(start, end, after = false) {
    const out = [];
    const slow = slowCallsDuring(start, end).slice(0, 3);
    if (slow.length) out.push(`slow: ${slow.map(x => `${x.label}${x.who ? ` from ${x.who}` : ''}${x.size ? ` on ${x.size} chars` : ''} ${((x.end - x.start) / 1000).toFixed(1)} s`).join(', ')}`);
    const sync = syncReqs.filter(r => overlaps(r, start, end));
    if (sync.length) out.push(`the page was locked waiting for ${sync.map(r => `${r.url} (took ${(((r.end ?? end) - r.start) / 1000).toFixed(1)} s)`).join(', ')}, a synchronous request`);
    const ev = events.filter(e => !e.ours && overlaps(e, start, end) && e.start < start + 50).map(e => e.name);
    if (ev.length) out.push(`SillyTavern was handling ${[...new Set(ev)].slice(0, 4).join(', ')}`);
    const f = fetches.filter(r => overlaps(r, start, end)).map(r => r.url);
    if (f.length) out.push(`requests pending: ${[...new Set(f)].slice(0, 4).join(', ')}`);
    const before = [...events].reverse().find(e => e.start <= start);
    if (before && !ev.length) out.push(`last SillyTavern event before it: ${before.name} (${((start - before.start) / 1000).toFixed(1)} s earlier)`);
    // and the first ones after it: the freeze was in the code between them
    const next = after ? events.filter(e => e.start >= end - 5).slice(0, 3) : [];
    if (next.length) out.push(`next SillyTavern events: ${next.map(e => `${e.name} (${((e.start - end) / 1000).toFixed(1)} s after)`).join(', ')}`);
    return out.length ? '; ' + out.join('; ') : '';
}

// Slow calls: SillyTavern event handlers, its macro engine, markdown and
// sanitizing, JSON, timers. Only calls over SLOW ms are kept, with a hint of
// whose they were (the extension's file when it can be seen, otherwise the
// start of the function).
const SLOW = 150;
const slowCalls = []; // { label, who, start, end, size }
const listenerSrc = new WeakMap();
const fileOf = (stack) => {
    const lines = String(stack ?? '').split('\n');
    for (const l of lines) {
        const m = /(\/scripts\/extensions\/third-party\/[^/]+|\/scripts\/extensions\/[^/]+|\/scripts\/[\w.-]+\.js|\/script\.js)/.exec(l);
        if (m && !/RisuCompat\/st\/freeze\.js/.test(l)) return m[1];
    }
    return '';
};
const snippet = (fn) => { try { return (fn.name ? `${fn.name}: ` : '') + String(fn).replace(/\s+/g, ' ').slice(0, 70); } catch { return '?'; } };
function noteSlow(label, who, start, size) {
    const end = performance.now();
    if (end - start < SLOW) return;
    keep(slowCalls, { label, who: typeof who === 'function' ? who() : who, start, end, size }, 200);
}
function timed(label, fn, whoOf, sizeOf) {
    return function (...a) {
        const t = performance.now();
        try { return fn.apply(this, a); } finally {
            if (performance.now() - t >= SLOW) noteSlow(label, () => whoOf?.(this, a) ?? '', t, sizeOf?.(a));
        }
    };
}

/** SillyTavern events (and RisuCompat steps) that started in a time span, in order. */
export function eventsBetween(start, end) {
    return events.filter(e => e.start >= start && e.start <= end).map(e => ({ name: e.name, start: e.start }));
}

/** The slow calls over a time span, worst first (for the report and the freeze clues). */
export function slowCallsDuring(start = -Infinity, end = Infinity) {
    return slowCalls.filter(x => x.start < end && x.end > start).sort((a, b) => (b.end - b.start) - (a.end - a.start));
}

/** A short summary of the slowest kinds of call, for the Performance report. */
export function slowCallsSummary(since = 0) {
    const groups = new Map();
    for (const x of slowCalls) {
        if (x.end < since) continue;
        const k = `${x.label}${x.who ? ` (${x.who})` : ''}`;
        const g = groups.get(k) ?? { k, n: 0, total: 0, worst: 0, size: 0 };
        const d = x.end - x.start;
        g.n++; g.total += d; g.worst = Math.max(g.worst, d); g.size = Math.max(g.size, x.size ?? 0);
        groups.set(k, g);
    }
    return [...groups.values()].sort((a, b) => b.worst - a.worst).slice(0, 8);
}

function watchCalls() {
    const sz = (v) => (typeof v === 'string' ? v.length : 0);
    // JSON
    if (!JSON.parse.__risuWatched) {
        const parse = JSON.parse, stringify = JSON.stringify;
        JSON.parse = timed('JSON.parse', parse, () => fileOf(new Error().stack), (a) => sz(a[0]));
        JSON.stringify = timed('JSON.stringify', stringify, () => fileOf(new Error().stack));
        JSON.parse.__risuWatched = true;
    }
    // markdown and sanitizing (SillyTavern's message formatting)
    const sd = globalThis.showdown?.Converter?.prototype;
    if (sd?.makeHtml && !sd.makeHtml.__risuWatched) { sd.makeHtml = timed('SillyTavern markdown (showdown)', sd.makeHtml, () => fileOf(new Error().stack), (a) => sz(a[0])); sd.makeHtml.__risuWatched = true; }
    const dp = globalThis.DOMPurify;
    if (dp?.sanitize && !dp.sanitize.__risuWatched) { dp.sanitize = timed('DOMPurify sanitize', dp.sanitize, () => fileOf(new Error().stack), (a) => sz(a[0])); dp.sanitize.__risuWatched = true; }
    // SillyTavern's macro engine: our pre/post processors bracket its work
    try {
        const engine = SillyTavern.getContext().macros?.engine;
        if (engine?.addPreProcessor && !engine.__risuTimed) {
            engine.__risuTimed = true;
            let starts = [];
            engine.addPreProcessor((text) => { starts.push([performance.now(), sz(text)]); return text; }, { priority: -1000, source: 'risu-compat-timer' });
            engine.addPostProcessor((text) => { const st = starts.pop(); if (st) noteSlow('SillyTavern macros', () => fileOf(new Error().stack), st[0], st[1]); if (starts.length > 50) starts = []; return text; }, { priority: 100000, source: 'risu-compat-timer' });
        }
    } catch { }
    // timers and animation frames (debounced saves and redraws run from these).
    // Not where the browser attributes frozen frames itself (Chrome, Edge,
    // Opera): there a wrapper would be named as the script instead of the
    // real callback.
    const attributes = (PerformanceObserver?.supportedEntryTypes ?? []).includes('long-animation-frame');
    if (!attributes && !globalThis.setTimeout.__risuWatched) {
        const st = globalThis.setTimeout;
        const w = function (cb, ms, ...a) {
            if (typeof cb !== 'function') return st.call(this, cb, ms, ...a);
            return st.call(this, function (...b) { const t = performance.now(); try { return cb.apply(this, b); } finally { if (performance.now() - t >= SLOW) noteSlow('timer', () => snippet(cb), t); } }, ms, ...a);
        };
        w.__risuWatched = true;
        globalThis.setTimeout = w;
    }
    if (!attributes && globalThis.requestAnimationFrame && !globalThis.requestAnimationFrame.__risuWatched) {
        const raf = globalThis.requestAnimationFrame;
        const w = function (cb) { return raf.call(this, (ts) => { const t = performance.now(); try { return cb(ts); } finally { if (performance.now() - t >= SLOW) noteSlow('animation frame', () => snippet(cb), t); } }); };
        w.__risuWatched = true;
        globalThis.requestAnimationFrame = w;
    }
}

function watchRequests() {
    const X = globalThis.XMLHttpRequest?.prototype;
    if (X && !X.__risuWatched) {
        X.__risuWatched = true;
        const open = X.open, send = X.send;
        X.open = function (method, url, async = true, ...rest) {
            this.__risuSync = async === false;
            this.__risuUrl = shortUrl(url);
            return open.call(this, method, url, async, ...rest);
        };
        X.send = function (...a) {
            if (!this.__risuSync) return send.apply(this, a);
            const r = keep(syncReqs, { url: this.__risuUrl, start: performance.now(), end: null }, 100);
            try { return send.apply(this, a); } finally { r.end = performance.now(); }
        };
    }
    const f = globalThis.fetch;
    // (not where the browser attributes frames: its .then would be named instead of the real code)
    const attributes = (globalThis.PerformanceObserver?.supportedEntryTypes ?? []).includes('long-animation-frame');
    if (!attributes && typeof f === 'function' && !f.__risuWatched) {
        const w = function (input, init) {
            const r = keep(fetches, { url: shortUrl(typeof input === 'string' ? input : input?.url ?? ''), start: performance.now(), end: null });
            const p = f.call(this, input, init);
            p.then(() => { r.end = performance.now(); }, () => { r.end = performance.now(); });
            return p;
        };
        w.__risuWatched = true;
        globalThis.fetch = w;
    }
    try {
        const es = SillyTavern.getContext().eventSource;
        if (es?.emit && !es.__risuWatched) {
            es.__risuWatched = true;
            const emit = es.emit;
            // remember which file added each listener from now on
            for (const k of ['on', 'makeFirst', 'makeLast']) {
                const f = es[k];
                if (typeof f === 'function') es[k] = function (event, listener, ...r) { if (typeof listener === 'function' && !listenerSrc.has(listener)) listenerSrc.set(listener, fileOf(new Error().stack)); return f.call(this, event, listener, ...r); };
            }
            const wrapped = new WeakMap();
            const timeListener = (name, fn) => {
                if (typeof fn !== 'function') return fn;
                let w = wrapped.get(fn);
                if (!w) {
                    w = function (...a) {
                        const t = performance.now();
                        try { return fn.apply(this, a); } finally { if (performance.now() - t >= SLOW) noteSlow(`event ${name}`, () => listenerSrc.get(fn) || snippet(fn), t); }
                    };
                    wrapped.set(fn, w);
                }
                return w;
            };
            es.emit = function (name, ...a) {
                const e = keep(events, { name: String(name), start: performance.now(), end: null });
                const done = () => { e.end = performance.now(); };
                // emit copies the listener list right away: hand it timed copies, then put the list back
                const list = this.events?.[name];
                if (Array.isArray(list)) this.events[name] = list.map(fn => timeListener(name, fn));
                let p;
                try { p = emit.call(this, name, ...a); } catch (err) { done(); throw err; } finally { if (Array.isArray(list)) this.events[name] = list; }
                if (p && typeof p.then === 'function') p.then(done, done); else done();
                return p;
            };
            const emitSync = es.emitAndWait;
            if (typeof emitSync === 'function') es.emitAndWait = function (name, ...a) {
                const e = keep(events, { name: String(name), start: performance.now(), end: null });
                const list = this.events?.[name];
                if (Array.isArray(list)) this.events[name] = list.map(fn => timeListener(name, fn));
                try { return emitSync.call(this, name, ...a); } finally { e.end = performance.now(); if (Array.isArray(list)) this.events[name] = list; }
            };
        }
    } catch { }
}
let current = null;   // { label, step, avatar, bot, modules, at }

function store() {
    try {
        if (!stack.length || document.visibilityState === 'hidden') localStorage.removeItem(STAGE_KEY);
        else localStorage.setItem(STAGE_KEY, JSON.stringify({ ...current, label: stack.join(' › ') }));
    } catch { }
}

/**
 * Notes that a step started. Returns the function that ends it.
 * @param {string} label what is being done, e.g. "opening the chat"
 * @param {{avatar?:string, bot?:string, modules?:string[]}} [who]
 */
export function stageStart(label, who = {}) {
    const mark = { label, start: performance.now(), end: null };
    timeline.push(mark);
    // also in the event list, so a freeze can be placed between SillyTavern's events and ours
    if (typeof keep === 'function') keep(events, { name: `(RisuCompat ${label})`, start: mark.start, end: null, ours: true });
    if (timeline.length > 200) timeline.splice(0, timeline.length - 200);
    stack.push(label);
    if (stack.length === 1) current = { step: '', at: Date.now(), ...who };
    else if (who.modules && current) current.modules = who.modules;
    store();
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        mark.end = performance.now();
        const i = stack.lastIndexOf(label);
        if (i >= 0) stack.splice(i, 1);
        if (!stack.length) current = null;
        store();
    };
}

/** Adds detail to the running step (which script, which message…). */
export function stageStep(text) {
    if (!current) return;
    current.step = String(text ?? '').slice(0, 200);
    store();
}

/** Wraps an async function in a step. */
export async function inStage(label, who, fn) {
    const end = stageStart(label, who);
    try { return await fn(); } finally { end(); }
}

/** The note left by a page that didn't finish its step (and clears it). */
export function takeLeftoverStage() {
    try {
        const raw = localStorage.getItem(STAGE_KEY);
        localStorage.removeItem(STAGE_KEY);
        if (!raw) return null;
        const v = JSON.parse(raw);
        if (!v?.label || !(Date.now() - (v.at ?? 0) < 3 * 86400000)) return null;
        return v;
    } catch { return null; }
}

function pausedList() {
    try { const v = JSON.parse(localStorage.getItem(PAUSE_KEY) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function isPaused(avatar) { return !!avatar && pausedList().includes(avatar); }
export function setPaused(avatar, on) {
    if (!avatar) return;
    const set = new Set(pausedList());
    on ? set.add(avatar) : set.delete(avatar);
    try { localStorage.setItem(PAUSE_KEY, JSON.stringify([...set])); } catch { }
}

let installed = false;
/** Leaving the page normally (or switching away from it) isn't a freeze. */
export function installFreezeRecorder() {
    if (installed) return;
    installed = true;
    try { watchRequests(); } catch (e) { console.warn('[RisuCompat] freeze clues', e); }
    try { watchCalls(); } catch (e) { console.warn('[RisuCompat] slow calls', e); }
    const clear = () => { try { localStorage.removeItem(STAGE_KEY); } catch { } };
    addEventListener('pagehide', clear);
    addEventListener('beforeunload', clear);
    document.addEventListener('visibilitychange', () => {
        const now = performance.now();
        if (document.visibilityState === 'hidden') hiddenSpans.push({ start: now, end: null });
        else { const h = hiddenSpans.at(-1); if (h && h.end == null) h.end = now; }
        if (hiddenSpans.length > 50) hiddenSpans.splice(0, hiddenSpans.length - 50);
        store();
    });
}

/* ------------------------------------------------------------------ */
/* After a freeze                                                      */
/* ------------------------------------------------------------------ */
let notice = null;

/**
 * Runs first thing on start, before SillyTavern reopens the last chat: if
 * the page froze during a step last time, that bot is paused right away (a
 * question would come too late, the chat would already be freezing again).
 */
export function checkLastFreeze() {
    installFreezeRecorder();
    globalThis.__risuStageStep = stageStep;
    const left = takeLeftoverStage();
    if (!left) return null;
    console.warn('[RisuCompat] the page stopped responding last time during:', left);
    if (left.avatar) setPaused(left.avatar, true);
    notice = left;
    return left;
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/** What the freeze note says, for the popup and for copying into a bug report. */
export function freezeText(n) {
    const mods = n.modules?.length ? ` Modules on: ${n.modules.join(', ')}.` : '';
    return `The page stopped responding while RisuAI Compatibility was ${n.label}${n.step ? ` (${n.step})` : ''}${n.bot ? ` for ${n.bot}` : ''}.${mods} (${new Date(n.at).toLocaleString()})`;
}

/** Tells the user (once SillyTavern is up) what happened and what was paused. */
export async function showFreezeNotice() {
    const n = notice;
    notice = null;
    if (!n) return;
    const c = SillyTavern.getContext();
    const mods = n.modules?.length ? `<p>Modules that were on: <b>${n.modules.map(escHtml).join(', ')}</b>. If you had just turned one on, turn it off (RisuAI Compatibility → Modules) before turning RisuAI back on.</p>` : '';
    const html = `<h3>The page stopped responding last time</h3>
<p>It happened while RisuAI Compatibility was <b>${escHtml(n.label)}</b>${n.step ? ` (${escHtml(n.step)})` : ''}${n.bot ? ` for <b>${escHtml(n.bot)}</b>` : ''}.</p>
${mods}
${n.avatar ? '<p>So its chat opens normally, RisuAI is <b>paused for this bot</b>: its messages show as plain text and its scripts don\'t run. Turn it back on here or from the RisuAI hub (the R button).</p>' : ''}
<small>${escHtml(new Date(n.at).toLocaleString())}</small>`;
    const r = await c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', {
        okButton: n.avatar ? 'Keep it paused' : 'OK',
        customButtons: [{ text: 'Copy details', result: 3 }, ...(n.avatar ? [{ text: 'Turn RisuAI back on', result: 2 }] : [])],
    });
    if (r === 3) {
        const { copyText } = await import('../lib/crypto.js').catch(() => ({}));
        if (copyText) await copyText(freezeText(n)); else await navigator.clipboard?.writeText(freezeText(n)).catch(() => { });
        globalThis.toastr?.success('Copied', 'RisuAI');
    }
    if (r === 2) await resumeBot(n.avatar);
}

/** Turns RisuAI back on for a paused bot and reloads its chat if it's open. */
export async function resumeBot(avatar) {
    setPaused(avatar, false);
    const c = SillyTavern.getContext();
    const open = c.characters?.[c.characterId]?.avatar === avatar;
    if (open) await c.reloadCurrentChat?.();
    globalThis.toastr?.info('RisuAI is on again for this bot.', 'RisuAI', { timeOut: 2500 });
}
