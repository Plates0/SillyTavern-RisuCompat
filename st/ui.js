// Settings panel, import buttons, module manager and Risu toggles UI.

import { getSettings, saveSettings, getModuleById } from './settings.js';
import { isPaused, resumeBot } from './freeze.js';
import { importRisuFile } from './importer.js';
import { getCurrentSTCharacter, getRisuData, saveRisuData, isActive, markDirty, sync } from './bridge.js';
import { rerenderAllSoon, renderBackground, refreshAssetCache } from './render.js';
import { perfReport, pageWeightLines, busy, busyStart, paintFrame, CODE_VERSION, extVersion } from './perf.js';
import { openCharacterEditor, openModuleEditor } from './editor.js';
import { AUX_JOBS, listProfiles, connectionManagerAvailable } from './auxmodels.js';
import { openRealmBrowser } from './realm.js';

const ctx = () => SillyTavern.getContext();
const ACCEPT = '.charx,.png,.jpg,.jpeg,.json,.risum,.risup,.risupreset';

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

const SUPPORTED = /\.(charx|png|jpe?g|json|risum|risup|risupreset)$/i;

export function pickAndImport() {
    const input = document.createElement('input');
    input.type = 'file';
    // No `accept` filter: Android/iOS pickers grey out extensions without a
    // known MIME type (.charx, .risum, .risup). Files are checked after picking.
    input.multiple = true;
    input.style.display = 'none';
    // Some browsers only fire `change` for inputs attached to the document.
    document.body.append(input);
    input.addEventListener('change', async () => {
        const files = [...(input.files ?? [])];
        input.remove();
        for (const f of files) {
            if (!SUPPORTED.test(f.name)) {
                globalThis.toastr?.warning(`${f.name}: not a RisuAI file (${ACCEPT.replaceAll(',', ', ')})`, 'RisuAI import');
                continue;
            }
            try { await importRisuFile(f); }
            catch (e) {
                console.error('[RisuCompat] import failed', e);
                globalThis.toastr?.error(`${f.name}: ${e.message ?? e}`, 'RisuAI import failed');
            }
        }
        renderModuleList();
        renderCharacterPanel();
    });
    input.click();
}

const CHECKS = [
    ['enabled', 'Enable RisuAI compatibility'],
    ['renderMessages', 'Render messages like RisuAI (HTML/CSS, assets, regex display scripts)'],
    ['runTriggers', 'Run trigger scripts (V1/V2)'],
    ['runLua', 'Run Lua trigger scripts'],
    ['lorebookEngine', 'Use the RisuAI lorebook engine (decorators like @@depth)'],
    ['loreViaWorldInfo', 'Chat Completion: send the RisuAI lorebook through the preset\'s World Info slots'],
    ['backgroundEmbedding', 'Show background embeddings'],
    ['fixedUI', 'Let floating bot UI stay on screen (turns off the chat blur for RisuAI bots)'],
    ['showRequestPill', 'Show a "waiting for the AI" pill while the bot\'s scripts wait for a reply (auxiliary models, extra requests)'],
    ['fitScreen', 'Fit bot UI to the screen (in the hub\'s phone/tablet layout: inside the chat area, not behind the top bar, input bar or browser toolbars)'],
    ['showEditorButton', 'Show the RisuAI editor button next to the chat input'],
    ['showBusyIndicator', 'Show a loading indicator while the page is busy'],
    ['showLoreButton', 'Show a lorebook button on messages (which RisuAI entries were used)'],
    ['cleanupOnDelete', 'When a RisuAI bot is deleted, offer to delete its leftover assets and expressions'],
    ['uploadSprites', 'Register emotion images as Character Expressions on import'],
    ['syncExpressions', 'Sync @@emo regex results to Character Expressions'],
    ['applyToAll', 'Also apply to non-RisuAI characters (global modules, CBS)'],
    ['unformatQuotes', 'Don\'t color quotes'],
    ['debug', 'Debug logging'],
];

