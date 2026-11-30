// Auxiliary models: RisuAI lets background jobs (emotion, memory, translate,
// sub-model, and Lua axLLM "otherAx") use a different model than the chat.
// Here each job can be routed to a SillyTavern Connection Manager profile,
// without touching the main connection.

import { getSettings } from './settings.js';

const ctx = () => SillyTavern.getContext();

export const AUX_JOBS = [
    ['submodel', 'Sub-model', 'Used by V2 "Run LLM" effects set to sub-model, and Lua axLLM with mode "submodel"'],
    ['otherAx', 'Other (Lua axLLM)', 'Default mode of Lua axLLM(...)'],
    ['emotion', 'Emotion', 'Lua axLLM with mode "emotion"'],
    ['memory', 'Memory', 'Lua axLLM with mode "memory"'],
    ['translate', 'Translate', 'Lua axLLM with mode "translate", and the bot translator'],
    ['assistant', 'Bot assistant', 'The bot assistant chat (RisuAI hub)'],
];
const AUX_MODES = new Set(AUX_JOBS.map(j => j[0]));

export function connectionManagerAvailable() {
    const c = ctx();
    return !!c.ConnectionManagerRequestService && !c.extensionSettings.disabledExtensions?.includes('connection-manager')
        && Array.isArray(c.extensionSettings.connectionManager?.profiles);
}

/** Connection profiles that can be used for requests. */
export function listProfiles() {
    if (!connectionManagerAvailable()) return [];
    try { return ctx().ConnectionManagerRequestService.getSupportedProfiles(); }
    catch { return []; }
}

/** Profile id for a Risu request mode, or '' for the main connection. */
export function profileForMode(mode) {
    if (!AUX_MODES.has(mode)) return '';
    const aux = getSettings().auxModels ?? {};
    const id = aux[mode] || aux.default || '';
    if (!id) return '';
    return listProfiles().some(p => p.id === id) ? id : '';
}

/*
 * Requests the extension makes on its own (bot assistant, translator, Lua
 * axLLM…) go through SillyTavern's generateRaw, which fires the same
 * prompt-ready events as a roleplay message. The extension's prompt hooks
 * must leave these alone: otherwise RisuAI syntax inside them (e.g. bot code
 * the assistant is reading) would be evaluated before the model sees it.
 */
const ownPrompts = new Set();
/** Is this prompt (array of messages or text) one of the extension's own requests? */
export function isOwnRequest(promptOrChat) {
    if (!ownPrompts.size) return false;
    if (typeof promptOrChat === 'string') { for (const k of ownPrompts) if (promptOrChat.includes(k)) return true; return false; }
    const first = Array.isArray(promptOrChat) ? promptOrChat.find(m => typeof m?.content === 'string' && m.content) : null;
    return !!first && [...ownPrompts].some(k => first.content.includes(k));
}

async function mainRequest(messages, opts = {}) {
    const req = { prompt: messages };
    if (opts.maxTokens) req.responseLength = Number(opts.maxTokens);
    const first = messages.find(m => typeof m?.content === 'string' && m.content)?.content ?? '';
    const key = first.slice(0, 200);
    if (key) ownPrompts.add(key);
    try {
        const p = ctx().generateRaw(req);
        if (!opts.signal) return await p;
        // stopping: stop waiting at once, and ask SillyTavern to cancel the request
        return await abortable(p, opts.signal, () => {
            try { const c = ctx(); c.eventSource?.emit?.(c.eventTypes?.GENERATION_STOPPED ?? c.event_types?.GENERATION_STOPPED ?? 'generation_stopped'); } catch { }
        });
    } catch (e) {
        if (e?.name === 'AbortError' || opts.signal?.aborted) throw stoppedError();
        throw new Error(describeError(e));
    } finally {
        if (key) ownPrompts.delete(key);
    }
}

const stoppedError = () => Object.assign(new Error('Stopped.'), { name: 'AbortError', stopped: true });

