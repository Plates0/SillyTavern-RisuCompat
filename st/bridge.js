// Bridge between SillyTavern's live state and the virtual RisuAI database the
// ported Risu code operates on. `sync()` builds Risu objects from ST, and
// `commit()` writes any changes Risu code made back into SillyTavern.

import { DBState, selectedCharID, selIdState, bridgeHooks, safeStructuredClone, v4 } from '../risu/shim.js';
import { getSettings, getModuleById } from './settings.js';
import { isPaused } from './freeze.js';

const ctx = () => SillyTavern.getContext();
export const EXT_KEY = 'risu_st';

/** Set on a card whose RisuAI side was turned off by the user (keeps the RisuAI data to turn it back on). */
export const OFF_KEY = 'risu_off';
export const isRisuOff = (char) => !!char?.data?.extensions?.[OFF_KEY];

/** Risu data stored on the ST character card (data.extensions.risu_st). */
export function getRisuData(char) {
    if (isRisuOff(char)) return null;
    return char?.data?.extensions?.[EXT_KEY] ?? null;
}

// bookkeeping the extension may keep on any bot; on its own it doesn't make a RisuAI bot
const META_KEYS = new Set(['version', 'modules', 'lowLevelAccessApproved', 'currentPortrait']);
const filled = (v) => v != null && v !== '' && v !== false && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
/**
 * A real RisuAI bot: RisuAI data beyond module choices and bookkeeping.
 * (A SillyTavern bot with a module switched on "for this bot" stays a
 * SillyTavern bot.)
 */
export function isRisuBot(char) {
    const rd = getRisuData(char);
    if (!rd) return false;
    return Object.entries(rd).some(([k, v]) => !META_KEYS.has(k) && filled(v));
}

/** What RisuAI data a card carries, in words (for the RisuAI on/off window). */
export function risuDataSummary(rd) {
    if (!rd) return [];
    const n = (v) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : v ? 1 : 0);
    const out = [];
    if (rd.importedFrom) out.push(`imported from RisuAI (${rd.importedFrom})`);
    const scripts = n(rd.regex) + n(rd.customscript);
    if (scripts) out.push(`${scripts} regex script${scripts === 1 ? '' : 's'}`);
    const trig = n(rd.triggers) + n(rd.triggerscript);
    if (trig) out.push(`${trig} trigger${trig === 1 ? '' : 's'}`);
    if (n(rd.lorebook)) out.push(`${n(rd.lorebook)} RisuAI lorebook entr${n(rd.lorebook) === 1 ? 'y' : 'ies'}`);
    const assets = n(rd.assets) + n(rd.emotions) + n(rd.ccAssets) + n(rd.additionalAssets) + n(rd.emotionImages);
    if (assets) out.push(`${assets} asset${assets === 1 ? '' : 's'}`);
    if (rd.backgroundHTML) out.push('a background');
    if (rd.toggles) out.push('toggles');
    if (rd.defaultVariables) out.push('variables');
    if (n(rd.modules)) out.push(`${n(rd.modules)} module${n(rd.modules) === 1 ? '' : 's'} switched on for it`);
    return out;
}

export function getCurrentSTCharacter() {
    const c = ctx();
    if (c.groupId) return null;
    if (c.characterId === undefined || c.characterId === null) return null;
    return c.characters[c.characterId] ?? null;
}

/** Whether Risu processing applies to the current chat. */
export function isActive() {
    const s = getSettings();
    if (!s.enabled) return false;
    const c = ctx();
    if (c.groupId) return false;
    const char = getCurrentSTCharacter();
    if (!char) return false;
    if (isPaused(char.avatar)) return false;
    if (isRisuOff(char)) return false; // the user turned RisuAI off for this bot
    if (isRisuBot(char)) return true;
    if (activeModuleList(char).length) return true;
    return !!s.applyToAll;
}

export function activeModuleList(char) {
    const s = getSettings();
    const ids = new Set(s.enabledModules ?? []);
    for (const id of getRisuData(char)?.modules ?? []) ids.add(id);
    for (const id of ctx().chatMetadata?.risu_modules ?? []) ids.add(id);
    const out = [];
    for (const id of ids) {
        const m = getModuleById(id);
        if (m && !m.off) out.push(m);
    }
    return out;
}

