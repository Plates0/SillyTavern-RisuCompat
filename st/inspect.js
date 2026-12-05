// "Inspect a button": tap an element of a RisuAI bot (message or background)
// to see what it is wired to, whether that exists, and what happens when it
// runs. No model needed. The report can be handed to the bot assistant.

import { getCurrentSTCharacter, getRisuData, isActive, sync, isRisuBot } from './bridge.js';
import { copyText } from '../lib/crypto.js';

const ctx = () => SillyTavern.getContext();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let inspecting = false;
let lastReport = null;
export const getLastInspectReport = () => lastReport;

/* ------------------------------------------------------------------ */
/* What is this element wired to?                                       */
/* ------------------------------------------------------------------ */
function where(el) {
    const mes = el.closest('#chat .mes[mesid]');
    if (mes) return `message #${mes.getAttribute('mesid')}`;
    if (el.closest('#risu-compat-bg')) return 'background embedding';
    return 'page';
}

function shortHtml(el, max = 1200) {
    const h = el.outerHTML;
    if (h.length <= max) return h;
    const open = h.slice(0, h.indexOf('>') + 1);
    return `${open} … (${h.length} characters) … </${el.tagName.toLowerCase()}>`;
}

/** All triggers that can run: the character's and active modules'. */
function allTriggers() {
    const db = sync();
    const out = [];
    (db.characters[0]?.triggerscript ?? []).forEach((t, i) => out.push({ t, where: `character trigger #${i + 1}` }));
    for (const m of db.__activeModules ?? []) (m.trigger ?? []).forEach((t, i) => out.push({ t, where: `module "${m.name}" trigger #${i + 1}` }));
    return out;
}

function luaCodes() {
    return allTriggers().flatMap(({ t, where: w }) => (t.effect ?? []).filter(e => e.type === 'triggerlua').map(e => ({ code: String(e.code ?? ''), where: w })));
}

function editDistance(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
}

const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Lua functions a risu-trigger name would call: defined by name
 * (function NAME, NAME = function, _G["NAME"] = ...) or built in code
 * (_G["shop_buy_" .. i] = ...).
 */
