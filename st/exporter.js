// Export a bot as a RisuAI .charx file (card.json + module.risum + assets/),
// the way RisuAI itself exports one, so a translated or modified bot can be
// shared and opened in RisuAI or imported again here.

import { getCurrentSTCharacter, getRisuData, EXT_KEY } from './bridge.js';
import { writeRisum } from '../lib/formats.js';
import { zipStore } from '../lib/zip.js';
import { isPng, rewritePngText } from '../lib/png.js';
import { v4 } from '../risu/shim.js';

const ctx = () => SillyTavern.getContext();
const toast = () => globalThis.toastr;

const IMAGE = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'];
const AUDIO = ['mp3', 'wav', 'ogg', 'flac'];
const VIDEO = ['mp4', 'webm', 'mov', 'avi', 'mkv'];
const FONT = ['otf', 'ttf', 'woff', 'woff2'];
const kindOf = (ext) => IMAGE.includes(ext) ? 'image' : AUDIO.includes(ext) ? 'audio' : VIDEO.includes(ext) ? 'video' : FONT.includes(ext) ? 'fonts' : 'other';

/** Lorebook entries in Character Card V3 form (as RisuAI writes them). */
function charBook(lorebook) {
    return (lorebook ?? []).map(lore => {
        const ext = structuredClone(lore.extentions ?? {});
        if (lore.activationPercent !== undefined) ext.risu_activationPercent = lore.activationPercent;
        if (lore.loreCache !== undefined) ext.risu_loreCache = lore.loreCache;
        return {
            keys: String(lore.key ?? '').split(',').map(r => r.trim()),
            secondary_keys: lore.selective ? String(lore.secondkey ?? '').split(',').map(r => r.trim()) : undefined,
            content: lore.content ?? '',
            extensions: ext,
            enabled: true,
            insertion_order: lore.insertorder ?? 100,
            constant: !!lore.alwaysActive,
            selective: !!lore.selective,
            name: lore.comment ?? '',
            comment: lore.comment ?? '',
            case_sensitive: ext.risu_case_sensitive ?? false,
            use_regex: lore.useRegex ?? false,
            mode: lore.mode ?? 'normal',
            folder: lore.folder,
        };
    });
}