/** Who a freeze note is about: the bot and the modules it runs with. */
export function stageWho() {
    const char = getCurrentSTCharacter();
    if (!char) return {};
    return { avatar: char.avatar, bot: char.name, modules: activeModuleList(char).map(m => m.name) };
}

/** Index of the first ST message that maps to Risu's message[0]. */
export function greetingOffset(chat = ctx().chat) {
    const first = chat?.[0];
    if (!first) return 0;
    return (!first.is_user && !first.extra?.risu_not_greeting) ? 1 : 0;
}

let snapshot = null;
let dirty = true;
let opDepth = 0;

export function markDirty() { dirty = true; }
export function inOperation() { return opDepth > 0; }

let personasModule = null;
import('/scripts/personas.js').then(m => { personasModule = m; }).catch(() => { });

function personaInfo() {
    const c = ctx();
    const pu = c.powerUserSettings ?? {};
    let avatar = '';
    try { avatar = personasModule?.user_avatar ?? ''; } catch { }
    return {
        name: c.name1 ?? 'User',
        desc: pu.persona_description ?? '',
        icon: avatar ? `/User Avatars/${avatar}` : '',
    };
}

function toRisuMessage(m, i) {
    m.extra ??= {};
    if (!m.extra.risu_id) m.extra.risu_id = v4();
    let time = 0;
    try { time = m.send_date ? Date.parse(m.send_date) || 0 : 0; } catch { }
    return {
        role: m.is_user ? 'user' : 'char',
        data: m.mes ?? '',
        chatId: m.extra.risu_id,
        time,
        name: m.is_user ? undefined : m.name,
    };
}

function buildCharacter(stChar, rd) {
    const d = stChar?.data ?? {};
    return {
        type: 'character',
        chaId: stChar?.avatar ?? 'none',
        name: stChar?.name ?? '',
        nickname: d.nickname ?? '',
        desc: stChar?.description ?? d.description ?? '',
        personality: stChar?.personality ?? d.personality ?? '',
        scenario: stChar?.scenario ?? d.scenario ?? '',
        exampleMessage: stChar?.mes_example ?? d.mes_example ?? '',
        firstMessage: stChar?.first_mes ?? d.first_mes ?? '',
        alternateGreetings: d.alternate_greetings ?? [],
        systemPrompt: d.system_prompt ?? '',
        replaceGlobalNote: d.post_history_instructions ?? '',
        creatorNotes: d.creator_notes ?? stChar?.creatorcomment ?? '',
        image: stChar?.avatar && stChar.avatar !== 'none' ? `/characters/${encodeURIComponent(stChar.avatar)}` : '',
        tags: d.tags ?? [],
        creator: d.creator ?? '',
        characterVersion: d.character_version ?? '',
        emotionImages: rd?.emotions ?? [],
        additionalAssets: rd?.assets ?? [],
        ccAssets: rd?.ccAssets ?? [],
        customscript: rd?.regex ?? [],
        triggerscript: rd?.triggers ?? [],
        globalLore: rd?.lorebook ?? [],
        loreSettings: rd?.loreSettings,
        loreExt: rd?.loreExt,
        lorePlus: rd?.lorePlus ?? false,
        lowLevelAccess: !!(rd?.lowLevelAccess && rd?.lowLevelAccessApproved),
        defaultVariables: rd?.defaultVariables ?? '',
        backgroundHTML: rd?.backgroundHTML ?? '',
        customModuleToggle: rd?.toggles ?? '',
        modules: rd?.modules ?? [],
        viewScreen: rd?.viewScreen ?? 'none',
        utilityBot: rd?.utilityBot ?? false,
        additionalText: rd?.additionalText ?? '',
        prebuiltAssetCommand: rd?.prebuiltAssetCommand ?? '',
        prebuiltAssetExclude: rd?.prebuiltAssetExclude ?? [],
        prebuiltAssetStyle: rd?.prebuiltAssetStyle ?? '',
        hideChatIcon: rd?.hideChatIcon ?? false,
        extentions: {},
        bias: [],
        chats: [],
        chatPage: 0,
    };
}