export function renderSettingsPanel() {
    const s = getSettings();
    const html = `
<div id="risu_compat_settings" class="risu-compat-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>RisuAI Compatibility</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="flex-container">
        <div id="risu_compat_import" class="menu_button menu_button_icon"><i class="fa-solid fa-file-import"></i><span>Import RisuAI file</span></div>
        <div id="risu_compat_realm" class="menu_button menu_button_icon"><i class="fa-solid fa-globe"></i><span>Browse RisuRealm</span></div>
        <div id="risu_compat_cleanup" class="menu_button menu_button_icon" title="Delete asset files and expressions that deleted RisuAI bots left behind"><i class="fa-solid fa-broom"></i><span>Clean up unused files</span></div>
      </div>
      <small>Characters (.charx, .png, .jpg, .json), modules (.risum) and presets (.risup). Dropping these files on this panel also works.</small>
      <hr>
      ${CHECKS.map(([k, label]) => `<label class="checkbox_label"><input type="checkbox" data-risu-setting="${k}" ${s[k] ? 'checked' : ''}><span>${esc(label)}</span></label>`).join('')}
      <div class="flex-container">
        <label class="flex1" title="Used when a bot doesn't set its own.">Lorebook scan depth <input type="number" class="text_pole" data-risu-num="loreBookDepth" value="${s.loreBookDepth}" min="1" max="1000"></label>
        <label class="flex1" title="Used when a bot doesn't set its own. 0 = no limit.">Lorebook token budget (0 = no limit) <input type="number" class="text_pole" data-risu-num="loreBookToken" value="${s.loreBookToken}" min="0" max="1000000"></label>
      </div>
      <label>Default variables for every chat (<code>key=value</code> per line)
        <textarea class="text_pole textarea_compact" rows="2" data-risu-text="templateDefaultVariables">${esc(s.templateDefaultVariables)}</textarea></label>
      <hr>
      <b>Auxiliary models</b>
      <div id="risu_compat_aux"></div>
      <hr>
      <div id="risu_compat_char"></div>
      <hr>
      <b>Modules</b>
      <div id="risu_compat_modules"></div>
    </div>
  </div>
</div>`;
    const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    host.insertAdjacentHTML('beforeend', html);
    const root = document.getElementById('risu_compat_settings');
    root.querySelector('#risu_compat_import').addEventListener('click', pickAndImport);
    root.querySelector('#risu_compat_cleanup').addEventListener('click', () => import('./cleanup.js').then(m => m.runCleanup()).catch(e => globalThis.toastr?.error(e.message, 'RisuAI cleanup')));
    root.querySelector('#risu_compat_realm').addEventListener('click', () => openRealmBrowser().catch(e => globalThis.toastr?.error(e.message, 'RisuRealm')));
    root.querySelectorAll('[data-risu-setting]').forEach(el => el.addEventListener('change', async () => {
        // Show the indicator (and let it paint) first: on heavy pages the
        // restyle after a switch can freeze the page for a while.
        const end = busyStart('Applying…');
        await paintFrame();
        setTimeout(end, 0);
        s[el.dataset.risuSetting] = el.checked;
        saveSettings();
        document.body.classList.toggle('risu-compat-fixed-ui', isActive() && s.fixedUI);
        document.body.classList.toggle('risu-compat-fit-screen', isActive() && s.fitScreen);
        updateToggleButton();
        if (el.dataset.risuSetting === 'enabled') import('./hub.js').then(m => m.updateHub());
        // turned off: SillyTavern draws the messages again, so give it the real text back
        if ((el.dataset.risuSetting === 'enabled' || el.dataset.risuSetting === 'renderMessages') && !el.checked) {
            import('./bigmessages.js').then(m => { if (m.unhideAll(ctx().chat)) ctx().reloadCurrentChat?.(); });
        }
        markDirty();
        rerenderAllSoon(30, { hard: true });
        renderBackground();
    }));
    root.querySelectorAll('[data-risu-num]').forEach(el => el.addEventListener('change', () => {
        s[el.dataset.risuNum] = Number(el.value) || 0; saveSettings();
    }));
    root.querySelectorAll('[data-risu-text]').forEach(el => el.addEventListener('change', () => {
        s[el.dataset.risuText] = el.value; saveSettings(); markDirty();
    }));
    root.addEventListener('dragover', (e) => { e.preventDefault(); root.classList.add('risu-drop'); });
    root.addEventListener('dragleave', () => root.classList.remove('risu-drop'));
    root.addEventListener('drop', async (e) => {
        e.preventDefault();
        root.classList.remove('risu-drop');
        for (const f of e.dataTransfer?.files ?? []) {
            try { await importRisuFile(f); } catch (err) { globalThis.toastr?.error(`${f.name}: ${err.message ?? err}`, 'RisuAI import failed'); }
        }
        renderModuleList();
        renderCharacterPanel();
    });
    renderModuleList();
    renderCharacterPanel();
    renderAuxPanel();
    addImportButton();
    addWandMenu();
}

export function addImportButton() {
    if (document.getElementById('risu_import_button')) return;
    const anchor = document.getElementById('character_import_button');
    if (!anchor) return;
    const btn = document.createElement('div');
    btn.id = 'risu_import_button';
    btn.className = 'menu_button fa-solid fa-r faSmallFontSquareFix';
    btn.title = 'Import RisuAI character / module / preset (keeps scripts, triggers, assets)';
    btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); pickAndImport(); });
    anchor.after(btn);
    const realm = document.createElement('div');
    realm.id = 'risu_realm_button';
    realm.className = 'menu_button fa-solid fa-globe faSmallFontSquareFix';
    realm.title = 'Browse RisuRealm';
    realm.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openRealmBrowser().catch(err => globalThis.toastr?.error(err.message, 'RisuRealm')); });
    btn.after(realm);
}

/** Buttons next to the chat input: RisuAI editor (any character chat) and toggles (when the bot has some). */
export function updateToggleButton() {
    const host = document.getElementById('leftSendForm');
    if (!host) return;
    const make = (id, icon, title, onclick) => {
        let b = document.getElementById(id);
        if (!b) {
            b = document.createElement('div');
            b.id = id;
            b.className = `fa-solid ${icon} interactable`;
            b.title = title;
            b.tabIndex = 0;
            b.addEventListener('click', onclick);
            host.append(b);
        }
        return b;
    };
    const editorBtn = make('risu_editor_button', 'fa-pen-to-square', 'RisuAI editor (assets, scripts, lorebook, card…)', openEditorFromChat);
    const toggleBtn = make('risu_toggles_button', 'fa-sliders', 'RisuAI toggles (language, options…)', openTogglePopup);
    const c = ctx();
    const hasChar = getSettings().enabled && !c.groupId && c.characterId !== undefined && c.characterId !== null && !!c.characters[c.characterId];
    editorBtn.style.display = hasChar && getSettings().showEditorButton ? '' : 'none';
    let has = false;
    try { has = isActive() && parseToggleSyntax(currentToggleTemplate()).some(t => t.key && !['group', 'groupEnd', 'divider', 'caption'].includes(t.type)); } catch { }
    toggleBtn.style.display = has ? '' : 'none';
}

async function openEditorFromChat() {
    if (await openCharacterEditor()) { renderCharacterPanel(); updateToggleButton(); }
}

const err = (title) => (e) => globalThis.toastr?.error(e?.message ?? String(e), title);

