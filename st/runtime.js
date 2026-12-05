// Hooks RisuAI's runtime into SillyTavern's generation pipeline:
//   input trigger + editinput regex   → MESSAGE_SENT
//   start trigger + editprocess regex → generate interceptor
//   lorebook engine                   → extension prompts
//   CBS in prompts + Lua editRequest  → CHAT_COMPLETION_PROMPT_READY / GENERATE_AFTER_COMBINE_PROMPTS
//   editoutput regex + output trigger → MESSAGE_RECEIVED

import { isOwnRequest } from './auxmodels.js';
import { risuChatParser } from '../risu/parser.js';
import { processScript, processScriptFull } from '../risu/scripts.js';
import { runTrigger } from '../risu/triggers.js';
import { runLuaEditTrigger } from '../risu/scriptings.js';
import { loadLoreBookV3Prompt } from '../risu/lorebook.js';
import { setCurrentChat, CharEmotion } from '../risu/shim.js';
import { isActive, sync, commit, markDirty, greetingOffset, runOp, stageWho, isRisuBot } from './bridge.js';
import { stageStart, stageStep } from './freeze.js';
import { getSettings, saveSettings, debug } from './settings.js';
import { rerenderAllSoon, renderBackground, refreshAssetCache, stopBgm } from './render.js';
import { shieldText } from './shield.js';
import { getCurrentSTCharacter, getRisuData } from './bridge.js';
import { updateToggleButton } from './ui.js';
import { buildLoreReport, setLastLoreReport, attachLoreReport, ensureLoreButton, lastLoreReport, probeOf, normalizeForMatch } from './loreview.js';
import { sizeStage, sizeSent, finishSizes } from './promptsize.js';
import { hideBig } from './bigmessages.js';
import { startTurn, currentTurn, noteRequest, attachTurn } from './requestlog.js';
import { busyStart, chatOpenHandled, paintFrame, resetPerf, timed } from './perf.js';

const ctx = () => SillyTavern.getContext();
const PROMPT_KEY = 'risu_compat_';
let lastSysPrompt = null;
let lastLoreActives = [];
let processedHistory = new Set();
let resendGuard = 0;
let pendingReplyVia = null; // why the main reply of this turn was asked for (request log)
function noteReply() {
    if (pendingReplyVia === null) return;
    noteRequest('the reply', pendingReplyVia);
    const t = currentTurn();
    if (t) t.mainSent = true;
    pendingReplyVia = null;
}
/** True between the interceptor of a normal generation and its final prompt. */
let pendingMain = false;
/** What happened to the character's post-history instructions in the last prompt (for Diagnostics). */
export const lastPhi = { status: 'no message sent since this page was loaded' };

function phiFragments(text) {
    return String(text).split(/\{\{[\s\S]*?\}\}/).map(x => x.trim()).filter(x => x.length >= 12)
        .sort((a, b) => b.length - a.length).map(x => x.slice(0, 80));
}

/**
 * RisuAI always applies a character's global note. SillyTavern only does when
 * the preset has an enabled Post-History Instructions prompt; if it didn't
 * make it into the prompt, append it where SillyTavern would have put it.
 */
function ensureCharacterPhi(msgs) {
    lastPhi.probe = null; lastPhi.sent = null; lastPhi.preview = '';
    try {
        ensureCharacterPhiInner(msgs);
    } catch (e) {
        lastPhi.status = 'check failed: ' + (e?.message ?? e);
        console.error('[RisuCompat] post-history instructions', e);
    }
}

