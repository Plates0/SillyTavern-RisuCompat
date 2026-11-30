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
export function explainFreeze(start, end) {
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
    return { kind: 'other', text: 'outside RisuCompat steps (SillyTavern, another extension or the browser)' };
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