/** Builds the card (CCv3) and the list of files the .charx needs. */
export function buildExport(char, rd) {
    const d = char.data ?? {};
    const ext = structuredClone(d.extensions ?? {});
    delete ext[EXT_KEY];
    delete ext.risuai;
    const assets = [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }];
    for (const a of rd.ccAssets ?? []) if (!a.main && a.uri) assets.push({ type: a.type ?? 'icon', uri: a.uri, name: a.name ?? '', ext: a.ext || 'png' });
    for (const [name, uri, e] of rd.assets ?? []) if (uri) assets.push({ type: 'x-risu-asset', uri, name: name ?? '', ext: e || 'png' });
    for (const [name, uri] of rd.emotions ?? []) if (uri) assets.push({ type: 'emotion', uri, name: name ?? '', ext: 'png' });
    const card = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
            name: char.name ?? d.name ?? '',
            description: d.description ?? char.description ?? '',
            personality: d.personality ?? char.personality ?? '',
            scenario: d.scenario ?? char.scenario ?? '',
            first_mes: d.first_mes ?? char.first_mes ?? '',
            mes_example: d.mes_example ?? char.mes_example ?? '',
            creator_notes: d.creator_notes ?? char.creatorcomment ?? '',
            system_prompt: d.system_prompt ?? '',
            post_history_instructions: d.post_history_instructions ?? '',
            alternate_greetings: d.alternate_greetings ?? [],
            character_book: {
                scan_depth: rd.loreSettings?.scanDepth,
                token_budget: rd.loreSettings?.tokenBudget,
                recursive_scanning: rd.loreSettings?.recursiveScanning,
                extensions: { ...(rd.loreExt ?? {}), risu_fullWordMatching: rd.loreSettings?.fullWordMatching ?? false },
                entries: charBook(rd.lorebook),
            },
            tags: d.tags ?? [],
            creator: d.creator ?? '',
            character_version: d.character_version ?? '',
            extensions: {
                ...ext,
                risuai: {
                    viewScreen: rd.viewScreen ?? 'none',
                    utilityBot: rd.utilityBot ?? false,
                    sdData: rd.sdData,
                    backgroundHTML: rd.backgroundHTML ?? '',
                    license: rd.license,
                    additionalText: rd.additionalText ?? '',
                    virtualscript: '',
                    largePortrait: rd.largePortrait,
                    lorePlus: rd.lorePlus ?? false,
                    inlayViewScreen: rd.inlayViewScreen ?? false,
                    vits: {},
                    lowLevelAccess: !!rd.lowLevelAccess,
                    defaultVariables: rd.defaultVariables ?? '',
                    prebuiltAssetCommand: rd.prebuiltAssetCommand ?? '',
                    prebuiltAssetExclude: rd.prebuiltAssetExclude ?? [],
                    prebuiltAssetStyle: rd.prebuiltAssetStyle ?? '',
                    toggles: rd.toggles ?? '',
                    moduleNamespace: rd.moduleNamespace,
                    hideChatIcon: rd.hideChatIcon ?? false,
                },
            },
            group_only_greetings: d.group_only_greetings ?? [],
            nickname: d.nickname ?? '',
            source: [],
            creation_date: Math.floor((rd.importedAt ?? Date.now()) / 1000),
            modification_date: Math.floor(Date.now() / 1000),
            assets,
        },
    };
    // Scripts and the lorebook travel in module.risum (RisuAI reads them from there)
    const module = {
        name: `${card.data.name} Module`,
        description: `Module for ${card.data.name}`,
        id: v4(),
        trigger: rd.triggers ?? [],
        regex: rd.regex ?? [],
        lorebook: rd.lorebook ?? [],
        lowLevelAccess: !!rd.lowLevelAccess,
    };
    return { card, module };
}

async function fetchBytes(url) {
    const res = await fetch(url, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
}

/**
 * Packs the card, module and assets into a .charx.
 * @returns {Promise<{bytes: Uint8Array, missing: string[], name: string}>}
 */
export async function makeCharx(char, rd, onProgress = () => { }) {
    const { card, module } = buildExport(char, rd);
    const files = [];
    const missing = [];
    const seen = new Set();
    const list = card.data.assets;
    for (let i = 0; i < list.length; i++) {
        const a = list[i];
        onProgress(i, list.length);
        let bytes;
        try {
            if (a.uri === 'ccdefault:') {
                bytes = await fetchBytes(`/characters/${encodeURIComponent(char.avatar)}`);
                // the avatar file holds SillyTavern's card text: leave that out
                if (isPng(bytes)) bytes = rewritePngText(bytes, []);
            } else bytes = await fetchBytes(a.uri);
        } catch {
            missing.push(a.name || a.uri);
            list.splice(i--, 1);
            continue;
        }
        const type = ['emotion', 'background', 'user_icon', 'icon'].includes(a.type) ? a.type : 'other';
        const ext = String(a.ext || 'png').toLowerCase();
        const dir = `assets/${type}/${kindOf(ext)}`;
        let base = String(a.name || `asset_${i + 1}`).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 100) || `asset_${i + 1}`;
        let unique = base, n = 0;
        while (seen.has(`${dir}/${unique}.${ext}`)) unique = `${base}_${++n}`;
        const path = `${dir}/${unique}.${ext}`;
        seen.add(path);
        a.uri = `embeded://${path}`;
        files.push([path, bytes]);
    }
    onProgress(list.length, list.length);
    const enc = new TextEncoder();
    files.unshift(['card.json', enc.encode(JSON.stringify(card, null, 4))], ['module.risum', await writeRisum(module, [])]);
    return { bytes: zipStore(files), missing, name: card.data.name };
}

function download(bytes, fileName) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** Hub button: downloads the open bot as a .charx. */
/**
 * The bot as a RisuAI module, the way RisuAI's "Convert to Module" makes one:
 * its lorebook, regex scripts, triggers (and Lua), background, assets,
 * toggles and low-level access; with `withCard`, also its description, first
 * messages and post-history instructions as @@indicator lorebook entries
 * (RisuAI puts them back in place of the character's own).
 */
