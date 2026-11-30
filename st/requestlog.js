// Request log: how many requests went to the AI for one turn, and why.
// Every text generation from this browser goes through SillyTavern's
// /api/backends/…/generate endpoint, so those are counted there; the ones
// this extension makes are labelled with what asked for them.

let turn = null;
let installed = false;

const GEN_RE = /\/api\/backends\/[^?]*generate/;

/** A new turn: the user sent a message, or a reply is regenerated. */
export function startTurn(by) {
    // the last turn's reply keeps its final count
    refresh(turn);
    turn = { at: Date.now(), by, total: 0, known: [], msg: null };
    return turn;
}
export const currentTurn = () => turn;

/** Something this extension (or the bot through it) is about to send. */
export function noteRequest(what, via, mode = '', about = '') {
    if (!turn) return null;
    const entry = { what, via, mode, about, at: Date.now() - turn.at, ok: null };
    turn.known.push(entry);
    refresh();
    return entry;
}
/** How a request ended: true, or the error message. */
export function noteOutcome(entry, ok, error = '') {
    if (!entry) return;
    entry.ok = ok;
    if (!ok) entry.error = String(error ?? '').slice(0, 160);
    refresh();
}

/** The reply of this turn: its saved list follows every new request. */
export function attachTurn(msg) {
    if (!turn || !msg) return;
    turn.msg = msg;
    refresh();
}
function refresh(t = turn) {
    const r = t?.msg?.extra?.risu_lore;
    if (r) r.requests = summary(t);
}

/** Counts every generation request this page sends. */
export function installRequestCounter() {
    if (installed || typeof globalThis.fetch !== 'function') return;
    installed = true;
    const orig = globalThis.fetch;
    globalThis.fetch = function (input, init) {
        let gen = false, url = '';
        try {
            url = typeof input === 'string' ? input : input?.url ?? '';
            gen = GEN_RE.test(url) && (init?.method ?? 'GET').toUpperCase() === 'POST';
            if (turn && gen) { turn.total++; refresh(); }
        } catch { /* never break SillyTavern's own requests */ }
        const p = orig.apply(this, arguments);
        if (gen) p.then(res => { if (!res.ok) keepFailure(url, res); }, err => keepFailure(url, null, err)).catch(() => { });
        return p;
    };
}

/** The last failed generation requests, as the browser saw them. */
export const recentFailures = [];
async function keepFailure(url, res, err) {
    let body = '';
    try { body = res ? (await res.clone().text()).slice(0, 4000) : String(err?.message ?? err); } catch { }
    recentFailures.push({ at: Date.now(), url: url.replace(/^.*\/api\/backends\//, ''), status: res?.status ?? 0, statusText: res?.statusText ?? 'network error', body });
    if (recentFailures.length > 20) recentFailures.shift();
}

/** A short, saved summary of the turn. */
export function summary(t = turn) {
    if (!t) return null;
    const groups = new Map();
    for (const k of t.known) {
        const key = `${k.what}|${k.via}|${k.mode}|${k.about ?? ''}`;
        const g = groups.get(key) ?? { what: k.what, via: k.via, mode: k.mode, about: k.about ?? '', n: 0, failed: 0, error: '' };
        g.n++;
        if (k.ok === false) { g.failed++; g.error ||= k.error ?? ''; }
        groups.set(key, g);
    }
    const known = [...groups.values()];
    const knownCount = t.known.length;
    return { total: Math.max(t.total, knownCount), known, other: Math.max(0, t.total - knownCount) };
}

export function requestsHtml(r, esc) {
    if (!r || !r.total) return '';
    const rows = r.known.map(k => `<li>${k.n > 1 ? `${k.n} × ` : ''}${esc(k.what)}${k.via ? ` <small>(${esc(k.via)}${k.mode && k.mode !== 'model' ? `, ${esc(k.mode)} model` : ''})</small>` : ''}${k.failed ? ` <span class="risu-req-failed">✗ ${k.failed > 1 ? `${k.failed} failed` : 'failed'}${k.error ? `: ${esc(k.error)}` : ''}</span>` : ''}${k.about ? `<div class="risu-lore-note">asked: “${esc(k.about)}”</div>` : ''}</li>`);
    if (r.other) rows.push(`<li>${r.other > 1 ? `${r.other} × ` : ''}another extension or SillyTavern feature <small>(not RisuAI: summarize, expressions, image prompts, vector storage, auto-continue…)</small></li>`);
    return `<div class="risu-lore-size"><b>Requests to the AI this turn:</b> ${r.total}<ul>${rows.join('')}</ul></div>`;
}
