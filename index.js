// RisuAI Compatibility for SillyTavern — entry point.
// Imports RisuAI bots, modules and presets (with assets), and runs Risu's
// CBS syntax, regex scripts, trigger scripts (V1/V2 + Lua), lorebook engine,
// background embeddings and HTML/CSS message rendering inside SillyTavern.

import { getSettings } from './st/settings.js';
import { loadMarkdownIt } from './risu/shim.js';
import { initRPack } from './lib/formats.js';
import { installMacroShield } from './st/shield.js';
import { markDirty } from './st/bridge.js';
import { checkLastFreeze, showFreezeNotice } from './st/freeze.js';
import { installItemizationSlimming } from './st/itemslim.js';
import {
    onMessageSent, generationInterceptor, onChatCompletionPromptReady, onTextPromptReady,
    onMessageReceived, onChatChanged, onAnyMessageChange, watchEmotions, onWorldInfoEntriesLoaded, clearPendingWorldInfo, RISU_WI_WORLD, noteStWorldInfo,
} from './st/runtime.js';
import { startObserver, installInteractionHandlers, rerenderAllSoon, installStyleResets, refreshAssetCache } from './st/render.js';
import { startPerfObserver, installChatOpenWatcher } from './st/perf.js';
import { installRequestCounter } from './st/requestlog.js';
import { installBigMessageHandling } from './st/bigmessages.js';
import { installLoreButtonHandler } from './st/loreview.js';
import { onCharacterDeleted } from './st/cleanup.js';
import { renderSettingsPanel, renderCharacterPanel, renderModuleList, addImportButton, addWandMenu, updateToggleButton, renderAuxPanel } from './st/ui.js';

const ctx = () => SillyTavern.getContext();

// Generation interceptor (declared in manifest.json).
globalThis.risuCompatInterceptor = async (chat, contextSize, abort, type) => {
    try { await generationInterceptor(chat, contextSize, abort, type); }
    catch (e) { console.error('[RisuCompat] interceptor failed', e); }
};

/*
 * The RisuAI lorebook reaches the prompt as constant World Info entries of a
 * virtual book ("RisuAI lorebook") that has no file. Other extensions that
 * look entries up by their book (e.g. with /getentryfield) would fail on it,
 * so the entries are added after every other WORLDINFO_ENTRIES_LOADED
 * listener ran, and removed from WORLD_INFO_ACTIVATED before anyone sees it.
 */
function installWorldInfoHooks(c, E) {
    const es = c.eventSource;
    if (!E.WORLDINFO_ENTRIES_LOADED) return;
    const add = (data) => { try { onWorldInfoEntriesLoaded(data); } catch (e) { console.error('[RisuCompat] WI', e); } };
    const hide = (entries) => {
        if (!Array.isArray(entries)) return;
        try { noteStWorldInfo(entries.filter(e => e?.world !== RISU_WI_WORLD)); } catch { }
        for (let i = entries.length - 1; i >= 0; i--) if (entries[i]?.world === RISU_WI_WORLD) entries.splice(i, 1);
    };
    if (!es.makeLast || !es.makeFirst) { // old SillyTavern: plain listeners
        es.on(E.WORLDINFO_ENTRIES_LOADED, add);
        if (E.WORLD_INFO_ACTIVATED) es.on(E.WORLD_INFO_ACTIVATED, hide);
        return;
    }
    const place = () => {
        es.makeLast(E.WORLDINFO_ENTRIES_LOADED, add);
        if (E.WORLD_INFO_ACTIVATED) es.makeFirst(E.WORLD_INFO_ACTIVATED, hide);
    };
    place();
    // Extensions loaded after this one may register too: take the positions again.
    if (E.APP_READY) es.on(E.APP_READY, () => setTimeout(place, 0));
    if (E.GENERATION_STARTED) es.on(E.GENERATION_STARTED, place);
}

async function init() {
    const c = ctx();
    getSettings();
    // before SillyTavern reopens the last chat: pause a bot that froze the page last time
    const froze = checkLastFreeze();
    try { installItemizationSlimming(); } catch (e) { console.warn('[RisuCompat] itemization slimming', e); }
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
    installWorldInfoHooks(c, E);
    on(E.CHARACTER_DELETED, onCharacterDeleted);
    for (const ev of [E.GENERATION_ENDED, E.GENERATION_STOPPED]) on(ev, clearPendingWorldInfo);
    on(E.CHARACTER_EDITED, () => { markDirty(); renderCharacterPanel(); });
    on(E.SETTINGS_UPDATED, () => markDirty());
    for (const ev of [E.CONNECTION_PROFILE_CREATED, E.CONNECTION_PROFILE_DELETED, E.CONNECTION_PROFILE_UPDATED, E.EXTENSION_SETTINGS_LOADED]) on(ev, renderAuxPanel);
    on(E.APP_READY, () => { addImportButton(); addWandMenu(); updateToggleButton(); installStyleResets(); import('./st/imagetags.js').then(m => m.installImageTags()).catch(e => console.warn('[RisuCompat] image tags', e)); if (froze) setTimeout(showFreezeNotice, 500); });

    startPerfObserver();
    installRequestCounter();
    installBigMessageHandling();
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
    import('./st/inspect.js').then(m => m.installInspectHandlers()).catch(e => console.error('[RisuCompat] inspect', e));
    startObserver();
    watchEmotions();
    window.addEventListener('risu-compat-modules-changed', () => { renderModuleList(); markDirty(); refreshAssetCache(); rerenderAllSoon(30, { hard: true }); });

    // Load optional libraries in the background.
    initRPack().catch(e => console.warn('[RisuCompat] rpack map', e));
    loadMarkdownIt().then(() => rerenderAllSoon(30, { hard: true }));

    if (c.characterId !== undefined) await onChatChanged();
    if (froze) setTimeout(showFreezeNotice, 6000); // in case APP_READY came before this extension
    console.log('[RisuCompat] ready');
}

jQuery(async () => {
    try { await init(); }
    catch (e) { console.error('[RisuCompat] init failed', e); }
});