export function characterToModule(char, rd, { withCard = true } = {}) {
    const d = char?.data ?? {};
    const mod = {
        name: char?.name ?? d.name ?? 'Module',
        description: d.creator_notes ?? char?.creatorcomment ?? '',
        lorebook: structuredClone(rd?.lorebook ?? []),
        regex: structuredClone(rd?.regex ?? []),
        trigger: structuredClone(rd?.triggers ?? []),
        lowLevelAccess: !!rd?.lowLevelAccess,
        hideIcon: !!rd?.hideChatIcon,
        backgroundEmbedding: rd?.backgroundHTML ?? '',
        assets: structuredClone(rd?.assets ?? []),
        customModuleToggle: rd?.toggles ?? '',
        id: v4(),
    };
    if (rd?.moduleNamespace) mod.namespace = rd.moduleNamespace;
    if (!withCard) return mod;
    const desc = d.description ?? char?.description ?? '';
    if (desc) mod.lorebook.push({ key: '', secondkey: '', insertorder: 0, comment: 'From Character Description', content: `@@indicator character_desc\n\n${desc}`, mode: 'constant', alwaysActive: true, selective: false });
    const first = d.first_mes ?? char?.first_mes ?? '';
    const alts = d.alternate_greetings ?? [];
    if (first || alts.length) {
        let fm = `<FM>\n${first}\n</FM>`;
        for (const a of alts) fm += `\n<FM_alt>\n${a}\n</FM_alt>`;
        mod.lorebook.push({ key: '', secondkey: '', insertorder: 0, comment: 'From First Messages', content: `@@indicator character_first_message\n\n${fm}`, mode: 'constant', alwaysActive: false, selective: false });
    }
    const phi = d.post_history_instructions ?? '';
    if (phi) mod.lorebook.push({ key: '', secondkey: '', insertorder: 0, comment: 'From Global Note Replacement', content: `@@indicator replace_global_note\n\n${phi}`, mode: 'constant', alwaysActive: true, selective: false });
    return mod;
}

/** A module's .risum bytes, with its asset files read from this server. */
async function risumWithFiles(mod, progress) {
    const bytes = [], kept = [];
    let missing = 0;
    const list = mod.assets ?? [];
    for (let i = 0; i < list.length; i++) {
        progress?.(i, list.length);
        try {
            const r = await fetch(list[i][1], { cache: 'force-cache' });
            if (!r.ok) throw new Error(String(r.status));
            bytes.push(new Uint8Array(await r.arrayBuffer()));
            kept.push([list[i][0], '', list[i][2] ?? '']);
        } catch { missing++; }
    }
    return { bytes: await writeRisum({ ...mod, assets: kept }, bytes), missing };
}