function ensureCharacterPhiInner(msgs) {
    const c = ctx();
    const char = getCurrentSTCharacter();
    const phi = String(char?.data?.post_history_instructions ?? '');
    if (!phi.trim()) { lastPhi.status = 'this character has no post-history instructions (global note)'; return; }
    if (!isRisuBot(char)) { lastPhi.status = 'not a RisuAI character (left to SillyTavern)'; return; }
    if (!c.powerUserSettings?.prefer_character_jailbreak) { lastPhi.status = 'not sent: "Prefer Char. Instructions" is off'; return; }
    const contents = normalizeForMatch(msgs.map(m => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(p => p?.text ?? '').join('\n') : '')).join('\n'));
    let resolvedText = null;
    const resolved = () => {
        if (resolvedText === null) {
            let t = phi.replaceAll('{{original}}', '');
            try { t = c.substituteParams(t); } catch (e) { console.warn('[RisuCompat] substituteParams on post-history instructions', e); }
            resolvedText = risuChatParser(t, { chara: sync().characters[0] }).trim();
        }
        return resolvedText;
    };
    lastPhi.preview = resolved().slice(0, 3000);
    const frags = phiFragments(phi).map(normalizeForMatch).filter(f => f.length >= 10);
    const whole = normalizeForMatch(resolved());
    const found = frags.find(f => contents.includes(f.slice(0, 60))) ?? (whole && contents.includes(whole.slice(0, 60)) ? whole : null);
    if (found) { lastPhi.status = 'sent by the preset\'s Post-History Instructions prompt'; lastPhi.probe = [found.slice(0, 60)]; return; }
    const text = resolved();
    if (!text) { lastPhi.status = 'empty after RisuAI syntax and toggles were applied (nothing to send)'; return; }
    msgs.push({ role: 'system', content: text });
    lastPhi.probe = probeOf(text);
    lastPhi.status = 'added at the end by RisuAI Compatibility (the preset has no enabled Post-History Instructions prompt)';
    debug('appended character post-history instructions');
}

function clearExtensionPrompts() {
    const c = ctx();
    for (const key of Object.keys(c.extensionPrompts ?? {})) {
        if (key.startsWith(PROMPT_KEY)) delete c.extensionPrompts[key];
    }
}

/* ------------------------------------------------------------------ */
/* User input                                                          */
/* ------------------------------------------------------------------ */
export async function onMessageSent(mesId) {
    if (!isActive()) return;
    const c = ctx();
    const stMsg = c.chat[mesId];
    if (stMsg?.is_user) startTurn('message');
    if (!stMsg?.is_user) return;
    const s = getSettings();
    const res = await runOp(async (db) => {
        const char = db.characters[0];
        const chat = char.chats[char.chatPage];
        const idx = mesId - greetingOffset(c.chat);
        const userMsg = chat.message[idx];
        if (!userMsg) return;
        // Risu runs the input trigger before the user message is appended.
        chat.message.splice(idx, 1);
        if (s.runTriggers) {
            try {
                const r = await runTrigger(char, 'input', { chat });
                if (r?.chat) char.chats[char.chatPage].message = r.chat.message;
            } catch (e) { console.error('[RisuCompat] input trigger', e); }
        }
        try {
            userMsg.data = await processScript(char, userMsg.data, 'editinput');
        } catch (e) { console.error('[RisuCompat] editinput', e); }
        const cur = char.chats[char.chatPage];
        cur.message.splice(Math.min(idx, cur.message.length), 0, userMsg);
    }, { render: false });
    if (res.chatChanged) setTimeout(() => ctx().reloadCurrentChat(), 50);
}