function buildChat(stChat, meta) {
    const off = greetingOffset(stChat);
    const greet = off ? stChat[0] : null;
    meta.risu_scriptstate ??= {};
    const state = meta.risu_scriptstate;
    // Pull in variables changed through SillyTavern (/setvar, {{setvar}}).
    const stVars = meta.variables ?? {};
    const mirror = meta.risu_var_mirror ?? {};
    for (const [k, v] of Object.entries(stVars)) {
        const sv = typeof v === 'string' ? v : JSON.stringify(v);
        if (mirror[k] !== sv) state['$' + k] = sv;
    }
    return {
        message: stChat.slice(off).map(toRisuMessage),
        note: meta.note_prompt ?? '',
        name: 'Chat',
        localLore: meta.risu_localLore ?? [],
        scriptstate: state,
        fmIndex: greet ? ((greet.swipe_id ?? 0) - 1) : -1,
        modules: meta.risu_modules ?? [],
        bindedPersona: '',
    };
}

/** Builds/refreshes the virtual Risu database from SillyTavern. */
export function sync(force = false) {
    // Never swap the database out from under a running Risu operation.
    if (opDepth > 0 && DBState.db && !force) return DBState.db;
    if (!dirty && !force && DBState.db) return DBState.db;
    const c = ctx();
    const stChar = getCurrentSTCharacter();
    const rd = getRisuData(stChar);
    const s = getSettings();
    const meta = c.chatMetadata ?? {};
    const riChar = buildCharacter(stChar, rd);
    riChar.triggerscript = filterTriggers(riChar.triggerscript, s);
    riChar.chats = [buildChat(c.chat ?? [], meta)];
    const persona = personaInfo();
    c.extensionSettings.variables ??= {};
    c.extensionSettings.variables.global ??= {};

    const db = {
        characters: [riChar],
        username: persona.name,
        personaPrompt: persona.desc,
        userIcon: persona.icon,
        personas: [{ name: persona.name, personaPrompt: persona.desc, icon: persona.icon }],
        selectedPersona: 0,
        aiModel: (() => { try { return c.getChatCompletionModel?.() || c.mainApi; } catch { return c.mainApi; } })() ?? '',
        subModel: '',
        maxContext: c.maxContext ?? 8192,
        maxResponse: Number(c.chatCompletionSettings?.openai_max_tokens ?? 300),
        templateDefaultVariables: s.templateDefaultVariables ?? '',
        globalChatVariables: c.extensionSettings.variables.global,
        assetWidth: s.assetWidth ?? -1,
        assetMaxDifference: s.assetMaxDifference ?? 4,
        hideAllImages: false,
        presetRegex: [],
        globalscript: [],
        mainPrompt: '',
        jailbreak: '',
        jailbreakToggle: false,
        globalNote: '',
        loreBookDepth: s.loreBookDepth ?? 5,
        // 0 in the extension setting means "no limit" (RisuAI itself has no such option).
        loreBookToken: s.loreBookToken === 0 ? Number.MAX_SAFE_INTEGER : (s.loreBookToken ?? 800),
        dynamicAssets: false,
        dynamicAssetsEditDisplay: false,
        legacyMediaFindings: false,
        returnCSSError: false,
        language: 'en',
        customQuotes: false,
        unformatQuotes: !!s.unformatQuotes,
        blockquoteStyling: false,
        modules: s.modules ?? [],
        enabledModules: s.enabledModules ?? [],
        statics: { messages: 0, imports: 0 },
        __activeModules: (stChar ? activeModuleList(stChar) : []).map(m => (m.trigger?.length ? { ...m, trigger: filterTriggers(m.trigger, s) } : m)),
    };
    DBState.db = db;
    selectedCharID.set(0);
    selIdState.selId = 0;
    snapshot = takeSnapshot(db);
    dirty = false;
    return db;
}

/** Applies the "run triggers" / "run Lua" switches. */
function filterTriggers(list, s) {
    if (!Array.isArray(list)) return [];
    if (!s.runTriggers) return [];
    if (!s.runLua) return list.filter(t => t?.effect?.[0]?.type !== 'triggerlua' && t?.effect?.[0]?.type !== 'triggercode');
    return list;
}

/**
 * Records what the database looked like, so commit() can tell what changed.
 * The card-level fields (lorebook can be megabytes) are only recorded for real
 * operations (runOp): display renders never change them.
 */
