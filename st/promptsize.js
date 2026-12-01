// Prompt size: SillyTavern counts the prompt (for "Prompt Itemization")
// before this extension finishes it: RisuAI macros, {{position}} lorebook
// slots, post-history instructions and Lua editRequest scripts change it
// afterwards. This measures the prompt at each step, corrects the
// itemization numbers, and keeps a short breakdown for the lorebook popup.

const ctx = () => SillyTavern.getContext();

const textOf = (m) => typeof m?.content === 'string' ? m.content
    : Array.isArray(m?.content) ? m.content.filter(p => p?.type === 'text').map(p => p.text ?? '').join('\n') : '';

let pending = null;
let ready = null;

/** Call with the prompt as SillyTavern built it, then after each step. */
export function sizeStage(name, msgs) {
    if (name === 'built') pending = { stages: [] };
    if (!pending) return;
    pending.stages.push({ name, roles: msgs.map(m => m?.role ?? ''), texts: msgs.map(textOf) });
}

/** The prompt was sent: keep the measurements for the reply. */
export function sizeSent(msgs) {
    if (!pending) return;
    pending.final = msgs.map(m => ({ role: m.role, content: textOf(m) }));
    ready = pending;
    pending = null;
}

export function dropSizes() { pending = null; ready = null; }

export async function counter() {
    const c = ctx();
    const cache = new Map();
    return async (t) => {
        if (!t) return 0;
        if (cache.has(t)) return cache.get(t);
        let n;
        try { n = typeof c.getTokenCountAsync === 'function' ? await c.getTokenCountAsync(t) : Math.ceil(t.length / 3.5); }
        catch { n = Math.ceil(t.length / 3.5); }
        cache.set(t, n);
        return n;
    };
}

const STAGE_LABEL = {
    parsed: 'RisuAI macros and {{position}} lorebook slots',
    phi: 'post-history instructions and trigger prompts',
    lua: 'Lua editRequest scripts',
};

/**
 * Counts the stages and returns the breakdown:
 * { built, sent, steps: [{ label, tokens }], grew: [{ at, role, from, to }], historyDelta }
 */
export async function measure(r = ready) {
    if (!r?.stages?.length) return null;
    const count = await counter();
    const perStage = [];
    for (const st of r.stages) {
        const counts = [];
        for (const t of st.texts) counts.push(await count(t));
        perStage.push({ name: st.name, roles: st.roles, counts, total: counts.reduce((a, b) => a + b, 0) });
    }
    const built = perStage[0];
    const steps = [];
    for (let i = 1; i < perStage.length; i++) {
        const d = perStage[i].total - perStage[i - 1].total;
        if (d) steps.push({ label: STAGE_LABEL[perStage[i].name] ?? perStage[i].name, tokens: d });
    }
    // which messages grew the most when RisuAI syntax was applied
    const parsed = perStage.find(s => s.name === 'parsed') ?? built;
    const grew = [];
    if (parsed !== built && parsed.counts.length === built.counts.length) {
        built.counts.forEach((n, i) => { if (parsed.counts[i] !== n) grew.push({ at: i + 1, role: built.roles[i], from: n, to: parsed.counts[i] }); });
        grew.sort((a, b) => Math.abs(b.to - b.from) - Math.abs(a.to - a.from));
    }
    const firstHistory = built.roles.findIndex(x => x !== 'system');
    let historyDelta = 0;
    if (parsed !== built && firstHistory >= 0 && parsed.counts.length === built.counts.length) {
        for (let i = firstHistory; i < built.counts.length; i++) historyDelta += parsed.counts[i] - built.counts[i];
    }
    const sent = perStage.at(-1).total;
    return { built: built.total, sent, steps, grew: grew.slice(0, 5), historyDelta, messages: perStage.at(-1).counts.length };
}

export async function itemized() {
    for (const p of ['../../../../itemized-prompts.js', '../../../../../script.js']) {
        try {
            const m = await import(p);
            if (Array.isArray(m.itemizedPrompts)) return m;
        } catch { /* older or newer SillyTavern: try the next place */ }
    }
    return null;
}

/**
 * The reply arrived: measure, add what the extension added to its prompt
 * itemization, and put the prompt as really sent in its "raw prompt".
 */
export async function finishSizes(mesId) {
    const r = ready;
    ready = null;
    if (!r) return null;
    const size = await measure(r);
    if (!size) return null;
    size.at = Date.now();
    try {
        size.itemization = await fixItemization(mesId, size, r.final);
    } catch (e) {
        console.warn('[RisuCompat] prompt itemization', e);
        size.itemization = { ok: false, why: `error: ${e?.message ?? e}` };
    }
    return size;
}