/** Resolves like `p`, or rejects as soon as `signal` aborts (calling onAbort once). */
function abortable(p, signal, onAbort) {
    if (signal.aborted) { onAbort?.(); p.catch(() => { }); return Promise.reject(stoppedError()); }
    return new Promise((resolve, reject) => {
        const stop = () => { onAbort?.(); reject(stoppedError()); };
        signal.addEventListener('abort', stop, { once: true });
        p.then(v => { signal.removeEventListener('abort', stop); resolve(v); }, e => { signal.removeEventListener('abort', stop); reject(e); });
    });
}

/** Readable text for whatever generateRaw threw (it sometimes throws the response JSON). */
export function describeError(e) {
    if (e instanceof Error) return e.message || String(e);
    const msg = e?.error?.message ?? e?.message ?? (typeof e?.error === 'string' ? e.error : null);
    if (msg) return String(msg);
    try { return JSON.stringify(e).slice(0, 400); } catch { return String(e); }
}

/**
 * Sends a Risu-style request. Returns the response text.
 * @param {{role:string, content:string}[]} messages
 * @param {string} mode Risu model slot: model | submodel | emotion | memory | otherAx | translate
 */
/**
 * Text that every API accepts: no half emoji (lone UTF-16 surrogates, e.g.
 * from cutting a string in the middle of one) and no NUL characters. Some
 * providers answer such requests with a bare "Internal Server Error".
 */
export function wellFormed(text) {
    let t = String(text ?? '');
    t = typeof t.toWellFormed === 'function' ? t.toWellFormed() : t.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
    return t.replace(/\u0000/g, '');
}

/* ---- Raw reply capture (diagnostics) ----------------------------------
 * generateRaw only returns the text, so when it fails ("No message
 * generated") nobody can tell why. While a request asks for it, the
 * SillyTavern server's reply to it is copied here: it has the provider's
 * finish reason, safety blocks, and so on.
 */
let capture = null;
let fetchWrapped = false;
export let lastCapture = null;
function wrapFetch() {
    if (fetchWrapped || typeof globalThis.fetch !== 'function') return;
    fetchWrapped = true;
    const orig = globalThis.fetch;
    globalThis.fetch = async function (input, init) {
        const res = await orig.apply(this, arguments);
        try {
            const c = capture;
            const url = typeof input === 'string' ? input : input?.url ?? '';
            if (c && !c.pending && /\/api\/backends\/[^?]*generate/.test(url) && typeof init?.body === 'string' && (!c.needle || init.body.includes(c.needle))) {
                c.status = res.status;
                c.pending = res.clone().text().then(t => { c.raw = t.slice(0, 20000); }).catch(() => { });
            }
        } catch { /* never break SillyTavern's own requests */ }
        return res;
    };
}

/** A short explanation of a provider's reply (finish reason, blocks, what came back). */
export function explainRawReply(raw) {
    if (!raw) return '';
    let j;
    try { j = JSON.parse(raw); } catch { return `not JSON: ${raw.slice(0, 160)}`; }
    const out = [];
    const err = j?.error?.message ?? (typeof j?.error === 'string' ? j.error : null) ?? j?.message;
    if (err) out.push(`error "${String(err).slice(0, 200)}"`);
    const choice = j?.choices?.[0];
    if (choice) {
        if (choice.finish_reason) out.push(`finish_reason "${choice.finish_reason}"`);
        if (choice.native_finish_reason && choice.native_finish_reason !== choice.finish_reason) out.push(`native_finish_reason "${choice.native_finish_reason}"`);
        const msg = choice.message ?? {};
        const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map(p => p?.text ?? '').join('') : '';
        out.push(`text ${content.length} chars`);
        const reasoning = msg.reasoning_content ?? msg.reasoning ?? '';
        if (reasoning) out.push(`thinking ${String(reasoning).length} chars`);
        if (msg.tool_calls?.length) out.push(`${msg.tool_calls.length} tool call(s) instead of text`);
        if (msg.refusal) out.push(`refusal "${String(msg.refusal).slice(0, 200)}"`);
    } else if (Array.isArray(j?.choices)) out.push('no choices');
    const cand = j?.candidates?.[0];
    if (cand?.finishReason) out.push(`finishReason "${cand.finishReason}"`);
    if (j?.promptFeedback?.blockReason) out.push(`blocked: ${j.promptFeedback.blockReason}`);
    if (j?.stop_reason) out.push(`stop_reason "${j.stop_reason}"`);
    if (Array.isArray(j?.content)) out.push(`text ${j.content.filter(p => p?.type === 'text').map(p => p.text).join('').length} chars`);
    const u = j?.usage ?? j?.usageMetadata;
    if (u) {
        const inT = u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount;
        const outT = u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount;
        const think = u.completion_tokens_details?.reasoning_tokens ?? u.thoughtsTokenCount;
        out.push(`tokens in ${inT ?? '?'} / out ${outT ?? '?'}${think ? ` (thinking ${think})` : ''}`);
    }
    return out.join(', ') || 'no recognizable fields';
}