/* ------------------------------------------------------------------ */
/* Generation interceptor                                              */
/* ------------------------------------------------------------------ */
export async function generationInterceptor(coreChat, contextSize, abort, type) {
    clearExtensionPrompts();
    pendingWi = null;
    lastStLore = null;
    lastSysPrompt = null;
    lastLoreActives = [];
    if (type !== 'quiet') setLastLoreReport(null);
    processedHistory = new Set();
    pendingMain = false;
    if (isActive() && type === 'quiet') noteRequest('a quiet prompt', 'another extension or a SillyTavern feature');
    if (!isActive() || type === 'quiet') return;
    pendingMain = true;
    {
        // count the requests of this turn (the book button shows them)
        const t = currentTurn();
        const fresh = t && t.by === 'message' && !t.mainSent && Date.now() - t.at < 120000;
        if (!resendGuard && !fresh) startTurn(type || 'normal');
        pendingReplyVia = resendGuard ? 'the bot\'s script asked for another reply' : ({ regenerate: 'regenerated', swipe: 'swipe', continue: 'continue', impersonate: 'impersonate' })[type] ?? 'your message';
    }
    const s = getSettings();
    const c = ctx();
    const endStage = stageStart('getting the reply ready', stageWho());
    try {
    await runOp(async () => {
        let db = sync();
        let char = db.characters[0];

        // 'start' triggers run on every request and may rewrite the chat.
        stageStep('start triggers');
        if (s.runTriggers) {
            try {
                const r = await runTrigger(char, 'start', { chat: char.chats[char.chatPage] });
                if (r) {
                    setCurrentChat(r.chat);
                    lastSysPrompt = r.additonalSysPrompt;
                    const res = await commit({ render: true });
                    if (res.chatChanged || res.changedIndexes.length) rebuildCoreChat(coreChat);
                    if (r.stopSending) {
                        abort(true);
                        pendingMain = false;
                        return;
                    }
                }
            } catch (e) { console.error('[RisuCompat] start trigger', e); }
            db = sync(true);
            char = db.characters[0];
        }

        stageStep('regex scripts on the chat history');
        // editprocess regex + CBS on each history message (Risu order).
        const off = greetingOffset(c.chat);
        const idByRisuId = new Map();
        c.chat.forEach((m, i) => { if (m.extra?.risu_id) idByRisuId.set(m.extra.risu_id, i - off); });
        for (const m of coreChat) {
            if (typeof m.mes !== 'string') continue;
            const idx = idByRisuId.get(m.extra?.risu_id) ?? -1;
            const role = m.is_user ? 'user' : 'char';
            try {
                const parsed = risuChatParser(m.mes, { chara: char, role, chatID: idx });
                m.mes = (await processScriptFull(char, parsed, 'editprocess', idx, { chatRole: role, firstmsg: idx === -1 })).data;
                processedHistory.add(m.mes.trim());
            } catch (e) { console.error('[RisuCompat] editprocess', e); }
        }

        stageStep('reading the lorebook');
        if (s.lorebookEngine) await injectLorebook(char, coreChat.length);
        stageStep('after the lorebook');
        if (lastSysPrompt) {
            const { start, historyend } = lastSysPrompt;
            if (start) c.setExtensionPrompt(PROMPT_KEY + 'sys_start', start, 1, 1, false, 0);
            if (historyend) c.setExtensionPrompt(PROMPT_KEY + 'sys_historyend', historyend, 1, 0, false, 0);
        }
    }, { render: false });
    } finally { endStage(); }
    debug('interceptor done', { lore: lastLoreActives.length });
}

function rebuildCoreChat(coreChat) {
    const fresh = ctx().chat.filter(m => !m.is_system).map(m => ({ ...m }));
    coreChat.splice(0, coreChat.length, ...fresh);
}

const ROLE_ID = { system: 0, user: 1, assistant: 2, char: 2, bot: 2 };

/*
 * RisuAI lorebook → prompt.
 * Chat Completion: entries are handed to SillyTavern's World Info as
 * constant entries (WORLDINFO_ENTRIES_LOADED), so they land in the preset's
 * World Info (before/after) slots or at their @@depth, are never trimmed with
 * old chat history, and are counted as "World Info" in prompt itemization.
 * Fallback (old SillyTavern / preset without World Info slots): extension
 * prompts.
 */
let pendingWi = null;
const WI_WORLD = 'RisuAI lorebook';
export const RISU_WI_WORLD = WI_WORLD;
const WI_POS = { before: 0, after: 1, atDepth: 4 };

/** Which World Info slots the active Chat Completion preset sends. */
function wiSlots() {
    const orders = ctx().chatCompletionSettings?.prompt_order;
    if (!Array.isArray(orders)) return { before: false, after: false };
    const order = orders.find(o => String(o.character_id) === '100001') ?? orders[0];
    const on = new Set((order?.order ?? []).filter(x => x.enabled).map(x => x.identifier));
    return { before: on.has('worldInfoBefore'), after: on.has('worldInfoAfter') };
}