function takeSnapshot(db, full = opDepth > 0) {
    const ch = db.characters[0];
    const chat = ch.chats[ch.chatPage];
    let chatId = null;
    try { chatId = ctx().getCurrentChatId?.() ?? null; } catch { }
    return {
        chatId,
        avatar: ch.chaId,
        messages: chat.message.map(m => [m.chatId, m.role, m.data]),
        state: JSON.stringify(chat.scriptstate ?? {}),
        localLore: JSON.stringify(chat.localLore ?? []),
        note: chat.note,
        desc: ch.desc,
        firstMessage: ch.firstMessage,
        name: ch.name,
        persistent: full ? JSON.stringify(persistentRisuFields(ch)) : null,
        globals: JSON.stringify(db.globalChatVariables ?? {}),
    };
}

function persistentRisuFields(ch) {
    return {
        // Triggers/regex are never edited at runtime (and are filtered by the
        // settings), so they are deliberately not written back.
        lorebook: ch.globalLore, backgroundHTML: ch.backgroundHTML, replaceGlobalNote: ch.replaceGlobalNote,
    };
}

bridgeHooks.onCharacterReplaced = () => { /* commit() picks it up via the snapshot diff */ };

/**
 * Writes Risu-side changes back to SillyTavern.
 * @returns {Promise<{chatChanged:boolean, changedIndexes:number[]}>}
 */
export async function commit({ render = true } = {}) {
    const db = DBState.db;
    if (!db || !snapshot) return { chatChanged: false, changedIndexes: [] };
    const c = ctx();
    const ch = db.characters[0];
    const chat = ch.chats[ch.chatPage];
    const meta = c.chatMetadata;
    let metaChanged = false;
    // The user switched chats since this database was built: drop the changes.
    let currentChatId = null;
    try { currentChatId = c.getCurrentChatId?.() ?? null; } catch { }
    if (snapshot.chatId !== currentChatId || (getCurrentSTCharacter()?.avatar ?? 'none') !== snapshot.avatar) {
        markDirty();
        return { chatChanged: false, changedIndexes: [] };
    }

    // --- variables ---
    const stateJson = JSON.stringify(chat.scriptstate ?? {});
    if (stateJson !== snapshot.state) {
        meta.risu_scriptstate = chat.scriptstate ?? {};
        meta.variables ??= {};
        meta.risu_var_mirror ??= {};
        for (const [k, v] of Object.entries(meta.risu_scriptstate)) {
            if (!k.startsWith('$')) continue;
            const key = k.slice(1);
            meta.variables[key] = v;
            meta.risu_var_mirror[key] = String(v);
        }
        metaChanged = true;
    }
    if (JSON.stringify(chat.localLore ?? []) !== snapshot.localLore) {
        meta.risu_localLore = chat.localLore;
        metaChanged = true;
    }
    if (chat.note !== snapshot.note) {
        meta.note_prompt = chat.note;
        metaChanged = true;
    }
    if (JSON.stringify(db.globalChatVariables ?? {}) !== snapshot.globals) {
        c.saveSettingsDebounced();
    }

    // --- messages ---
    const result = { chatChanged: false, changedIndexes: [] };
    const now = chat.message.map(m => [m.chatId, m.role, m.data]);
    const same = now.length === snapshot.messages.length && now.every((m, i) =>
        m[0] === snapshot.messages[i][0] && m[1] === snapshot.messages[i][1] && m[2] === snapshot.messages[i][2]);
    if (!same) {
        const off = greetingOffset(c.chat);
        const structural = now.length !== snapshot.messages.length || now.some((m, i) => m[0] !== snapshot.messages[i][0] || m[1] !== snapshot.messages[i][1]);
        if (!structural) {
            now.forEach((m, i) => {
                if (m[2] !== snapshot.messages[i][2]) {
                    const st = c.chat[i + off];
                    setMes(st, m[2]);
                    result.changedIndexes.push(i + off);
                }
            });
        } else {
            const byId = new Map();
            for (const m of c.chat) if (m.extra?.risu_id) byId.set(m.extra.risu_id, m);
            const head = c.chat.slice(0, off);
            const rebuilt = chat.message.map((rm) => {
                const existing = rm.chatId ? byId.get(rm.chatId) : null;
                if (existing) {
                    if (existing.mes !== rm.data) setMes(existing, rm.data);
                    existing.is_user = rm.role === 'user';
                    if (existing.is_user) existing.name = c.name1; else if (!existing.name || existing.name === c.name1) existing.name = c.name2;
                    return existing;
                }
                return newSTMessage(rm);
            });
            c.chat.splice(0, c.chat.length, ...head, ...rebuilt);
            result.chatChanged = true;
        }
        await c.saveChat();
        if (render) {
            if (result.chatChanged) await c.reloadCurrentChat();
            else for (const i of result.changedIndexes) c.updateMessageBlock(i, c.chat[i]);
        }
    }

    // --- character fields ---
    const stChar = getCurrentSTCharacter();
    if (stChar) {
        const attrs = {};
        if (ch.desc !== snapshot.desc) attrs.description = ch.desc;
        if (ch.firstMessage !== snapshot.firstMessage) attrs.first_mes = ch.firstMessage;
        if (Object.keys(attrs).length) {
            Object.assign(stChar, attrs);
            stChar.data ??= {};
            Object.assign(stChar.data, attrs);
            await mergeAttributes(stChar.avatar, { ...attrs, data: attrs });
        }
        const nowFields = persistentRisuFields(ch);
        const beforeFields = snapshot.persistent ? JSON.parse(snapshot.persistent) : null;
        const changed = beforeFields ? Object.keys(nowFields).filter(k => JSON.stringify(nowFields[k]) !== JSON.stringify(beforeFields[k])) : [];
        if (changed.length && isRisuBot(stChar)) {
            const rd = { ...(getRisuData(stChar) ?? {}) };
            const map = { lorebook: 'lorebook', backgroundHTML: 'backgroundHTML' };
            for (const k of changed) if (map[k]) rd[map[k]] = nowFields[k];
            if (changed.some(k => map[k])) await saveRisuData(rd);
            if (changed.includes('replaceGlobalNote')) {
                stChar.data.post_history_instructions = ch.replaceGlobalNote;
                await mergeAttributes(stChar.avatar, { data: { post_history_instructions: ch.replaceGlobalNote } });
            }
        }
    }

    if (metaChanged) c.saveMetadataDebounced();
    snapshot = takeSnapshot(db);
    return result;
}