/** Every tool of the extension, for the hub and the wand menu. */
export function featureList() {
    return [
        { id: 'toggles', help: 'Switch the bot\'s RisuAI toggles (options the bot offers, like a language or a feature on or off). Only there when the bot has toggles.', bot: true, icon: 'fa-sliders', label: 'Toggles', menu: 'RisuAI Toggles', desc: 'The bot\'s RisuAI toggles', needsBot: true, run: openTogglePopup },
        { id: 'editor', help: 'See and edit everything the bot has: card text, post-history instructions, assets, regex scripts, triggers and Lua, lorebook, background, variables and modules.', bot: true, icon: 'fa-pen-to-square', label: 'Editor', menu: 'RisuAI Editor', desc: 'Assets, scripts, lorebook, card…', run: openEditorFromChat },
        { id: 'modules', help: 'Your RisuAI modules (add-ons shared between bots: lorebooks, scripts, image packs…): switch each one off everywhere, on for all chats or for the open bot, edit, delete or import one.', icon: 'fa-cubes', label: 'Modules', menu: 'RisuAI Modules', desc: 'Turn modules on and off, import, edit', run: openModules },
        { id: 'realm', help: 'Search RisuRealm, the RisuAI bot site, and import bots straight into SillyTavern.', icon: 'fa-globe', label: 'RisuRealm', menu: 'RisuRealm', desc: 'Find and download bots', run: () => openRealmBrowser().catch(err('RisuRealm')) },
        { id: 'import', help: 'Import a RisuAI file from your device: bots (.charx, .png, .jpg, .json), modules (.risum) and presets (.risup).', icon: 'fa-file-import', label: 'Import file', menu: 'RisuAI Import file', desc: '.charx, .png, .risum, .risup…', run: pickAndImport },
        { id: 'portraits', bot: true, help: 'For bots that come with several avatar images: pick which one SillyTavern shows. The original is kept, so you can switch back.', icon: 'fa-images', label: 'Portraits', menu: 'RisuAI Portraits', desc: 'Switch between the bot\'s avatar images', needsBot: true, run: () => import('./portraits.js').then(m => m.openPortraits()) },
        { id: 'variables', bot: true, help: 'The bot\'s variables in this chat (gold, affection, whether a menu is open…) next to their defaults. Change a value, put one back to its default, or reset them all. Handy when a button seems to do nothing.', icon: 'fa-square-root-variable', label: 'Variables', menu: 'RisuAI Variables', desc: 'See and change the bot\'s variables', needsBot: true, run: () => import('./variables.js').then(m => m.openVariables()) },
        { id: 'lore', help: 'Shows which of the bot\'s lorebook entries were put into the last reply\'s prompt, which entries triggered which, and whether they really reached the model.', bot: true, icon: 'fa-book-open', label: 'Lorebook', menu: 'RisuAI Lorebook (last reply)', desc: 'Which lorebook entries the last reply used', needsBot: true, run: () => import('./loreview.js').then(m => m.openLoreReport()) },
        { id: 'translate', help: 'Translates the whole bot (card, lorebook, scripts, Lua text, regex) with your LLM, lets you review it side by side, check and proofread it, then saves it as a new copy. A bot that\'s already in your language (or one you translated) can be proofread instead: the model suggests fixes for typos and grammar, and you save them to the bot itself or as a copy.', bot: true, icon: 'fa-language', label: 'Translate / proofread', menu: 'RisuAI Translate / proofread bot', desc: 'Translate or proofread the whole bot with an LLM', needsBot: true, run: () => import('./translate.js').then(m => m.openTranslator()).catch(err('RisuAI translate')) },
        { id: 'assistant', help: 'A separate chat with an LLM that can read the bot\'s scripts, regex, Lua and lorebook. Ask why something doesn\'t work, or ask it to change something; changes only happen when you press Apply.', bot: true, icon: 'fa-comments', label: 'Bot assistant', menu: 'RisuAI Bot assistant', desc: 'Ask an LLM about the bot, or have it change something', needsBot: true, run: () => import('./assistant.js').then(m => m.openAssistant()).catch(err('Bot assistant')) },
        { id: 'inspect', help: 'Tap any button or element of the bot afterwards to see what it\'s supposed to do and why it doesn\'t work, instead of running it. From there you can run it and watch, or ask the bot assistant.', bot: true, icon: 'fa-crosshairs', label: 'Inspect', menu: 'RisuAI Inspect a button', desc: 'Tap a button of the bot to see why it does or doesn\'t work', needsBot: true, run: () => import('./inspect.js').then(m => m.startInspect()) },
        { id: 'perf', help: 'A report on what makes the current chat slow (page size, the bot\'s CSS, the extension\'s own work), to share when asking for help.', icon: 'fa-gauge-high', label: 'Performance', menu: 'RisuAI Performance', desc: 'What makes this chat slow', run: openPerformanceReport },
        { id: 'cleanup', help: 'Finds asset files and expression images that deleted RisuAI bots left behind and offers to delete them.', icon: 'fa-broom', label: 'Clean up', menu: 'RisuAI Clean up files', desc: 'Delete files that deleted bots left behind', run: () => import('./cleanup.js').then(m => m.runCleanup()).catch(err('RisuAI cleanup')) },
        { id: 'serverlog', help: 'SillyTavern\'s terminal output, right here (handy on a phone): errors from your provider, failed requests and so on, with an "only errors" filter. Needs a small server plugin that comes with this extension (the window explains how to set it up); the failed requests as the browser saw them work without it.', icon: 'fa-terminal', label: 'Server log', menu: 'RisuAI Server log', desc: 'What SillyTavern printed in its terminal', run: () => import('./serverlog.js').then(m => m.openServerLog()) },
        { id: 'settings', help: 'Opens this extension\'s settings in SillyTavern\'s Extensions panel.', icon: 'fa-gear', label: 'Settings', menu: 'RisuAI Settings', desc: 'The extension\'s settings', run: openExtensionSettings },
    ];
}

function menuItem(id, icon, label, run) {
    const item = document.createElement('div');
    item.id = id;
    item.className = 'list-group-item flex-container flexGap5 interactable risu-menu-item';
    item.tabIndex = 0;
    item.innerHTML = `<div class="fa-solid ${icon} extensionsMenuExtensionButton"></div><span>${esc(label)}</span>`;
    item.addEventListener('click', run);
    return item;
}

/** Opens SillyTavern's Extensions panel at this extension's settings. */
export function openExtensionSettings() {
    const block = document.getElementById('risu_compat_settings');
    const drawer = document.getElementById('extensions-settings-button');
    const panel = drawer?.querySelector('.drawer-content');
    if (panel && !panel.classList.contains('openDrawer')) drawer.querySelector('.drawer-toggle, .drawer-icon')?.click();
    const content = block?.querySelector('.inline-drawer-content');
    if (content && getComputedStyle(content).display === 'none') block.querySelector('.inline-drawer-toggle')?.click();
    setTimeout(() => block?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 250);
}