function wiRouteAvailable() {
    const c = ctx();
    if (getSettings().loreViaWorldInfo === false) return false;
    if (c.mainApi !== 'openai' || !c.eventTypes?.WORLDINFO_ENTRIES_LOADED) return false;
    const slots = wiSlots();
    return slots.before || slots.after;
}

function wiEntry(n, content, position, depth = 4, role = 0) {
    return {
        uid: `risu-${n}`, world: WI_WORLD, comment: `RisuAI lorebook ${n + 1}`, content,
        key: [], keysecondary: [], constant: true, selective: false, selectiveLogic: 0,
        order: -100000 + n, position, depth, role, disable: false, ignoreBudget: true,
        excludeRecursion: true, preventRecursion: true, delayUntilRecursion: 0,
        probability: 100, useProbability: false, group: '', groupOverride: false, groupWeight: 100,
        scanDepth: null, caseSensitive: null, matchWholeWords: null, useGroupScoring: null,
        automationId: '', sticky: null, cooldown: null, delay: null, vectorized: false, addMemo: true,
        characterFilter: undefined, triggers: [], outletName: '',
    };
}

// SillyTavern's World Info settings (for which group is scanned last)
let wiModule = null;
import('/scripts/world-info.js').then(m => { wiModule = m; }).catch(() => { });

/**
 * WORLDINFO_ENTRIES_LOADED: add this generation's RisuAI entries.
 * SillyTavern counts the text of every entry it goes through against its
 * World Info budget, in order, and goes through the chat lorebook first. So
 * the RisuAI entries (always included: ignoreBudget) go into the group it
 * goes through last, with the lowest order: the user's own lorebooks get the
 * whole budget, as without RisuAI. Character first / evenly → the global
 * group; global first → the character group.
 */
export function onWorldInfoEntriesLoaded(data) {
    if (!pendingWi?.length || !data) return;
    const strategy = Number(wiModule?.world_info_character_strategy ?? 1);
    const target = strategy === 2 ? data.characterLore : data.globalLore;
    const list = Array.isArray(target) ? target : data.chatLore;
    if (!Array.isArray(list)) return;
    list.push(...pendingWi.map(e => ({ ...e })));
}
export function clearPendingWorldInfo() { pendingWi = null; }

/*
 * SillyTavern's own lorebooks in a RisuAI chat: which entries it activated
 * (WORLD_INFO_ACTIVATED) and whether they reached the sent prompt, for the
 * lorebook popup.
 */
let lastStLore = null;
const ST_POS = ['before the character', 'after the character', 'top of Author\'s Note', 'bottom of Author\'s Note', 'at depth', 'top of example messages', 'bottom of example messages', 'an outlet'];
export function noteStWorldInfo(entries) {
    if (!Array.isArray(entries)) return;
    lastStLore = entries.map(e => ({
        world: String(e.world ?? ''), name: String(e.comment || (Array.isArray(e.key) ? e.key.join(', ') : '') || `entry ${e.uid}`),
        position: Number(e.position ?? 0), depth: e.depth, constant: !!e.constant,
        probe: normalizeForMatch(String(e.content ?? '')).slice(0, 60),
    }));
}
function stLoreState() {
    const c = ctx();
    const chatWorld = c.chatMetadata?.world_info ?? null;
    const slots = c.mainApi === 'openai' ? wiSlots() : null;
    return { chatWorld, slots, mainApi: c.mainApi };
}