const ITEM_NUMS = ['oaiStartTokens', 'oaiPromptTokens', 'oaiMainTokens', 'oaiNsfwTokens', 'oaiBiasTokens', 'oaiImpersonateTokens', 'oaiJailbreakTokens', 'oaiNudgeTokens', 'oaiConversationTokens'];
const ITEM_TEXTS = ['worldInfoString', 'beforeScenarioAnchor', 'afterScenarioAnchor'];

/** The total SillyTavern's itemization shows for an entry (same sum as its popup). */
async function itemizationTotal(entry, count) {
    let n = 0;
    for (const k of ITEM_NUMS) n += Number(entry[k]) || 0;
    for (const k of ITEM_TEXTS) n += await count(typeof entry[k] === 'string' ? entry[k] : '');
    return n;
}

/**
 * Makes the reply's itemization add up to what was sent. Two things are
 * missing from SillyTavern's own numbers: what this extension changed after
 * SillyTavern counted, and prompts SillyTavern inserted into the chat that
 * its total leaves out (lorebook entries at a depth, extension prompts).
 */
async function fixItemization(mesId, size, finalPrompt) {
    const m = await itemized();
    if (!m) return { ok: false, why: 'SillyTavern\'s itemization module wasn\'t found' };
    if (ctx().mainApi && ctx().mainApi !== 'openai') return { ok: false, why: 'only Chat Completion itemization is corrected' };
    let entry = null;
    for (let tries = 0; tries < 15 && !entry; tries++) {
        const all = m.itemizedPrompts.filter(e => Number(e?.mesId) === Number(mesId));
        entry = all[0] ?? null; // the one SillyTavern shows
        if (!entry) await new Promise(res => setTimeout(res, 200));
    }
    if (!entry) return { ok: false, why: `no itemization entry for message ${mesId}` };
    if (typeof entry.oaiConversationTokens !== 'number' && typeof entry.oaiPromptTokens !== 'number') return { ok: false, why: 'the entry has no Chat Completion token counts' };
    if (entry.__risuSize) return { ok: true, before: entry.__risuSize.before, after: entry.__risuSize.after };
    const count = await counter();
    const before = await itemizationTotal(entry, count);
    const ours = size.sent - size.built;           // what the extension changed
    const unlisted = size.built - before;           // in the prompt, but not in SillyTavern's total
    const toHistory = size.historyDelta + Math.max(0, unlisted);
    const toPrompt = ours - size.historyDelta + Math.min(0, unlisted);
    if (typeof entry.oaiConversationTokens === 'number') entry.oaiConversationTokens += toHistory;
    else entry.oaiPromptTokens += toHistory;
    if (typeof entry.oaiPromptTokens === 'number') entry.oaiPromptTokens += toPrompt;
    else entry.oaiConversationTokens += toPrompt;
    if (Array.isArray(entry.rawPrompt) && finalPrompt) entry.rawPrompt = finalPrompt;
    const after = await itemizationTotal(entry, count);
    entry.__risuSize = { built: size.built, sent: size.sent, before, after };
    try { await m.saveItemizedPrompts?.(ctx().getCurrentChatId?.()); } catch { }
    return { ok: true, before, after };
}

function itemNote(it) {
    if (!it) return '';
    if (it === true) return '<div class="risu-lore-note">Prompt Itemization for this reply includes these now.</div>';
    if (it.ok) return `<div class="risu-lore-note">Prompt Itemization for this reply: ${fmt(it.before)} → ${fmt(it.after)} tokens, to match what was sent. Its raw prompt is the one that was sent.</div>`;
    return `<div class="risu-lore-note">Prompt Itemization couldn't be corrected: ${it.why}.</div>`;
}

const fmt = (n) => Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

/** HTML for the lorebook popup. */
export function sizeHtml(size, esc) {
    if (!size) return '';
    const added = size.sent - size.built;
    const steps = size.steps.map(s => `<li>${s.tokens > 0 ? '+' : '−'}${fmt(Math.abs(s.tokens))} tokens: ${esc(s.label)}</li>`).join('');
    const grew = size.grew.length ? `<div class="risu-lore-note">Changed most: ${size.grew.map(g => `message ${g.at} (${esc(g.role)}) ${fmt(g.from)} → ${fmt(g.to)}`).join(' · ')}</div>` : '';
    return `<div class="risu-lore-size"><b>Prompt size:</b> about ${fmt(size.sent)} tokens sent${added ? ` (SillyTavern counted ${fmt(size.built)} before RisuAI finished the prompt)` : ''}.
${steps ? `<ul>${steps}</ul>` : ''}${grew}${itemNote(size.itemization)}</div>`;
}