/** The wand menu: one "RisuAI" entry that opens the hub (or every tool, if asked). */
export function addWandMenu() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;
    const list = featureList();
    const build = () => {
        menu.querySelectorAll('.risu-menu-item').forEach(el => el.remove());
        const items = [menuItem('risu_hub_menu', 'fa-r', 'RisuAI tools', () => import('./hub.js').then(m => m.openHub()))];
        if (getSettings().wandMenuAll) for (const f of list) items.push(menuItem(`risu_${f.id}_menu`, f.icon, f.menu, () => f.run()));
        menu.append(...items);
    };
    if (!document.getElementById('risu_hub_menu')) build();
    import('./hub.js').then(m => m.installHub(list, build));
}

/* ------------------------------------------------------------------ */
/* Modules                                                             */
/* ------------------------------------------------------------------ */
export async function enableModuleForCharacter(id, on) {
    const c = ctx();
    const char = getCurrentSTCharacter();
    if (!char) return;
    const rd = { ...(getRisuData(char) ?? { version: 1 }) };
    const set = new Set(rd.modules ?? []);
    on ? set.add(id) : set.delete(id);
    rd.modules = [...set];
    await saveRisuData(rd, c.characterId);
    markDirty();
}

/** Draws the module list in the settings panel and in the Modules window, if open. */
const moduleHosts = () => [document.getElementById('risu_compat_modules'), ...document.querySelectorAll('.risu-module-host')].filter(Boolean);
export function renderModuleList() {
    for (const host of moduleHosts()) renderModulesInto(host);
}

/** The module library in its own window (from the RisuAI hub). */
export async function openModules() {
    const c = ctx();
    const box = document.createElement('div');
    box.className = 'risu-modules-win';
    const char = getCurrentSTCharacter();
    box.innerHTML = `<h3>RisuAI modules</h3>
<small><b>On</b>: untick to switch a module off everywhere. <b>All</b>: active in every chat. <b>This char</b>: active for ${char ? `<b>${esc(char.name)}</b>` : 'the open character (open a chat first)'}.</small>
<div class="flex-container"><div class="menu_button menu_button_icon risu-modules-import"><i class="fa-solid fa-file-import"></i><span>Import a module (.risum…)</span></div></div>
<div class="risu-module-host"></div>`;
    box.querySelector('.risu-modules-import').addEventListener('click', () => pickAndImport());
    renderModulesInto(box.querySelector('.risu-module-host'));
    await c.callGenericPopup(box, c.POPUP_TYPE.TEXT, '', { okButton: 'Close', wide: true, allowVerticalScrolling: true });
}

function renderModulesInto(host) {
    const syncOtherLists = () => { for (const h of moduleHosts()) if (h !== host) renderModulesInto(h); };
    const s = getSettings();
    const char = getCurrentSTCharacter();
    const charMods = new Set(getRisuData(char)?.modules ?? []);
    if (!s.modules.length) { host.innerHTML = '<small>No modules imported yet.</small>'; return; }
    host.innerHTML = s.modules.map(m => `
<div class="risu-module-row${m.off ? ' risu-module-off' : ''}" data-id="${esc(m.id)}">
  <div class="risu-module-name" title="${esc(m.description)}">${esc(m.name)}
    <small>${[m.lorebook?.length && `${m.lorebook.length} lore`, m.regex?.length && `${m.regex.length} regex`, m.trigger?.length && `${m.trigger.length} triggers`, m.assets?.length && `${m.assets.length} assets`].filter(Boolean).join(' · ')}</small></div>
  <label class="checkbox_label" title="Untick to switch this module off everywhere (every bot and chat) without opening a chat"><input type="checkbox" data-act="on" ${m.off ? '' : 'checked'}>On</label>
  <label class="checkbox_label" title="Active in every chat"><input type="checkbox" data-act="global" ${s.enabledModules.includes(m.id) ? 'checked' : ''}>All</label>
  <label class="checkbox_label" title="Active for the current character"><input type="checkbox" data-act="char" ${charMods.has(m.id) ? 'checked' : ''} ${char ? '' : 'disabled'}>This char</label>
  <div class="menu_button fa-solid fa-pen-to-square" data-act="edit" title="Edit module"></div>
  <div class="menu_button fa-solid fa-trash-can" data-act="delete" title="Delete module"></div>
</div>`).join('');
    host.querySelectorAll('.risu-module-row').forEach(row => {
        const id = row.dataset.id;
        row.querySelector('[data-act="on"]').addEventListener('change', (e) => {
            const m = getModuleById(id);
            if (!m) return;
            m.off = !e.target.checked;
            row.classList.toggle('risu-module-off', m.off);
            saveSettings(); markDirty(); refreshAssetCache(); rerenderAllSoon(30, { hard: true }); renderBackground();
            syncOtherLists();
        });
        row.querySelector('[data-act="global"]').addEventListener('change', (e) => {
            const set = new Set(s.enabledModules);
            e.target.checked ? set.add(id) : set.delete(id);
            s.enabledModules = [...set];
            saveSettings(); markDirty(); refreshAssetCache(); rerenderAllSoon(30, { hard: true }); renderBackground();
            syncOtherLists();
        });
        row.querySelector('[data-act="char"]').addEventListener('change', async (e) => {
            await enableModuleForCharacter(id, e.target.checked);
            syncOtherLists();
            refreshAssetCache(); rerenderAllSoon(30, { hard: true }); renderBackground();
        });
        row.querySelector('[data-act="edit"]').addEventListener('click', async () => { if (await openModuleEditor(id)) renderModuleList(); });
        row.querySelector('[data-act="delete"]').addEventListener('click', async () => {
            const c = ctx();
            const ok = await c.callGenericPopup(`Delete module “${esc(getModuleById(id)?.name)}”?`, c.POPUP_TYPE.CONFIRM);
            if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
            s.modules = s.modules.filter(m => m.id !== id);
            s.enabledModules = s.enabledModules.filter(x => x !== id);
            saveSettings(); markDirty(); renderModuleList();
        });
    });
}