async function injectLorebook(char, chatLength) {
    const c = ctx();
    const hasLore = (char.globalLore?.length || char.chats[char.chatPage].localLore?.length || (sync().__activeModules ?? []).some(m => m.lorebook?.length));
    if (!hasLore) return;
    let res;
    try { res = await loadLoreBookV3Prompt(); }
    catch (e) { console.error('[RisuCompat] lorebook', e); return; }
    const actives = res?.actives ?? [];
    lastLoreActives = actives;
    const parse = (t) => risuChatParser(resolvePositions(t), { chara: char });
    const resolved = new Map();
    const placed = [];
    for (const a of actives) {
        if (a.pos?.startsWith('pt_')) continue; // resolved through {{position::}}
        const text = parse(a.prompt);
        resolved.set(a, text);
        let slot = 'after';
        let depth = 0;
        if (a.pos === 'before_desc') slot = 'before';
        else if (a.pos === 'depth' || a.pos === 'reverse_depth') {
            slot = 'depth';
            depth = a.depth ?? 0;
            if (a.pos === 'reverse_depth') depth = Math.max(0, chatLength - depth);
        }
        if (a.inject && !a.inject.lore) slot = 'after';
        placed.push({ text, slot, depth, role: a.role ?? 'system' });
    }
    try { setLastLoreReport(buildLoreReport(res, greetingOffset(c.chat), resolved)); } catch (e) { console.warn('[RisuCompat] lore report', e); }
    if (!placed.length) return;

    if (wiRouteAvailable()) {
        const slots = wiSlots();
        pendingWi = placed.filter(p => p.text.trim()).map((p, n) => {
            if (p.slot === 'depth') return wiEntry(n, p.text, WI_POS.atDepth, p.depth, ROLE_ID[p.role] ?? 0);
            const want = p.slot === 'before' ? 'before' : 'after';
            const pos = slots[want] ? want : (want === 'before' ? 'after' : 'before');
            return wiEntry(n, p.text, WI_POS[pos]);
        });
        return;
    }

    const before = [], after = [];
    const depthGroups = new Map();
    for (const p of placed) {
        if (p.slot === 'before') { before.push(p.text); continue; }
        if (p.slot === 'after') { after.push(p.text); continue; }
        const key = `${p.depth}_${p.role}`;
        if (!depthGroups.has(key)) depthGroups.set(key, { depth: p.depth, role: p.role, items: [] });
        depthGroups.get(key).items.push(p.text);
    }
    if (c.mainApi === 'openai') {
        // No World Info slot in the preset: put it at the top of the chat
        // history (an "in prompt" extension prompt breaks itemization).
        const text = [...before, ...after].join('\n\n');
        if (text) c.setExtensionPrompt(PROMPT_KEY + 'lore', text, 1, Math.max(chatLength, 0), false, 0);
    } else {
        if (before.length) c.setExtensionPrompt(PROMPT_KEY + 'lore_before', before.join('\n\n'), 2, 0, false, 0);
        if (after.length) c.setExtensionPrompt(PROMPT_KEY + 'lore', after.join('\n\n'), 0, 0, false, 0);
    }
    for (const [key, g] of depthGroups) {
        c.setExtensionPrompt(PROMPT_KEY + 'lore_d' + key, g.items.join('\n\n'), 1, g.depth, false, ROLE_ID[g.role] ?? 0);
    }
}

const positionRegex = /{{position::(.+?)}}/g;
function resolvePositions(text, maxDepth = 5) {
    let result = String(text ?? '');
    for (let i = 0; i < maxDepth; i++) {
        let replaced = false;
        result = result.replace(positionRegex, (m, p1) => {
            replaced = true;
            return lastLoreActives.filter(v => v.pos === 'pt_' + p1).map(v => v.prompt).join('\n');
        });
        if (!replaced) break;
    }
    return result.replace(positionRegex, '');
}

/* ------------------------------------------------------------------ */
/* Final prompt                                                        */
/* ------------------------------------------------------------------ */
function finalParse(text, role) {
    if (typeof text !== 'string' || !text) return text;
    if (processedHistory.has(text.trim())) return text;
    const db = sync();
    return risuChatParser(resolvePositions(text), { chara: db.characters[0], role });
}