export async function sendRisuRequest(messages, mode = 'model', opts = {}) {
    messages = (messages ?? []).map(m => (typeof m?.content === 'string' ? { ...m, content: wellFormed(m.content) } : m));
    if (opts.capture) {
        wrapFetch();
        const c = { needle: opts.capture === true ? '' : String(opts.capture), raw: '', status: 0, pending: null };
        capture = c;
        try { return await sendRisuRequestInner(messages, mode, opts); }
        catch (e) {
            await Promise.race([c.pending, new Promise(r => setTimeout(r, 1500))]);
            lastCapture = c;
            throw Object.assign(e instanceof Error ? e : new Error(describeError(e)), { raw: c.raw, status: c.status });
        } finally {
            if (capture === c) capture = null;
            if (!lastCapture || lastCapture !== c) { await Promise.race([c.pending, new Promise(r => setTimeout(r, 300))]); lastCapture = c; }
        }
    }
    return sendRisuRequestInner(messages, mode, opts);
}

async function sendRisuRequestInner(messages, mode, opts) {
    const profileId = profileForMode(mode);
    if (!profileId) return String(await mainRequest(messages, opts) ?? '');
    const s = getSettings();
    const svc = ctx().ConnectionManagerRequestService;
    // tries on the aux model before giving up (or falling back to the main connection)
    const retries = Math.max(0, Math.min(10, Math.round(Number(s.auxRetries) || 0)));
    let detail = '';
    for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt) {
            opts.onRetry?.(attempt, retries);
            await new Promise(r => setTimeout(r, Math.min(8000, 1000 * 2 ** (attempt - 1))));
        }
        try {
            const prompt = svc.constructPrompt(messages, profileId);
            if (opts.signal?.aborted) throw stoppedError();
            const sent = svc.sendRequest(profileId, prompt, Number(opts.maxTokens) || Number(s.auxMaxTokens) || 1024, { stream: false, extractData: true, includePreset: true, includeInstruct: true, ...(opts.signal ? { signal: opts.signal } : {}) });
            const res = opts.signal ? await abortable(sent, opts.signal) : await sent;
            const text = String(typeof res === 'string' ? res : (res?.content ?? ''));
            // an empty reply is a failed request too (often a filter, or thinking only)
            if (text.trim()) return text;
            detail = 'empty reply';
        } catch (e) {
            if (opts.signal?.aborted || e?.stopped) throw stoppedError();
            detail = e?.cause?.message ?? e?.message ?? String(e);
        }
        if (opts.signal?.aborted) throw stoppedError();
        console.warn(`[RisuCompat] aux model ${mode} failed (try ${attempt + 1} of ${retries + 1}): ${detail}`);
    }
    if (s.auxFallbackToMain) {
        console.warn('[RisuCompat] aux model failed, using the main connection:', detail);
        opts.onFallback?.();
        return String(await mainRequest(messages, opts) ?? '');
    }
    if (detail === 'empty reply') return '';
    throw new Error(`Auxiliary model request failed${retries ? ` (${retries + 1} tries)` : ''}: ${detail}`);
}