/* ------------------------------------------------------------------ */
/* Current character panel                                             */
/* ------------------------------------------------------------------ */
export function renderCharacterPanel() {
    const host = document.getElementById('risu_compat_char');
    if (!host) return;
    const char = getCurrentSTCharacter();
    const rd = getRisuData(char);
    if (!char) { host.innerHTML = '<small>Open a character chat to see its RisuAI data.</small>'; return; }
    if (isPaused(char.avatar)) {
        host.innerHTML = `<b>${esc(char.name)}</b><div class="risu-hub-paused"><i class="fa-solid fa-circle-pause"></i><span>RisuAI is paused for this bot because the page stopped responding last time.</span><div class="menu_button" id="risu_resume_bot">Turn back on</div></div>`;
        host.querySelector('#risu_resume_bot').addEventListener('click', async () => { await resumeBot(char.avatar); renderCharacterPanel(); });
        return;
    }
    if (!rd || !rd.importedFrom) {
        host.innerHTML = `<b>${esc(char.name)}</b><br><small>Not imported from RisuAI. ${isActive() ? 'Global modules are active.' : ''}</small>
<div class="flex-container"><div class="menu_button menu_button_icon" id="risu_open_editor"><i class="fa-solid fa-pen-to-square"></i><span>Add RisuAI scripts / assets</span></div></div>`;
        host.querySelector('#risu_open_editor').addEventListener('click', async () => { if (await openCharacterEditor()) renderCharacterPanel(); });
        return;
    }
    const stats = [
        [rd.assets?.length, 'assets'], [rd.emotions?.length, 'emotions'], [rd.lorebook?.length, 'lorebook entries'],
        [rd.regex?.length, 'regex scripts'], [rd.triggers?.length, 'triggers'],
    ].filter(x => x[0]).map(x => `${x[0]} ${x[1]}`).join(' · ');
    const lua = (rd.triggers ?? []).some(t => t?.effect?.[0]?.type === 'triggerlua');
    host.innerHTML = `
<b>${esc(char.name)}</b> <small>(RisuAI ${esc(rd.importedFrom)})</small><br>
<small>${stats || 'No scripts or assets'}${lua ? ' · uses Lua' : ''}${rd.lowLevelAccess ? ` · low-level access ${rd.lowLevelAccessApproved ? 'allowed' : 'denied'}` : ''}</small>
<div class="flex-container">
  <div class="menu_button menu_button_icon" id="risu_open_editor"><i class="fa-solid fa-pen-to-square"></i><span>Open RisuAI editor</span></div>
  <div class="menu_button menu_button_icon" id="risu_open_toggles"><i class="fa-solid fa-sliders"></i><span>Toggles</span></div>
  <div class="menu_button menu_button_icon" id="risu_show_vars"><i class="fa-solid fa-table-list"></i><span>Variables</span></div>
  <div class="menu_button menu_button_icon" id="risu_diag"><i class="fa-solid fa-stethoscope"></i><span>Diagnostics</span></div>
  <div class="menu_button menu_button_icon" id="risu_lore_to_wi"><i class="fa-solid fa-book-atlas"></i><span>Lorebook → World Info</span></div>
  <div class="menu_button menu_button_icon" id="risu_translate" title="Translate the whole bot with an LLM into a new character"><i class="fa-solid fa-language"></i><span>Translate…</span></div>
  ${rd.lowLevelAccess ? `<div class="menu_button menu_button_icon" id="risu_toggle_lla"><i class="fa-solid fa-shield-halved"></i><span>${rd.lowLevelAccessApproved ? 'Revoke' : 'Allow'} low-level access</span></div>` : ''}
</div>`;
    host.querySelector('#risu_open_editor').addEventListener('click', async () => { if (await openCharacterEditor()) { renderCharacterPanel(); updateToggleButton(); } });
    host.querySelector('#risu_open_toggles').addEventListener('click', openTogglePopup);
    host.querySelector('#risu_show_vars').addEventListener('click', openVariablesPopup);
    host.querySelector('#risu_lore_to_wi').addEventListener('click', exportLoreToWorldInfo);
    host.querySelector('#risu_translate').addEventListener('click', () => import('./translate.js').then(m => m.openTranslator()).catch(e => globalThis.toastr?.error(e.message, 'RisuAI translate')));
    host.querySelector('#risu_diag').addEventListener('click', openDiagnostics);
    host.querySelector('#risu_toggle_lla')?.addEventListener('click', async () => {
        const next = { ...rd, lowLevelAccessApproved: !rd.lowLevelAccessApproved };
        await saveRisuData(next);
        markDirty();
        renderCharacterPanel();
    });
}

/* ------------------------------------------------------------------ */
/* Toggles (Risu "customModuleToggle" syntax)                           */
/* ------------------------------------------------------------------ */
export function parseToggleSyntax(template) {
    const out = [];
    if (!template) return out;
    for (const line of template.split('\n')) {
        const [key, value, type, option] = line.split('=');
        if (type === 'group' || type === 'groupEnd' || type === 'divider') out.push({ key, value, type });
        else if (type === 'caption' && value) out.push({ key, value, type });
        else if (key && value) out.push({ key, value, type: ['select', 'text', 'textarea'].includes(type) ? type : undefined, options: option?.split(',') ?? [] });
    }
    return out;
}

function currentToggleTemplate() {
    const db = sync();
    const char = db.characters[0];
    const mods = (db.__activeModules ?? []).map(m => m.customModuleToggle ?? '');
    return [char.customModuleToggle ?? '', ...mods].filter(Boolean).join('\n');
}