export async function onChatCompletionPromptReady(eventData) {
    if (!isActive() || !Array.isArray(eventData?.chat)) return;
    if (isOwnRequest(eventData.chat)) return; // assistant / translator / axLLM: leave as written
    const msgs = eventData.chat;
    const measuring = pendingMain && !eventData.dryRun;
    if (measuring) sizeStage('built', msgs);
    for (const m of msgs) {
        if (typeof m.content === 'string') m.content = finalParse(m.content, m.role);
        else if (Array.isArray(m.content)) for (const part of m.content) if (part?.type === 'text') part.text = finalParse(part.text, m.role);
    }
    if (!pendingMain) return; // e.g. generateRaw calls from scripts or other extensions
    if (measuring) sizeStage('parsed', msgs);
    try { ensureCharacterPhi(msgs); } catch (e) { console.error('[RisuCompat] post-history instructions', e); }
    if (lastSysPrompt?.promptend) msgs.push({ role: 'system', content: lastSysPrompt.promptend });
    if (eventData.dryRun) return;
    noteReply();
    sizeStage('phi', msgs);
    pendingMain = false;
    try {
        await runOp(async (db) => {
        const plain = msgs.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : (m.content ?? []).filter(p => p?.type === 'text').map(p => p.text).join('\n') }));
        const edited = await runLuaEditTrigger(db.characters[0], 'editRequest', plain, {});
        if (Array.isArray(edited) && edited !== plain) {
            const rebuilt = edited.map((e, i) => {
                const orig = msgs[i];
                if (orig && orig.role === e.role && typeof orig.content !== 'string' && plain[i]?.content === e.content) return orig;
                return { ...(orig ?? {}), role: e.role ?? 'system', content: e.content ?? '' };
            });
            msgs.splice(0, msgs.length, ...rebuilt);
        }
        }, { render: false });
    } catch (e) { console.error('[RisuCompat] editRequest', e); }
    sizeStage('lua', msgs);
    sizeSent(msgs);
    try { checkDelivery(msgs.map(m => ({ role: m.role, text: typeof m.content === 'string' ? m.content : (m.content ?? []).map(p => p?.text ?? '').join('\n') }))); } catch (e) { console.warn('[RisuCompat] delivery check', e); }
}

/**
 * Looks for each injected lorebook entry and the post-history instructions
 * in the prompt as it is sent, so the lorebook popup can say where (or
 * whether) they ended up.
 */
function checkDelivery(parts) {
    let report = lastLoreReport;
    if (!report) { report = { at: Date.now(), budget: null, used: 0, entries: [] }; setLastLoreReport(report); }
    const norm = parts.map(p => normalizeForMatch(p.text));
    const find = (probe) => {
        const probes = Array.isArray(probe) ? probe : probe ? [normalizeForMatch(probe)] : [];
        if (!probes.length) return null;
        for (let i = norm.length - 1; i >= 0; i--) if (probes.some(q => q && norm[i].includes(q))) return { at: i + 1, of: parts.length, role: parts[i].role };
        return false;
    };
    if (report) {
        for (const e of report.entries) if (e.state === 'injected' && e.probe) e.sent = find(e.probe);
        report.phi = { status: lastPhi.status, sent: lastPhi.probe ? find(lastPhi.probe) : null, preview: lastPhi.preview ?? '' };
        report.st = { ...stLoreState(), entries: (lastStLore ?? []).map(e => ({ world: e.world, name: e.name, where: e.position === 4 ? `at depth ${e.depth ?? 0}` : (ST_POS[e.position] ?? 'somewhere'), position: e.position, constant: e.constant, sent: e.probe ? find(e.probe) : null })) };
        lastStLore = null;
    }
    if (lastPhi.probe) lastPhi.sent = find(lastPhi.probe);
}

export async function onTextPromptReady(eventData) {
    // SillyTavern also emits this event for Chat Completion, with a combined
    // text that is never sent. Handling it there used to end the generation
    // early for this extension: post-history safety net, trigger "promptend"
    // prompts, Lua editRequest and the delivery check were all skipped.
    if (ctx().mainApi === 'openai') return;
    if (!isActive() || typeof eventData?.prompt !== 'string') return;
    if (isOwnRequest(eventData.prompt)) return;
    eventData.prompt = risuChatParser(resolvePositions(eventData.prompt), { chara: sync().characters[0] });
    if (!pendingMain) return;
    if (lastSysPrompt?.promptend) eventData.prompt += '\n' + lastSysPrompt.promptend;
    if (!eventData.dryRun) {
        noteReply();
        pendingMain = false;
        try {
            const phi = String(getCurrentSTCharacter()?.data?.post_history_instructions ?? '').trim();
            const frags = phiFragments(phi).map(normalizeForMatch).filter(f => f.length >= 10);
            lastPhi.probe = frags.length ? [frags[0].slice(0, 60)] : null;
            lastPhi.sent = null;
            lastPhi.status = !phi ? 'this character has no post-history instructions (global note)'
                : 'Text Completion: SillyTavern sends them only when the System Prompt is enabled in Advanced Formatting';
            checkDelivery([{ role: 'prompt', text: eventData.prompt }]);
        } catch { }
    }
}