export async function exportCurrentBot() {
    const char = getCurrentSTCharacter();
    const rd = getRisuData(char);
    if (!char || !rd) { toast()?.info('Open a chat with a RisuAI bot first.'); return; }
    const c = ctx();
    const n = (rd.assets?.length ?? 0) + (rd.emotions?.length ?? 0) + (rd.ccAssets?.length ?? 0);
    const box = document.createElement('div');
    box.innerHTML = `<h3>Export “${escapeHtml(char.name)}”</h3>
<label class="checkbox_label"><input type="radio" name="risu-exp-kind" value="charx" checked><span><b>The whole bot (.charx)</b>: everything it has here, including your changes and translations: card, lorebook, regex scripts, triggers and Lua, background, variables, toggles and ${n} image${n === 1 ? '' : 's'}/file${n === 1 ? '' : 's'}. It opens in RisuAI and can be imported into SillyTavern with this extension.</span></label>
<label class="checkbox_label"><input type="radio" name="risu-exp-kind" value="module"><span><b>As a module (.risum)</b>, like RisuAI's “Convert to Module”: its lorebook, regex scripts, triggers and Lua, background, ${(rd.assets?.length ?? 0)} asset${(rd.assets?.length ?? 0) === 1 ? '' : 's'}, toggles and low-level access, to use with other bots.</span></label>
<div class="risu-exp-mod" style="display:none;margin-left:1.6em">
  <label class="checkbox_label"><input type="checkbox" class="risu-exp-card" checked><span>Also its description, first messages and post-history instructions in the file, as RisuAI's @@indicator lorebook entries (RisuAI uses them in place of the other bot's own)</span></label>
  <label class="checkbox_label"><input type="checkbox" class="risu-exp-dl" checked><span>Download the .risum file</span></label>
  <label class="checkbox_label"><input type="checkbox" class="risu-exp-add"><span>Add it to my modules here (without the description/first-message entries; switch it on for other bots, not this one: it would run its scripts twice)</span></label>
</div>
<p><small>Modules the bot uses aren't included; share them separately. Chats aren't included.</small></p>`;
    box.querySelectorAll('input[name="risu-exp-kind"]').forEach(r => r.addEventListener('change', () => { box.querySelector('.risu-exp-mod').style.display = box.querySelector('input[value="module"]').checked ? '' : 'none'; }));
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Export', cancelButton: 'Cancel' });
    if (ok !== c.POPUP_RESULT.AFFIRMATIVE) return;
    if (box.querySelector('input[value="module"]').checked) {
        await exportBotAsModule(char, rd, { withCard: box.querySelector('.risu-exp-card').checked, file: box.querySelector('.risu-exp-dl').checked, add: box.querySelector('.risu-exp-add').checked });
        return;
    }
    const t = toast()?.info('Collecting the bot…', 'Export', { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false });
    const set = (msg) => t?.find?.('.toast-message').text(msg);
    try {
        const out = await makeCharx(char, rd, (i, total) => { if (total > 1 && (i % 10 === 0 || i === total)) set(`Packing files ${i}/${total}`); });
        download(out.bytes, `${String(out.name || 'bot').replace(/[\\/:*?"<>|]/g, '_').trim() || 'bot'}.charx`);
        if (t) toast()?.clear(t);
        const mb = (out.bytes.length / 1048576).toFixed(1);
        if (out.missing.length) toast()?.warning(`Saved (${mb} MB), but ${out.missing.length} file(s) couldn't be read and were left out: ${out.missing.slice(0, 5).join(', ')}${out.missing.length > 5 ? '…' : ''}`, 'Export', { timeOut: 12000 });
        else toast()?.success(`Saved ${out.name}.charx (${mb} MB)`, 'Export');
    } catch (e) {
        if (t) toast()?.clear(t);
        toast()?.error(e?.message ?? String(e), 'Export failed');
    }
}

/** "As a module": download it as .risum, and/or add it to this extension's modules. */
export async function exportBotAsModule(char, rd, { withCard = true, file = true, add = false } = {}) {
    if (!file && !add) return;
    const mod = characterToModule(char, rd, { withCard });
    if (add) {
        // here, without the @@indicator entries: this extension would insert them as plain lorebook text
        const { importModuleObject } = await import('./importer.js');
        await importModuleObject({ ...characterToModule(char, rd, { withCard: false }), name: `${mod.name} (module)` });
    }
    if (!file) return;
    const t = toast()?.info('Collecting the module…', 'Export', { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false });
    try {
        const out = await risumWithFiles(mod, (i, total) => { if (t && i % 10 === 0) t.find?.('.toast-message').text(`Collecting assets ${i}/${total}`); });
        const name = `${String(mod.name || 'module').replace(/[\\/:*?"<>|]/g, '_').trim() || 'module'}.risum`;
        download(out.bytes, name);
        if (t) toast()?.clear(t);
        if (out.missing) toast()?.warning(`Saved ${name}, but ${out.missing} asset(s) couldn't be read and were left out.`, 'Export', { timeOut: 12000 });
        else toast()?.success(`Saved ${name}`, 'Export');
    } catch (e) {
        if (t) toast()?.clear(t);
        toast()?.error(e?.message ?? String(e), 'Export failed');
    }
}

function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