export async function openTogglePopup() {
    const c = ctx();
    const toggles = parseToggleSyntax(currentToggleTemplate());
    const globals = c.extensionSettings.variables?.global ?? {};
    const wrap = document.createElement('div');
    wrap.className = 'risu-toggle-popup';
    if (!toggles.length) {
        wrap.innerHTML = '<p>This character and its active modules have no toggles.</p>';
    }
    let group = wrap;
    for (const t of toggles) {
        if (t.type === 'group') {
            const d = document.createElement('details'); d.open = true;
            d.innerHTML = `<summary>${esc(t.value)}</summary>`;
            wrap.append(d); group = d; continue;
        }
        if (t.type === 'groupEnd') { group = wrap; continue; }
        if (t.type === 'divider') { group.append(document.createElement('hr')); continue; }
        if (t.type === 'caption') { const p = document.createElement('small'); p.textContent = t.value; group.append(p); continue; }
        const key = 'toggle_' + t.key;
        const val = globals[key];
        const row = document.createElement('label');
        row.className = 'risu-toggle-row';
        if (t.type === 'select') {
            row.innerHTML = `<span>${esc(t.value)}</span><select class="text_pole">${t.options.map((o, i) => `<option value="${i}" ${String(val ?? '0') === String(i) ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
            row.querySelector('select').addEventListener('change', (e) => setToggle(key, e.target.value));
        } else if (t.type === 'text' || t.type === 'textarea') {
            row.innerHTML = `<span>${esc(t.value)}</span>${t.type === 'text' ? '<input class="text_pole" type="text">' : '<textarea class="text_pole" rows="3"></textarea>'}`;
            const inp = row.querySelector('input, textarea');
            inp.value = val ?? '';
            inp.addEventListener('change', (e) => setToggle(key, e.target.value));
        } else {
            row.classList.add('checkbox_label');
            row.innerHTML = `<input type="checkbox" ${val === '1' || val === 'true' ? 'checked' : ''}><span>${esc(t.value)}</span>`;
            row.querySelector('input').addEventListener('change', (e) => setToggle(key, e.target.checked ? '1' : '0'));
        }
        group.append(row);
    }
    // many toggles: a search box, and the list scrolls inside the popup
    const rows = wrap.querySelectorAll('.risu-toggle-row');
    if (rows.length > 10) {
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'text_pole risu-toggle-search';
        search.placeholder = `Search ${rows.length} toggles…`;
        search.addEventListener('input', () => {
            const q = search.value.trim().toLowerCase();
            rows.forEach(r => { r.style.display = !q || r.textContent.toLowerCase().includes(q) ? '' : 'none'; });
            wrap.querySelectorAll('details').forEach(d => {
                const any = [...d.querySelectorAll('.risu-toggle-row')].some(r => r.style.display !== 'none');
                d.style.display = any ? '' : 'none';
                if (q && any) d.open = true;
            });
        });
        wrap.prepend(search);
    }
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: false, okButton: 'Close', allowVerticalScrolling: true });
}

function setToggle(key, value) {
    const c = ctx();
    c.extensionSettings.variables ??= {};
    c.extensionSettings.variables.global ??= {};
    c.extensionSettings.variables.global[key] = value;
    c.saveSettingsDebounced();
    markDirty();
    rerenderAllSoon();
    renderBackground();
}

async function openVariablesPopup() {
    const c = ctx();
    const state = c.chatMetadata?.risu_scriptstate ?? {};
    const rows = Object.entries(state).filter(([k]) => k.startsWith('$')).sort(([a], [b]) => a.localeCompare(b));
    const html = rows.length
        ? `<table class="risu-var-table"><tr><th>Variable</th><th>Value</th></tr>${rows.map(([k, v]) => `<tr><td>${esc(k.slice(1))}</td><td><code>${esc(String(v).slice(0, 500))}</code></td></tr>`).join('')}</table>`
        : '<p>No chat variables set yet.</p>';
    await c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', { wide: true, allowVerticalScrolling: true });
}

/* Copies the Risu lorebook into a SillyTavern World Info book. */
async function exportLoreToWorldInfo() {
    const c = ctx();
    const char = getCurrentSTCharacter();
    const rd = getRisuData(char);
    if (!rd?.lorebook?.length) { globalThis.toastr?.info('This character has no lorebook entries.'); return; }
    const name = `${char.name} (RisuAI)`;
    const entries = {};
    rd.lorebook.filter(l => l.mode !== 'folder').forEach((l, i) => {
        const decorators = {};
        const content = String(l.content ?? '').split('\n').filter(line => {
            const m = line.match(/^@@(\w+)\s*(.*)$/);
            if (m) { decorators[m[1]] = m[2]; return false; }
            return true;
        }).join('\n');
        const depth = decorators.depth !== undefined ? Number(decorators.depth) : null;
        entries[i] = {
            uid: i,
            key: String(l.key ?? '').split(',').map(x => x.trim()).filter(Boolean),
            keysecondary: String(l.secondkey ?? '').split(',').map(x => x.trim()).filter(Boolean),
            comment: l.comment ?? '',
            content,
            constant: !!l.alwaysActive,
            selective: !!l.selective,
            order: l.insertorder ?? 100,
            position: depth !== null ? 4 : 0,
            depth: depth ?? 4,
            role: { system: 0, user: 1, assistant: 2 }[decorators.role] ?? 0,
            probability: decorators.probability ? Number(decorators.probability) : 100,
            useProbability: !!decorators.probability,
            disable: false,
            excludeRecursion: false,
            addMemo: true,
            displayIndex: i,
        };
    });
    await c.saveWorldInfo(name, { entries }, true);
    await c.updateWorldInfoList?.();
    globalThis.toastr?.success(`Saved World Info “${name}”. Note: RisuAI-only decorators were dropped; turn off the RisuAI lorebook engine to avoid duplicates.`, 'RisuAI');
}

/* ------------------------------------------------------------------ */
/* Diagnostics                                                         */
/* ------------------------------------------------------------------ */
const recentErrors = [];
const origError = console.error.bind(console);
console.error = (...args) => {
    try {
        if (typeof args[0] === 'string' && args[0].includes('[RisuCompat]')) {
            recentErrors.push(args.map(a => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : JSON.stringify(a)?.slice(0, 300))).join(' '));
            if (recentErrors.length > 15) recentErrors.shift();
        }
    } catch { }
    origError(...args);
};