/* ------------------------------------------------------------------ */
/* Model output                                                        */
/* ------------------------------------------------------------------ */
export async function onMessageReceived(mesId, type) {
    if (!isActive() || type === 'first_message' || type === 'command' || type === 'extension') return;
    const c = ctx();
    const stMsg = c.chat[mesId];
    if (!stMsg || stMsg.is_user || stMsg.is_system) return;
    if (attachLoreReport(stMsg)) setLastLoreReport(null);
    // the requests of this turn: listed at once, and kept up to date while the bot's scripts still run
    if (currentTurn()) {
        stMsg.extra ??= {};
        stMsg.extra.risu_lore ??= { at: Date.now(), budget: null, used: 0, entries: [] };
        const sw0 = stMsg.swipe_info?.[stMsg.swipe_id ?? 0];
        if (sw0) { sw0.extra ??= {}; sw0.extra.risu_lore = stMsg.extra.risu_lore; }
        attachTurn(stMsg);
    }
    ensureLoreButton(globalThis.document?.querySelector(`#chat .mes[mesid="${mesId}"]`));
    // how big the prompt really was (counted in the background)
    finishSizes(mesId).then((size) => {
        if (!size || c.chat[mesId] !== stMsg) return;
        stMsg.extra ??= {};
        stMsg.extra.risu_lore ??= { at: size.at, budget: null, used: 0, entries: [] };
        stMsg.extra.risu_lore.size = size;
        const sw = stMsg.swipe_info?.[stMsg.swipe_id ?? 0];
        if (sw) { sw.extra ??= {}; sw.extra.risu_lore = stMsg.extra.risu_lore; }
        ensureLoreButton(globalThis.document?.querySelector(`#chat .mes[mesid="${mesId}"]`));
        try { c.saveChatDebounced?.() ?? c.saveChat?.(); } catch { }
    }).catch((e) => console.warn('[RisuCompat] prompt size', e));
    const s = getSettings();
    let resend = false;
    const endStage = stageStart('handling the reply', stageWho());
    try {
    await runOp(async (db) => {
        const char = db.characters[0];
        const idx = mesId - greetingOffset(c.chat);
        const msg = char.chats[char.chatPage].message[idx];
        if (!msg) return;
        try {
            const r = await processScriptFull(char, msg.data, 'editoutput', idx);
            msg.data = r.data;
        } catch (e) { console.error('[RisuCompat] editoutput', e); }
        if (s.runTriggers) {
            try {
                const r = await runTrigger(char, 'output', { chat: char.chats[char.chatPage] });
                if (r?.chat) setCurrentChat(r.chat);
                if (r?.sendAIprompt) resend = true;
            } catch (e) { console.error('[RisuCompat] output trigger', e); }
        }
    }, { render: true });
    } finally { endStage(); }
    rerenderAllSoon();
    // the bot's scripts are done: keep the list after a reload too
    if (currentTurn()?.msg === stMsg) { try { c.saveChatDebounced?.() ?? c.saveChat?.(); } catch { } }
    if (resend && resendGuard < 3) {
        resendGuard++;
        setTimeout(() => ctx().generate('normal').finally(() => { resendGuard = Math.max(0, resendGuard - 1); }), 100);
    }
}

