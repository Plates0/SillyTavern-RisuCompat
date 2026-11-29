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

function mainRequest(messages, opts = {}) {
    const req = { prompt: messages };
    if (opts.maxTokens) req.responseLength = Number(opts.maxTokens);
    return ctx().generateRaw(req);
}

/**
 * Sends a Risu-style request. Returns the response text.
 * @param {{role:string, content:string}[]} messages
 * @param {string} mode Risu model slot: model | submodel | emotion | memory | otherAx | translate
 */
export async function sendRisuRequest(messages, mode = 'model', opts = {}) {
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