/** Recent extension errors and warnings (for the inspector and the bot assistant). */
export function getRecentLog() {
    return {
        errors: [...recentErrors],
        warnings: (typeof recentWarnings !== 'undefined' ? recentWarnings : []).map(w => `[${w.at}] ${w.kind}${w.count > 1 ? ` ×${w.count}` : ''}: ${w.text}`),
    };
}

/** Size of the current bot, for the performance report. */
function botStats() {
    const c = ctx();
    const rd = getRisuData(getCurrentSTCharacter());
    const kb = (x) => Math.round((x ?? '').length / 1024) + ' KB';
    const lua = (rd?.triggers ?? []).filter(t => t?.effect?.[0]?.type === 'triggerlua');
    const mods = sync().__activeModules ?? [];
    return [
        `Chat: ${c.chat?.length ?? 0} messages, ${document.querySelectorAll('#chat .mes').length} shown, ${document.querySelectorAll('#chat .mes_text.risu-rendered').length} rendered by RisuCompat`,
        `Bot: background ${kb(rd?.backgroundHTML)}, ${rd?.regex?.length ?? 0} regex, ${rd?.triggers?.length ?? 0} triggers (${lua.length} Lua, ${kb(lua.map(t => t.effect[0].code).join(''))}), ${rd?.lorebook?.length ?? 0} lorebook entries`,
        `Modules: ${mods.length ? mods.map(m => `${m.name} (${m.regex?.length ?? 0} regex, ${m.trigger?.length ?? 0} triggers, ${m.lorebook?.length ?? 0} lorebook entries${m.backgroundEmbedding ? `, background ${Math.round(m.backgroundEmbedding.length / 1024)} KB` : ''}${m.assets?.length ? `, ${m.assets.length} assets` : ''}${m.customModuleToggle ? ', toggles' : ''}, ${Math.round(JSON.stringify(m).length / 1024)} KB in all)`).join(', ') : 'none'}`,
        `Page: ${document.getElementsByTagName('*').length} elements, ${document.querySelectorAll('#chat style, #risu-compat-bg style').length} style blocks in chat/background`,
    ];
}

export async function openPerformanceReport() {
    const c = ctx();
    const wrap = document.createElement('div');
    wrap.innerHTML = '<p>Where the time went since this chat was opened. Copy it when reporting a slow bot.</p>';
    const ta = document.createElement('textarea');
    ta.className = 'text_pole'; ta.rows = 20; ta.style.width = '100%'; ta.readOnly = true;
    ta.value = await busy('Measuring the page…', async () => { await paintFrame(); return perfReport([...botStats(), ...pageWeightLines()]); });
    wrap.append(ta);
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close' });
}

/*
 * Captures warning toasts and console warnings with where they came from, so
 * a stray warning (e.g. from a slash command another script runs) can be
 * traced to its source from Diagnostics.
 */