function setMes(st, text) {
    st.mes = text;
    if (Array.isArray(st.swipes) && typeof st.swipe_id === 'number' && st.swipes[st.swipe_id] !== undefined) {
        st.swipes[st.swipe_id] = text;
    }
}

function newSTMessage(rm) {
    const c = ctx();
    const isUser = rm.role === 'user';
    return {
        name: isUser ? c.name1 : c.name2,
        is_user: isUser,
        is_system: false,
        send_date: new Date().toLocaleString(),
        mes: rm.data ?? '',
        extra: { risu_id: rm.chatId || v4() },
    };
}

export async function mergeAttributes(avatar, attrs) {
    const c = ctx();
    try {
        await fetch('/api/characters/merge-attributes', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ avatar, ...attrs }),
        });
    } catch (e) {
        console.warn('[RisuCompat] failed to save character attributes', e);
    }
}

/** Persists the Risu data block on the current character. */
export async function saveRisuData(rd, characterId = ctx().characterId) {
    const c = ctx();
    const char = c.characters[characterId];
    if (!char) return;
    char.data ??= {};
    char.data.extensions ??= {};
    char.data.extensions[EXT_KEY] = rd;
    await c.writeExtensionField(characterId, EXT_KEY, rd);
}

/**
 * Runs an async Risu operation: fresh sync before, commit after. Nested calls
 * share the outer operation's database.
 */
export async function runOp(fn, { render = true, commitAfter = true } = {}) {
    const outer = opDepth === 0;
    opDepth++;
    try {
        if (outer) sync(true);
        const out = await fn(DBState.db);
        const res = commitAfter ? await commit({ render }) : { chatChanged: false, changedIndexes: [] };
        return { out, ...res };
    } finally {
        opDepth--;
        if (opDepth === 0) markDirty();
    }
}
export const withRisu = runOp;

/** Persists variables that display-time scripts changed (debounced). */
let idleCommitTimer = null;
export function commitSoon() {
    clearTimeout(idleCommitTimer);
    idleCommitTimer = setTimeout(async () => {
        if (opDepth > 0 || !DBState.db || !snapshot) return;
        try { await commit({ render: false }); } catch (e) { console.warn('[RisuCompat] idle commit', e); }
    }, 400);
}

export function cloneForDisplay(x) { return safeStructuredClone(x); }
