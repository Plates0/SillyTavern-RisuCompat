// Extension settings (stored in SillyTavern's extension_settings.risuCompat).

const ctx = () => SillyTavern.getContext();
export const SETTINGS_KEY = 'risuCompat';

export const DEFAULTS = Object.freeze({
    enabled: true,
    applyToAll: false,          // run CBS/regex on non-Risu characters too
    renderMessages: true,       // Risu-style message rendering (HTML/CSS, assets)
    runTriggers: true,
    runLua: true,
    lorebookEngine: true,       // Risu lorebook engine (decorators, @@depth ...)
    backgroundEmbedding: true,
    fixedUI: true,
    fitScreen: true,            // phones: keep floating bot UI between the top bar and the browser's toolbars
    slimItemization: true,      // keep full Prompt Itemization texts only for the last replies (RisuAI bots)
    slimItemizationAll: false,  // … also for non-RisuAI bots the extension is active on (modules, applyToAll)
    itemizationKeep: 2,
    showEditorButton: true,     // pencil button next to the chat input
    showBusyIndicator: true,    // spinner while RisuAI work keeps the page busy
    showLoreButton: true,       // book button on messages: which lorebook entries were used
    loreViaWorldInfo: true,     // Chat Completion: send the RisuAI lorebook through World Info slots
    cleanupOnDelete: true,
    translateTarget: 'English', // bot translator: target language
    translateMaxTokens: 8000,   // bot translator: max reply tokens per request
    translateBatchChars: 3500,  // bot translator: characters of text per request
    assistantMaxTokens: 8000,   // bot assistant: max reply tokens
    assistantMaxRequests: 8,    // bot assistant: requests per question (each lookup round is one)
    assistantContextChars: 'normal', // bot assistant context budget: small | normal | large | custom
    assistantContextTokens: 10000,   // bot assistant: custom context budget (estimated tokens)
    translateConcurrency: 3,    // bot translator: requests at once
    hubMode: 'button',          // feature hub: button | tab | both | menu (wand menu only)
    hubTabSide: 'right',        // edge tab: left | right
    hubLocked: false,           // the hub button/tab can't be dragged
    showRequestPill: true,      // a pill while the bot's scripts wait for the AI
    wandMenuAll: false,         // also list every feature in the wand menu
    uploadSprites: true,        // also register emotion images as ST expressions
    syncExpressions: true,      // @@emo → /expression-set
    loreBookDepth: 5,
    loreBookToken: 800,
    assetWidth: -1,
    assetMaxDifference: 4,
    unformatQuotes: false,
    templateDefaultVariables: '',
    wasmoonUrl: '',
    auxModels: { default: '' },  // Risu aux job → Connection Manager profile id ('' = main connection)
    auxMaxTokens: 1024,
    auxFallbackToMain: true,
    auxRetries: 0,              // extra tries on an aux model before falling back / giving up
    realmSort: 'recommended',
    realmNsfw: false,
    realmTermsAccepted: false,
    modules: [],                // imported RisuAI modules
    enabledModules: [],         // module ids enabled for every chat
    debug: false,
});

export function getSettings() {
    const es = ctx().extensionSettings;
    if (!es[SETTINGS_KEY]) es[SETTINGS_KEY] = structuredClone(DEFAULTS);
    const s = es[SETTINGS_KEY];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined) s[k] = structuredClone(v);
    }
    // 0.7.0: the assistant's reply length became a setting; the old fixed 4000 was too short for thinking models
    if (!s.assistantReplyMigrated) { if (Number(s.assistantMaxTokens) === 4000) s.assistantMaxTokens = 8000; s.assistantReplyMigrated = true; }
    return s;
}

export function saveSettings() { ctx().saveSettingsDebounced(); }

export function getModuleById(id) {
    const s = getSettings();
    return s.modules.find(m => m.id === id || (m.namespace && m.namespace === id)) ?? null;
}

export function debug(...args) {
    if (getSettings().debug) console.debug('[RisuCompat]', ...args);
}