const recentWarnings = [];
function callerFrames() {
    const stack = String(new Error().stack ?? '').split('\n').slice(2);
    const files = [];
    for (const line of stack) {
        const m = line.match(/(https?:\/\/[^\s)]+?):\d+:\d+/);
        if (!m) continue;
        let p = m[1];
        try { p = decodeURIComponent(new URL(p).pathname); } catch { }
        if (p.includes('/st/ui.js') || p.includes('toastr')) continue;
        if (!files.includes(p)) files.push(p);
        if (files.length >= 6) break;
    }
    return files;
}
function noteWarning(kind, args) {
    try {
        const text = args.map(a => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ').slice(0, 400);
        const same = recentWarnings.find(w => w.kind === kind && w.text === text);
        if (same) { same.count++; same.at = new Date().toLocaleTimeString(); return; }
        recentWarnings.push({ kind, text, count: 1, from: callerFrames(), at: new Date().toLocaleTimeString() });
        if (recentWarnings.length > 12) recentWarnings.shift();
    } catch { }
}
const origWarn = console.warn.bind(console);
console.warn = (...args) => { noteWarning('console', args); origWarn(...args); };
function hookToastr() {
    const t = globalThis.toastr;
    if (!t?.warning || t.warning.__risuHooked) return;
    const orig = t.warning.bind(t);
    t.warning = (...args) => { noteWarning('toast', args); return orig(...args); };
    t.warning.__risuHooked = true;
}
hookToastr();
setTimeout(hookToastr, 3000);

async function openDiagnostics() {
    const c = ctx();
    const char = getCurrentSTCharacter();
    const rd = getRisuData(char);
    const { isMacroEngineExperimental } = await import('./shield.js');
    const lines = [];
    const add = (k, v) => lines.push(`${k}: ${v}`);
    add('RisuCompat version running', CODE_VERSION + (extVersion !== CODE_VERSION && extVersion !== '?' ? ` — installed files are ${extVersion}, reload the page` : ''));
    add('Extension active for this chat', isActive());
    add('SillyTavern macro engine', isMacroEngineExperimental() ? 'new (shielded)' : 'legacy');
    add('Character', `${char?.name} (${char?.avatar})${char?.shallow ? ' [shallow]' : ''}`);
    add('RisuAI data', rd ? `assets ${rd.assets?.length ?? 0}, emotions ${rd.emotions?.length ?? 0}, regex ${rd.regex?.length ?? 0}, triggers ${rd.triggers?.length ?? 0}, lore ${rd.lorebook?.length ?? 0}` : 'none');
    const db = sync(true);
    const tg = parseToggleSyntax(currentToggleTemplate()).filter(t => t.key && !['group', 'groupEnd', 'divider', 'caption'].includes(t.type));
    add('Toggles', tg.length ? tg.map(t => `${t.key}=${c.extensionSettings.variables?.global?.['toggle_' + t.key] ?? '(unset)'}`).join(', ') : 'none');
    add('Active modules', (db.__activeModules ?? []).map(m => m.name).join(', ') || 'none');
    const sample = [...(rd?.assets ?? []).slice(0, 3), ...(rd?.emotions ?? []).slice(0, 1)];
    for (const a of sample) {
        let status = '?';
        try { status = (await fetch(a[1], { method: 'HEAD' })).status; } catch (e) { status = 'error ' + e.message; }
        add(`Asset "${a[0]}"`, `${a[1]} → HTTP ${status}`);
    }
    const lua = (rd?.triggers ?? []).some(t => t?.effect?.[0]?.type === 'triggerlua');
    if (lua) {
        try {
            const { LuaFactory } = await import('../risu/shim.js');
            const f = new LuaFactory();
            await f.createEngine({});
            add('Lua engine', 'loaded OK');
        } catch (e) { add('Lua engine', 'FAILED: ' + e.message); }
    }
    try { const { lastPhi } = await import('./runtime.js'); add('Post-history instructions (last prompt)', lastPhi.status + (lastPhi.sent ? ` — found in prompt message ${lastPhi.sent.at} of ${lastPhi.sent.of} (${lastPhi.sent.role})` : lastPhi.sent === false ? ' — NOT found in the prompt that was sent' : '')); } catch { }
    const first = c.chat?.[0];
    if (first && !first.is_user) add('Greeting has RisuAI syntax', /\{\{[#/:]/.test(first.mes ?? '') ? 'yes' : 'no');
    const rendered = document.querySelectorAll('#chat .mes_text.risu-rendered').length;
    add('Messages rendered by RisuAI pipeline', `${rendered} / ${document.querySelectorAll('#chat .mes').length}`);
    add('Recent errors', recentErrors.length ? '\n  ' + recentErrors.join('\n  ') : 'none');
    add('Recent warnings', recentWarnings.length ? '\n  ' + recentWarnings.map(w => `[${w.at}] ${w.kind}${w.count > 1 ? ` ×${w.count}` : ''}: ${w.text}${w.from.length ? `\n      from: ${w.from.join(' ← ')}` : ''}`).join('\n  ') : 'none');
    lines.push('', '--- Performance ---', perfReport([...botStats(), ...pageWeightLines()]));
    const text = lines.join('\n');
    const wrap = document.createElement('div');
    wrap.innerHTML = '<p>Copy this when reporting a problem:</p>';
    const ta = document.createElement('textarea');
    ta.className = 'text_pole'; ta.rows = 16; ta.style.width = '100%'; ta.readOnly = true; ta.value = text;
    wrap.append(ta);
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close' });
}

/* ------------------------------------------------------------------ */
/* Auxiliary models                                                    */
/* ------------------------------------------------------------------ */
export function renderAuxPanel() {
    const host = document.getElementById('risu_compat_aux');
    if (!host) return;
    const s = getSettings();
    s.auxModels ??= { default: '' };
    if (!connectionManagerAvailable()) {
        host.innerHTML = '<small>Enable SillyTavern\'s <b>Connection Manager</b> extension and save a connection profile to route RisuAI\'s auxiliary jobs to a different model. Until then, every script request uses your current connection.</small>';
        return;
    }
    const profiles = listProfiles();
    const opts = (sel, first) => `<option value="">${esc(first)}</option>` + profiles.map(p => `<option value="${esc(p.id)}" ${sel === p.id ? 'selected' : ''}>${esc(p.name)}${p.model ? ' (' + esc(p.model) + ')' : ''}</option>`).join('');
    const missing = (id) => id && !profiles.some(p => p.id === id) ? ' <small class="risu-ed-error">profile missing; using fallback</small>' : '';
    host.innerHTML = `
<small>Chat and Lua <code>LLM()</code> calls use your current connection. Background jobs from bot scripts can use another connection profile, like RisuAI's auxiliary model.${profiles.length ? '' : ' <b>No connection profiles saved yet.</b>'}</small>
<label class="risu-ed-field"><span>Default auxiliary model</span><select class="text_pole" data-aux="default">${opts(s.auxModels.default, 'Current connection')}</select>${missing(s.auxModels.default)}</label>
<details><summary>Per job</summary>
${AUX_JOBS.map(([k, label, hint]) => `<label class="risu-ed-field" title="${esc(hint)}"><span>${esc(label)}</span><select class="text_pole" data-aux="${k}">${opts(s.auxModels[k], 'Use default auxiliary model')}</select>${missing(s.auxModels[k])}</label>`).join('')}
</details>
<div class="flex-container">
  <label class="flex1">Max tokens for aux requests <input type="number" class="text_pole" data-aux-num value="${Number(s.auxMaxTokens) || 1024}" min="16" max="65536"></label>
</div>
<div class="flex-container">
  <label class="flex1" title="How many more times a failed (or empty) aux request is tried on the aux model, a little later each time, before falling back to the current connection or giving up. 0 = no retries.">Retries on the aux model before falling back <input type="number" class="text_pole" data-aux-retries value="${Math.max(0, Number(s.auxRetries) || 0)}" min="0" max="10"></label>
</div>
<label class="checkbox_label"><input type="checkbox" data-aux-fallback ${s.auxFallbackToMain ? 'checked' : ''}><span>If the aux model still fails, use the current connection instead</span></label>`;
    host.querySelectorAll('[data-aux]').forEach(el => el.addEventListener('change', () => { s.auxModels[el.dataset.aux] = el.value; saveSettings(); renderAuxPanel(); }));
    host.querySelector('[data-aux-num]').addEventListener('change', (e) => { s.auxMaxTokens = Number(e.target.value) || 1024; saveSettings(); });
    host.querySelector('[data-aux-fallback]').addEventListener('change', (e) => { s.auxFallbackToMain = e.target.checked; saveSettings(); });
    host.querySelector('[data-aux-retries]').addEventListener('change', (e) => { const n = Math.max(0, Math.min(10, Math.round(Number(e.target.value) || 0))); e.target.value = n; s.auxRetries = n; saveSettings(); });
}