export function luaFunctionFor(name) {
    const exact = [], built = [];
    const n = reEsc(name);
    const defRe = new RegExp(`(?:^|[^\\w.:])function\\s+(?:_G\\.)?${n}\\s*\\(|(?:^|[^\\w.:])(?:_G\\.)?${n}\\s*=\\s*function\\b|_G\\s*\\[\\s*(["'])${n}\\1\\s*\\]\\s*=`, 'm');
    let source = '';
    for (const c of luaCodes()) {
        const m = defRe.exec(c.code);
        if (m) { exact.push(c.where); source ||= luaBlockAt(c.code, m.index); continue; }
        for (const m of c.code.matchAll(/_G\s*\[\s*(["'])([^"'\n]*)\1\s*\.\.[^\]\n]*\]\s*=/g)) {
            if (m[2] && name.startsWith(m[2])) { built.push({ where: c.where, pattern: `"${m[2]}…"` }); break; }
        }
    }
    return { exact, built, source };
}

/** The Lua function starting near `at`: up to its closing "end" at the same indentation (at most 40 lines). */
function luaBlockAt(code, at) {
    const start = code.lastIndexOf('\n', at) + 1;
    const lines = code.slice(start).split('\n');
    const indent = /^\s*/.exec(lines[0])[0].length;
    const out = [lines[0]];
    for (let i = 1; i < lines.length && out.length < 40; i++) {
        out.push(lines[i]);
        const l = lines[i];
        if (/^\s*end\b/.test(l) && /^\s*/.exec(l)[0].length === indent) break;
    }
    if (out.length >= 40) out.push('…');
    return out.join('\n');
}

/** Names that look like a typo or a variant of `name`. */
function closest(name, names) {
    const norm = (s) => String(s).toLowerCase().replace(/\s+/g, '');
    const n = norm(name);
    return [...new Set(names)].map(x => [x, norm(x)]).filter(([, x]) => x && (x.includes(n) || n.includes(x) || editDistance(x, n) <= Math.max(1, Math.floor(Math.max(x.length, n.length) * 0.3))))
        .sort((a, b) => editDistance(a[1], n) - editDistance(b[1], n)).slice(0, 3).map(x => x[0]);
}

/** Static analysis of an element. @returns {{ lines: {level, text}[], action: object|null }} */
export function analyze(el) {
    const lines = [];
    const add = (level, text) => lines.push({ level, text });
    const origin = el.closest('[risu-trigger], [risu-btn]');
    let action = null;
    if (origin) {
        const name = origin.getAttribute('risu-trigger');
        const btn = origin.getAttribute('risu-btn');
        const id = origin.getAttribute('risu-id');
        if (origin !== el) add('info', `The tap goes to a parent element that has the action: ${shortHtml(origin, 300)}`);
        if (name !== null) {
            action = { kind: 'trigger', name, id };
            add('info', `Runs the trigger named "${name}"${id ? ` (with risu-id "${id}", readable as {{trigger_id}})` : ''}.`);
            const trig = allTriggers();
            const same = trig.filter(x => (x.t.comment ?? '') === name);
            const manual = same.filter(x => x.t.type === 'manual');
            // RisuAI also runs every Lua trigger with the button's name as the
            // mode, which calls the Lua global function of that name.
            const luaFn = luaFunctionFor(name);
            if (manual.length) add('ok', `Found: ${manual.map(x => x.where).join(', ')}.`);
            if (luaFn.exact.length) add('ok', `Handled by Lua: ${luaFn.exact.map(x => `function "${name}" in ${x}`).join(', ')}. RisuAI calls the Lua function with the button's name.`);
            if (luaFn.source) add('code', luaFn.source);
            else if (luaFn.built.length && !manual.length) add('ok', `Probably handled by Lua: ${luaFn.built.map(x => `${x.where} builds functions named ${x.pattern}`).join('; ')}. RisuAI calls the Lua function with the button's name; "Run it and watch" shows whether it exists when the button is used.`);
            if (manual.length || luaFn.exact.length || luaFn.built.length) { /* found */ }
            else if (same.length) add('error', `A trigger named "${name}" exists (${same.map(x => `${x.where}, type "${x.t.type}"`).join('; ')}), but buttons only run triggers of type "manual". In RisuAI it wouldn't run either.`);
            else {
                const near = closest(name, trig.map(x => x.t.comment ?? '').filter(Boolean));
                add('error', `No trigger or Lua function is named "${name}". ${near.length ? `Similar names: ${near.map(x => `"${x}"`).join(', ')}.` : `This bot has ${trig.length} trigger(s).`} A translated or edited bot may have renamed it.`);
            }
            const lua = manual.flatMap(x => (x.t.effect ?? []).filter(e => e.type === 'triggerlua'));
            if (lua.length) add('info', 'That trigger runs Lua: errors show up when you press "Run it and watch".');
        } else if (btn !== null) {
            action = { kind: 'button', name: btn };
            add('info', `Calls the Lua function onButtonClick with "${btn}".`);
            const codes = luaCodes();
            const has = codes.filter(c => /\bonButtonClick\b/.test(c.code));
            if (!codes.length) add('error', 'This bot has no Lua script, so nothing handles risu-btn buttons.');
            else if (!has.length) add('error', 'No Lua script defines onButtonClick, so nothing handles this button.');
            else {
                add('ok', `onButtonClick is defined in ${has.map(c => c.where).join(', ')}.`);
                if (!has.some(c => c.code.includes(btn))) add('warn', `The Lua code never mentions "${btn}". It may build the name in code, or not handle this button.`);
            }
        }
    } else {
        const label = el.closest('label[for]');
        const control = el.closest('input, select, textarea, button, a[href], summary, label');
        if (label) {
            const id = label.getAttribute('for');
            const targets = [...document.querySelectorAll(`[id="${CSS.escape(id)}"]`)];
            const mine = label.closest('.mes, #risu-compat-bg');
            if (!targets.length) add('error', `This is a label for "${id}", but nothing on the page has that id.`);
            else if (targets.length > 1) {
                const first = targets[0];
                const sameBox = first.closest('.mes, #risu-compat-bg') === mine;
                add(sameBox ? 'warn' : 'error', `This label switches the element with id "${id}", but ${targets.length} elements on the page have that id (${[...new Set(targets.map(where))].join(', ')}). The browser always switches the first one${sameBox ? '' : `, which is in ${where(first)}, not here`}. This is common when every message shows the same panel: only the first copy reacts. RisuAI shows fewer messages, so it happens less there.`);
            } else add('ok', `Switches the ${targets[0].tagName.toLowerCase()} with id "${id}" (CSS-only interaction, no script).`);
        } else if (control?.matches('summary')) add('ok', 'This opens and closes its <details> section; no script needed.');
        else if (control?.matches('a[href]')) add('info', `A link to ${control.getAttribute('href')}.`);
        else if (control?.matches('input, select, textarea')) {
            const form = control.closest('form');
            add('info', `A form field${control.name ? ` named "${control.name}"` : ''}.${form ? (form.getAttribute('risu-form') ? ` Its form sends "${form.getAttribute('risu-form')}" to the Lua function onFormSubmit.` : ' Its form has no risu-form attribute, so submitting does nothing.') : ''}`);
        } else if (control?.matches('button')) add('warn', 'A button without risu-trigger or risu-btn. In RisuAI and here, buttons only do something through those attributes (scripts and onclick are removed for safety), or through CSS.');
        else add('info', 'This element has no RisuAI action. If it is supposed to react, it may rely on CSS (:hover, :checked, :target) or on a script, which RisuAI also removes.');
    }
    // Hidden or covered?
    const cs = getComputedStyle(el);
    if (cs.pointerEvents === 'none') add('warn', 'This element has pointer-events: none, so taps go through it.');
    const r = el.getBoundingClientRect();
    if (r.width && r.height) {
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (top && top !== el && !el.contains(top) && !top.contains(el)) add('warn', `Something else is on top of it at its centre: ${shortHtml(top, 200)}`);
    }
    if (!isActive()) add('error', 'RisuAI compatibility isn\'t active for this chat, so no RisuAI actions run.');
    return { lines, action };
}

/* ------------------------------------------------------------------ */
/* Run it and watch                                                     */
/* ------------------------------------------------------------------ */
function snapshotVars() {
    const c = ctx();
    const clone = (x) => { try { return JSON.parse(JSON.stringify(x ?? {})); } catch { return {}; } };
    return { chat: clone(c.chatMetadata?.risu_scriptstate), global: clone(c.extensionSettings?.variables?.global) };
}

function diffVars(a, b) {
    const out = [];
    for (const scope of ['chat', 'global']) {
        const keys = new Set([...Object.keys(a[scope]), ...Object.keys(b[scope])]);
        for (const k of keys) {
            const x = JSON.stringify(a[scope][k]), y = JSON.stringify(b[scope][k]);
            if (x !== y) out.push(`${scope === 'global' ? 'global ' : ''}${k.replace(/^\$/, '')}: ${x ?? '(unset)'} → ${y ?? '(unset)'}`);
        }
    }
    return out;
}

const hashStr = (t) => { let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

/** What a message (or the background) shows: its HTML and CSS-trick state. */
function viewState(scope) {
    if (!scope) return null;
    const box = scope.querySelector?.('.mes_text') ?? scope;
    const name = (x) => x.id ? `#${x.id}` : x.name ? `[name=${x.name}]` : x.tagName.toLowerCase();
    return {
        html: hashStr(box.innerHTML),
        checked: [...box.querySelectorAll('input:checked')].map(name),
        open: box.querySelectorAll('details[open]').length,
    };
}

/** Clicks the element and records errors, warnings and variable changes. */
export async function runAndWatch(el) {
    const caught = [];
    const keep = (kind) => (...args) => caught.push(`${kind}: ${args.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ').slice(0, 400)}`);
    const origErr = console.error, origWarn = console.warn;
    const t = globalThis.toastr;
    const origTE = t?.error, origTW = t?.warning;
    const onErr = (e) => caught.push(`error: ${e.message ?? e.reason?.message ?? e.reason ?? e}`);
    console.error = (...a) => { keep('error')(...a); origErr(...a); };
    console.warn = (...a) => { keep('warning')(...a); origWarn(...a); };
    if (t) { t.error = (...a) => { keep('error popup')(...a); return origTE.apply(t, a); }; t.warning = (...a) => { keep('warning popup')(...a); return origTW.apply(t, a); }; }
    window.addEventListener('error', onErr);
    window.addEventListener('unhandledrejection', onErr);
    const before = snapshotVars();
    const msgsBefore = ctx().chat?.length ?? 0;
    const scope = el.closest('.mes') ?? el.closest('#risu-compat-bg');
    const viewBefore = viewState(scope);
    const textsBefore = (ctx().chat ?? []).map(m => hashStr(String(m?.mes ?? '')));
    const trace = [];
    const { traceLua } = await import('./render.js');
    traceLua(trace);
    const t0 = performance.now();
    try {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        // wait for the action and the re-render it causes
        await new Promise(r => setTimeout(r, 400));
        for (let i = 0; i < 50 && document.getElementById('risu-compat-busy'); i++) await new Promise(r => setTimeout(r, 100));
        await new Promise(r => setTimeout(r, 300));
    } finally {
        traceLua(null);
        console.error = origErr; console.warn = origWarn;
        if (t) { t.error = origTE; t.warning = origTW; }
        window.removeEventListener('error', onErr);
        window.removeEventListener('unhandledrejection', onErr);
    }
    const after = snapshotVars();
    const viewAfter = viewState(scope?.isConnected ? scope : document.querySelector(`#chat .mes[mesid="${scope?.getAttribute?.('mesid')}"]`));
    const changedTexts = (ctx().chat ?? []).map((m, i) => (textsBefore[i] !== undefined && textsBefore[i] !== hashStr(String(m?.mes ?? '')) ? i : -1)).filter(i => i >= 0);
    const view = [];
    if (trace.length) {
        const counts = new Map();
        for (const n of trace) counts.set(n, (counts.get(n) ?? 0) + 1);
        view.push(`Lua called: ${[...counts].map(([n, c]) => c > 1 ? `${n} ×${c}` : n).join(', ')}`);
    } else if (el.closest('[risu-trigger], [risu-btn]')) view.push('Lua called no RisuAI functions');
    if (changedTexts.length) view.push(`message text changed: #${changedTexts.join(', #')}`);
    else view.push('no message text changed');
    if (viewBefore && viewAfter) {
        view.push(viewBefore.html === viewAfter.html ? 'this element\'s message looks the same afterwards (its HTML didn\'t change)' : 'this element\'s message was redrawn with different HTML');
        const cb = viewBefore.checked.join(' '), ca = viewAfter.checked.join(' ');
        if (cb || ca) view.push(cb === ca ? `checked boxes/radios (CSS state), unchanged: ${cb}` : `checked boxes/radios (CSS state): ${cb || 'none'} → ${ca || 'none'}`);
        if (viewBefore.open || viewAfter.open) view.push(`open <details>: ${viewBefore.open} → ${viewAfter.open}`);
    }
    return {
        view,
        ms: Math.round(performance.now() - t0),
        problems: caught.filter(x => !/^warning: \[RisuCompat\] (performance|WI)/.test(x)),
        changes: diffVars(before, after),
        newMessages: (ctx().chat?.length ?? 0) - msgsBefore,
    };
}

/* ------------------------------------------------------------------ */
/* Report popup and inspect mode                                        */
/* ------------------------------------------------------------------ */
function reportText(el, an, run) {
    const lines = [`Inspected in ${where(el)}:`, shortHtml(el, 800), ''];
    for (const l of an.lines) lines.push(l.level === 'code' ? `  Lua:\n${l.text.split('\n').map(x => `    ${x}`).join('\n')}` : `${{ ok: '✓', warn: '!', error: '✗', info: '·' }[l.level]} ${l.text}`);
    if (run) {
        lines.push('', `Ran it (${run.ms} ms):`);
        lines.push(run.problems.length ? run.problems.map(p => `  ${p}`).join('\n') : '  no errors or warnings');
        lines.push(run.changes.length ? `  variables changed: ${run.changes.join('; ')}` : '  no variables changed');
        if (run.newMessages) lines.push(`  ${run.newMessages} new message(s)`);
        for (const v of run.view ?? []) lines.push(`  ${v}`);
    }
    return lines.join('\n');
}

async function showReport(el) {
    const c = ctx();
    const an = analyze(el);
    let run = null;
    const wrap = document.createElement('div');
    wrap.className = 'risu-inspect';
    const render = () => {
        const icon = { ok: 'fa-circle-check', warn: 'fa-triangle-exclamation', error: 'fa-circle-xmark', info: 'fa-circle-info' };
        wrap.innerHTML = `<h3>Inspect · ${esc(where(el))}</h3>
<pre class="risu-inspect-html">${esc(shortHtml(el, 1500))}</pre>
<ul class="risu-inspect-lines">${an.lines.map(l => l.level === 'code' ? `<li class="risu-inspect-code"><pre class="risu-inspect-html">${esc(l.text)}</pre></li>` : `<li class="risu-inspect-${l.level}"><i class="fa-solid ${icon[l.level]}"></i> ${esc(l.text)}</li>`).join('')}</ul>
${run ? `<div class="risu-inspect-run"><b>Ran it</b> (${run.ms} ms)<ul>
${run.problems.length ? run.problems.map(p => `<li class="risu-inspect-error"><i class="fa-solid fa-circle-xmark"></i> ${esc(p)}</li>`).join('') : '<li class="risu-inspect-ok"><i class="fa-solid fa-circle-check"></i> No errors or warnings.</li>'}
<li>${run.changes.length ? `Variables changed: ${esc(run.changes.join('; '))}` : 'No variables changed. If the button should change something, the trigger may not have run or its conditions weren\'t met.'}</li>
${run.newMessages ? `<li>${run.newMessages} new message(s).</li>` : ''}${(run.view ?? []).map(v => `<li>${esc(v[0].toUpperCase() + v.slice(1))}.</li>`).join('')}</ul></div>` : ''}
<div class="flex-container flexGap5">
  ${an.action || el.closest('label[for], summary, button, input, a') ? '<div class="menu_button menu_button_icon risu-inspect-run-btn"><i class="fa-solid fa-play"></i><span>Run it and watch</span></div>' : ''}
  <div class="menu_button menu_button_icon risu-inspect-copy"><i class="fa-solid fa-copy"></i><span>Copy report</span></div>
  <div class="menu_button menu_button_icon risu-inspect-ask"><i class="fa-solid fa-comments"></i><span>Ask the bot assistant</span></div>
</div>
<details class="risu-inspect-text"><summary>Report text (tap to show, then select and copy)</summary>
<textarea class="text_pole risu-inspect-textarea" readonly rows="10">${esc(reportText(el, an, run))}</textarea></details>`;
    };
    render();
    lastReport = reportText(el, an, run);
    wrap.addEventListener('click', async (e) => {
        if (e.target.closest('.risu-inspect-run-btn')) {
            const b = e.target.closest('.risu-inspect-run-btn');
            b.classList.add('disabled');
            b.querySelector('span').textContent = 'Running…';
            run = await runAndWatch(el);
            lastReport = reportText(el, an, run);
            render();
        } else if (e.target.closest('.risu-inspect-copy')) {
            if (await copyText(lastReport)) globalThis.toastr?.success('Report copied.');
            else {
                const d = wrap.querySelector('.risu-inspect-text');
                if (d) { d.open = true; const ta = d.querySelector('textarea'); ta?.focus(); ta?.select(); }
                globalThis.toastr?.info('Your browser blocked copying. The report text is shown below: select it and copy.');
            }
        } else if (e.target.closest('.risu-inspect-ask')) {
            const report = lastReport;
            wrap.closest('dialog')?.querySelector('.popup-button-ok, .popup-button-cancel')?.click();
            const { openAssistant } = await import('./assistant.js');
            openAssistant({ attach: report, prompt: 'This element of the bot doesn\'t work as expected. Here is what the inspector found. What is wrong, and how can it be fixed?' });
        }
    });
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close', allowVerticalScrolling: true });
}

function stop() {
    inspecting = false;
    document.body.classList.remove('risu-inspecting');
}

/** Next tap on a bot element is inspected instead of run. */
export function startInspect() {
    if (!isRisuBot(getCurrentSTCharacter())) { globalThis.toastr?.info('Open a chat with a RisuAI bot first.'); return; }
    inspecting = true;
    document.body.classList.add('risu-inspecting');
    globalThis.toastr?.info('Tap the button or element you want to inspect. Tap anywhere else (or press Esc) to cancel.', 'RisuAI inspect', { timeOut: 6000 });
}

export function installInspectHandlers() {
    const onTap = (event) => {
        if (!inspecting) return;
        const el = event.target instanceof Element ? event.target : null;
        event.preventDefault();
        event.stopImmediatePropagation();
        stop();
        if (!el || !el.closest('#chat .mes_text, #risu-compat-bg')) { globalThis.toastr?.info('Inspect cancelled.'); return; }
        showReport(el).catch(e => console.error('[RisuCompat] inspect', e));
    };
    // window capture runs before every other click handler, including RisuCompat's own
    window.addEventListener('click', onTap, true);
    window.addEventListener('keydown', (e) => { if (inspecting && e.key === 'Escape') { stop(); globalThis.toastr?.info('Inspect cancelled.'); } }, true);
}

export const _test = { analyze, runAndWatch, diffVars };
