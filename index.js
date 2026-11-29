// RisuAI Compatibility for SillyTavern — entry point.
// Imports RisuAI bots, modules and presets (with assets), and runs Risu's
// CBS syntax, regex scripts, trigger scripts (V1/V2 + Lua), lorebook engine,
// background embeddings and HTML/CSS message rendering inside SillyTavern.

import { getSettings } from './st/settings.js';
import { loadMarkdownIt } from './risu/shim.js';
import { initRPack } from './lib/formats.js';
import { installMacroShield } from './st/shield.js';
import { markDirty } from './st/bridge.js';
import {
    onMessageSent, generationInterceptor, onChatCompletionPromptReady, onTextPromptReady,
    onMessageReceived, onChatChanged, onAnyMessageChange, watchEmotions, onWorldInfoEntriesLoaded, clearPendingWorldInfo,
} from './st/runtime.js';
import { startObserver, installInteractionHandlers, rerenderAllSoon, installStyleResets } from './st/render.js';
import { startPerfObserver, installChatOpenWatcher } from './st/perf.js';
import { installLoreButtonHandler } from './st/loreview.js';
import { onCharacterDeleted } from './st/cleanup.js';
import { renderSettingsPanel, renderCharacterPanel, renderModuleList, addImportButton, addWandMenu, updateToggleButton, renderAuxPanel } from './st/ui.js';

const ctx = () => SillyTavern.getContext();

// Generation interceptor (declared in manifest.json).
globalThis.risuCompatInterceptor = async (chat, contextSize, abort, type) => {
    try { await generationInterceptor(chat, contextSize, abort, type); }
    catch (e) { console.error('[RisuCompat] interceptor failed', e); }
};

async function init() {
    const c = ctx();
    getSettings();
    if (!installMacroShield()) console.warn('[RisuCompat] SillyTavern macro engine hooks not found; RisuAI {{#if}} blocks may be altered by SillyTavern macros');
    const E = c.eventTypes;
    const on = (ev, fn) => ev && c.eventSource.on(ev, async (...a) => { try { await fn(...a); } catch (e) { console.error('[RisuCompat]', ev, e); } });

    on(E.MESSAGE_SENT, onMessageSent);
    on(E.MESSAGE_RECEIVED, onMessageReceived);
    on(E.CHAT_COMPLETION_PROMPT_READY, onChatCompletionPromptReady);
    on(E.GENERATE_AFTER_COMBINE_PROMPTS, onTextPromptReady);
    on(E.CHAT_CHANGED, async () => { await onChatChanged(); renderCharacterPanel(); renderModuleList(); updateToggleButton(); });
    for (const ev of [E.MESSAGE_EDITED, E.MESSAGE_UPDATED, E.MESSAGE_SWIPED, E.MESSAGE_DELETED, E.MORE_MESSAGES_LOADED, E.CHARACTER_MESSAGE_RENDERED, E.USER_MESSAGE_RENDERED, E.GENERATION_ENDED]) {
        on(ev, onAnyMessageChange);
    }
    on(E.WORLDINFO_ENTRIES_LOADED, onWorldInfoEntriesLoaded);
    on(E.CHARACTER_DELETED, onCharacterDeleted);
    for (const ev of [E.GENERATION_ENDED, E.GENERATION_STOPPED]) on(ev, clearPendingWorldInfo);
    on(E.CHARACTER_EDITED, () => { markDirty(); renderCharacterPanel(); });
    on(E.SETTINGS_UPDATED, () => markDirty());
    for (const ev of [E.CONNECTION_PROFILE_CREATED, E.CONNECTION_PROFILE_DELETED, E.CONNECTION_PROFILE_UPDATED, E.EXTENSION_SETTINGS_LOADED]) on(ev, renderAuxPanel);
    on(E.APP_READY, () => { addImportButton(); addWandMenu(); updateToggleButton(); installStyleResets(); });

    startPerfObserver();
    installChatOpenWatcher((chid) => {
        const cc = ctx();
        const ch = chid != null ? cc.characters?.[Number(chid)] : cc.characters?.[cc.characterId];
        if (!ch) return false;
        if (ch.data?.extensions?.risu_st) return true;
        // The character list only holds "shallow" copies without extension data.
        return (getSettings().knownRisuAvatars ?? []).includes(ch.avatar);
    });

    renderSettingsPanel();
    installStyleResets();
    installInteractionHandlers();
    installLoreButtonHandler();
    startObserver();
    watchEmotions();
    window.addEventListener('risu-compat-modules-changed', () => { renderModuleList(); markDirty(); rerenderAllSoon(30, { hard: true }); });

    // Load optional libraries in the background.
    initRPack().catch(e => console.warn('[RisuCompat] rpack map', e));
    loadMarkdownIt().then(() => rerenderAllSoon(30, { hard: true }));

    if (c.characterId !== undefined) await onChatChanged();
    console.log('[RisuCompat] ready');
}

jQuery(async () => {
    try { await init(); }
    catch (e) { console.error('[RisuCompat] init failed', e); }
});
