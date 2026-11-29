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
    ['assistant', 'Bot assistant', 'The bot assistant chat (wand menu)'],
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
        return await ctx().generateRaw(req);
    } catch (e) {
        throw new Error(describeError(e));
    } finally {
        if (key) ownPrompts.delete(key);
    }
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

export async function sendRisuRequest(messages, mode = 'model', opts = {}) {
    messages = (messages ?? []).map(m => (typeof m?.content === 'string' ? { ...m, content: wellFormed(m.content) } : m));
    const profileId = profileForMode(mode);
    if (!profileId) return String(await mainRequest(messages, opts) ?? '');
    const s = getSettings();
    const svc = ctx().ConnectionManagerRequestService;
    try {
        const prompt = svc.constructPrompt(messages, profileId);
        const res = await svc.sendRequest(profileId, prompt, Number(opts.maxTokens) || Number(s.auxMaxTokens) || 1024, { stream: false, extractData: true, includePreset: true, includeInstruct: true });
        const text = typeof res === 'string' ? res : (res?.content ?? '');
        return String(text);
    } catch (e) {
        const detail = e?.cause?.message ?? e?.message ?? String(e);
        if (s.auxFallbackToMain) {
            console.warn('[RisuCompat] aux model failed, using the main connection:', detail);
            return String(await mainRequest(messages, opts) ?? '');
        }
        throw new Error(`Auxiliary model request failed: ${detail}`);
    }
}