/* ------------------------------------------------------------------ */
/* Emotions → SillyTavern expressions                                  */
/* ------------------------------------------------------------------ */
let lastEmotionKey = '';
export function watchEmotions() {
    CharEmotion.subscribe((v) => {
        if (!getSettings().syncExpressions || !isActive()) return;
        const char = sync().characters[0];
        const list = v?.[char.chaId];
        const last = list?.at(-1);
        if (!last) return;
        const key = `${char.chaId}:${last[0]}:${last[2]}`;
        if (key === lastEmotionKey) return;
        lastEmotionKey = key;
        const label = String(last[0]).toLowerCase().trim().replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '');
        ctx().executeSlashCommandsWithOptions(`/expression-set ${label}`, { handleParserErrors: false, handleExecutionErrors: false }).catch(() => { });
    });
}

/* ------------------------------------------------------------------ */
/* Chat lifecycle                                                      */
/* ------------------------------------------------------------------ */
export async function onChatChanged() {
    markDirty();
    clearExtensionPrompts();
    stopBgm();
    lastLoreActives = [];
    const active = isActive();
    document.body.classList.toggle('risu-compat-active', active);
    // huge greetings: later redraws by SillyTavern format a placeholder instead (see bigmessages.js)
    if (active && getSettings().renderMessages !== false) hideBig(ctx().chat);
    document.body.classList.toggle('risu-compat-fixed-ui', active && getSettings().fixedUI);
    document.body.classList.toggle('risu-compat-fit-screen', active && getSettings().fitScreen);
    updateToggleButton();
    if (!active) {
        chatOpenHandled();
        document.getElementById('risu-compat-bg')?.remove();
        return;
    }
    const end = busyStart('RisuAI: preparing chat…');
    const endStage = stageStart('opening the chat', stageWho());
    rememberRisuAvatar();
    chatOpenHandled();
    resetPerf('chat opened (' + (getCurrentSTCharacter()?.name ?? '?') + ')');
    try {
        await paintFrame();
        await timed('open: load full character', async () => {
            try {
                const c = ctx();
                if (c.unshallowCharacter && getCurrentSTCharacter()?.shallow) await c.unshallowCharacter(c.characterId);
            } catch { }
        });
        await timed('open: restore greeting', () => restoreGreeting());
        timed('open: build RisuAI data', () => { sync(true); refreshAssetCache(); });
        rerenderAllSoon(50, { hard: true });
        await renderBackground();
        updateToggleButton();
    } finally {
        endStage();
        end();
    }
}

/** Lets the chat-open indicator recognize RisuAI bots in the (shallow) character list. */
function rememberRisuAvatar() {
    const ch = getCurrentSTCharacter();
    if (!ch?.avatar || !isRisuBot(ch)) return;
    const s = getSettings();
    const list = s.knownRisuAvatars ?? [];
    if (list.includes(ch.avatar)) return;
    s.knownRisuAvatars = [...list, ch.avatar].slice(-500);
    saveSettings();
}

/**
 * SillyTavern runs its own macro engine on the greeting and stores the result,
 * which destroys RisuAI blocks ({{#when}}, toggles, getvar defaults…). Put the
 * card's original greeting text back so RisuAI can render it live.
 */
async function restoreGreeting() {
    const c = ctx();
    const first = c.chat?.[0];
    const char = getCurrentSTCharacter();
    if (!first || first.is_user || !char) return false;
    const originals = [char.first_mes ?? char.data?.first_mes ?? '', ...(char.data?.alternate_greetings ?? [])];
    const swipes = Array.isArray(first.swipes) && first.swipes.length ? first.swipes : [first.mes];
    let changed = false;
    swipes.forEach((text, i) => {
        const orig = originals[i];
        if (typeof orig !== 'string' || !orig) return;
        if (text !== orig && shieldText(orig) !== orig) { swipes[i] = orig; changed = true; }
    });
    if (!changed) return false;
    if (Array.isArray(first.swipes)) first.swipes = swipes;
    first.mes = swipes[first.swipe_id ?? 0] ?? swipes[0];
    await c.saveChat();
    debug('restored RisuAI greeting text');
    return true;
}

export function onAnyMessageChange() {
    markDirty();
    rerenderAllSoon(30);
}
