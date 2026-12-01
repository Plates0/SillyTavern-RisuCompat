// "Find the slow part": runs the pieces of work SillyTavern does when it
// builds a prompt, one by one, and times each. Safari can't say which code
// froze the page, so this measures it directly instead.

const ctx = () => SillyTavern.getContext();
const now = () => performance.now();
const paint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
const secs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(0, Math.round(n / 1024))} KB`);

/** Times one step; returns { label, ms, note }. */
async function step(label, fn) {
    await paint();
    const t = now();
    let note = '';
    try { note = (await fn()) ?? ''; } catch (e) { note = `failed: ${e?.message ?? e}`; }
    return { label, ms: now() - t, note };
}

/**
 * Runs the probe. `dryRun` also times one whole prompt build the way
 * SillyTavern does it right after a chat opens (that's the one that froze).
 * `onProgress(text)` is told which step runs.
 */
export async function runProbe({ dryRun = true, onProgress = () => { } } = {}) {
    const c = ctx();
    const out = [];
    const chat = c.chat ?? [];
    const sizes = chat.map(m => String(m?.mes ?? '').length);
    const swipes = chat.reduce((n, m) => n + (Array.isArray(m?.swipes) ? m.swipes.reduce((a, s) => a + String(s ?? '').length, 0) : 0), 0);
    const meta = (() => { try { return JSON.stringify(c.chatMetadata ?? {}).length; } catch { return 0; } })();
    const extras = chat.reduce((n, m) => { try { return n + JSON.stringify(m?.extra ?? {}).length; } catch { return n; } }, 0);
    out.push(`Chat text: ${chat.length} messages, ${kb(sizes.reduce((a, b) => a + b, 0) * 2)} (largest ${kb(Math.max(0, ...sizes) * 2)}), swipes ${kb(swipes * 2)}, message extras ${kb(extras * 2)}, chat metadata ${kb(meta * 2)}`);
    // what the message extras are made of (they're saved with every chat save)
    const byKey = new Map();
    for (const m of chat) for (const [k, v] of Object.entries(m?.extra ?? {})) { try { byKey.set(k, (byKey.get(k) ?? 0) + JSON.stringify(v ?? null).length); } catch { } }
    for (const m of chat) for (const si of m?.swipe_info ?? []) for (const [k, v] of Object.entries(si?.extra ?? {})) { try { byKey.set(`swipe ${k}`, (byKey.get(`swipe ${k}`) ?? 0) + JSON.stringify(v ?? null).length); } catch { } }
    const topKeys = [...byKey].sort((a, b) => b[1] - a[1]).slice(0, 6).filter(([, n]) => n > 10240);
    if (topKeys.length) out.push(`Biggest message extras: ${topKeys.map(([k, n]) => `${k} ${kb(n * 2)}`).join(', ')}`);
    const ch = c.characters?.[c.characterId];
    const d = ch?.data ?? {};
    const card = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions']
        .map(k => [k, String(d[k] ?? ch?.[k] ?? '').length]).filter(([, n]) => n);
    const alt = (d.alternate_greetings ?? []).reduce((a, g) => a + String(g ?? '').length, 0);
    out.push(`Card text: ${card.map(([k, n]) => `${k} ${kb(n * 2)}`).join(', ') || 'none'}${alt ? `, ${d.alternate_greetings.length} other greetings ${kb(alt * 2)}` : ''}`);

    const steps = [];
    // 1. SillyTavern's own regex scripts over the chat (it runs them on every message for every prompt)
    let engine = null;
    for (const p of ['/scripts/extensions/regex/engine.js']) { try { engine = await import(p); break; } catch { } }
    if (engine?.getRegexedString) {
        const scripts = (() => { try { return engine.getRegexScripts?.({ allowedOnly: true }) ?? []; } catch { return []; } })();
        onProgress(`SillyTavern regex scripts (${scripts.length}) over the chat…`);
        steps.push(await step(`SillyTavern regex scripts (${scripts.length} on) over the chat, as for a prompt`, () => {
            const P = engine.regex_placement ?? { USER_INPUT: 1, AI_OUTPUT: 2 };
            chat.forEach((m, i) => engine.getRegexedString(String(m?.mes ?? ''), m?.is_user ? P.USER_INPUT : P.AI_OUTPUT, { isPrompt: true, depth: chat.length - i - 1 }));
            return scripts.length ? `${scripts.filter(s => !s.disabled).length} enabled` : 'none set up';
        }));
    }
    // 1b. each of those scripts on its own: which one is slow, on what
    let perScript = [];
    if (engine?.runRegexScript && engine?.getScriptsByType) {
        const T = engine.SCRIPT_TYPES ?? { GLOBAL: 0, SCOPED: 1, PRESET: 2 };
        const scope = new Map();
        for (const [name, id] of [['global', T.GLOBAL], ['this character', T.SCOPED], ['preset', T.PRESET]]) {
            try { for (const sc of engine.getScriptsByType(id, { allowedOnly: true }) ?? []) scope.set(sc, name); } catch { }
        }
        const P = engine.regex_placement ?? { USER_INPUT: 1, AI_OUTPUT: 2 };
        onProgress('Timing each regex script…');
        await paint();
        for (const [sc, where] of scope) {
            if (sc.disabled || sc.markdownOnly) continue;
            let ms = 0, biggest = 0;
            for (const m of chat) {
                const placement = m?.is_user ? P.USER_INPUT : P.AI_OUTPUT;
                if (!sc.placement?.includes?.(placement)) continue;
                const text = String(m?.mes ?? '');
                const t = now();
                try { engine.runRegexScript(sc, text); } catch { }
                const d = now() - t;
                ms += d;
                if (d > 50) biggest = Math.max(biggest, text.length);
            }
            perScript.push({ name: sc.scriptName || '(no name)', where, find: String(sc.findRegex ?? '').slice(0, 90), ms, biggest });
        }
        perScript.sort((a, b) => b.ms - a.ms);
    }
    // 2. the card's fields with macros filled in (SillyTavern does this for every prompt)
    if (typeof c.getCharacterCardFields === 'function') {
        onProgress('Filling in the card\'s macros…');
        steps.push(await step('Card fields with SillyTavern macros filled in', () => { c.getCharacterCardFields(); }));
    }
    // 3. macros over every message (some prompt parts and extensions do this)
    if (typeof c.substituteParams === 'function') {
        onProgress('SillyTavern macros over the chat…');
        steps.push(await step('SillyTavern macros over every message', () => { for (const m of chat) c.substituteParams(String(m?.mes ?? '')); }));
    }
    // 4. a whole prompt build, the way SillyTavern does it after a chat opens
    let inside = [];
    if (dryRun && typeof c.generate === 'function') {
        onProgress('Building a whole prompt (this is the slow one: it can take as long as the freeze)…');
        const t0 = now();
        steps.push(await step('One whole prompt build (dry run, as SillyTavern does after opening a chat)', async () => { await c.generate('normal', {}, true); }));
        // what happened inside it, and the longest stretch with nothing in between
        const { eventsBetween } = await import('./freeze.js');
        const t1 = now();
        const pts = [{ name: 'start', start: t0 }, ...eventsBetween(t0, t1), { name: 'end', start: t1 }];
        let gap = { ms: 0, from: '', to: '' };
        for (let i = 1; i < pts.length; i++) {
            const g = pts[i].start - pts[i - 1].start;
            if (g > gap.ms) gap = { ms: g, from: pts[i - 1].name, to: pts[i].name };
        }
        inside = [`Inside the prompt build: ${pts.slice(1, -1).map(p => `${p.name} at ${secs(p.start - t0)}`).join(', ') || 'no events'}`];
        if (gap.ms > 500) inside.push(`Longest stretch: ${secs(gap.ms)} between ${gap.from} and ${gap.to}`);
    }
    out.push('Timed steps (each one alone):');
    for (const s of steps) out.push(`  ${s.label}: ${secs(s.ms)}${s.note ? ` (${s.note})` : ''}`);
    const slowScripts = perScript.filter(x => x.ms >= 100).slice(0, 6);
    if (slowScripts.length) {
        out.push('Slowest SillyTavern regex scripts (each over the whole chat):');
        for (const x of slowScripts) out.push(`  ${secs(x.ms)}: "${x.name}" (${x.where}) find ${x.find}${x.biggest ? `, slow on a ${kb(x.biggest * 2)} message` : ''}`);
    } else if (perScript.length) out.push(`Each SillyTavern regex script alone: all under 0.1 s (${perScript.length} timed)`);
    out.push(...inside);
    const worst = [...steps].sort((a, b) => b.ms - a.ms)[0];
    if (worst && worst.ms > 1000) out.push(`Slowest: ${worst.label}.`);
    return out;
}

/** The window: explains, runs, shows the result to copy. */
export async function openProbe() {
    const c = ctx();
    const box = document.createElement('div');
    box.innerHTML = `<h3>Find the slow part</h3>
<p>Runs the pieces of work SillyTavern does when it builds a prompt for this chat, one at a time, and times each. Use it when the page freezes and the Performance report can't say why (Safari). The page will freeze while each step runs: in Safari that may take as long as the freezes you've seen.</p>
<label class="checkbox_label"><input type="checkbox" class="risu-probe-dry" checked><span>Also time one whole prompt build (the slowest step; nothing is sent to the AI)</span></label>`;
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Run', cancelButton: 'Cancel' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return null;
    const dryRun = box.querySelector('.risu-probe-dry').checked;
    const t = globalThis.toastr?.info('Starting…', 'Find the slow part', { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false });
    let lines;
    try {
        lines = await runProbe({ dryRun, onProgress: (m) => t?.find?.('.toast-message').text(m) });
    } finally {
        if (t) globalThis.toastr?.clear(t);
    }
    const ta = document.createElement('textarea');
    ta.className = 'text_pole'; ta.rows = 12; ta.style.width = '100%'; ta.readOnly = true;
    ta.value = lines.join('\n');
    const wrap = document.createElement('div');
    wrap.innerHTML = '<h3>Find the slow part: result</h3><p>Copy this into your report.</p>';
    wrap.append(ta);
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close' });
    return lines;
}
