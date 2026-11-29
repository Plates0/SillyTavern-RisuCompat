// Importing RisuAI files into SillyTavern: characters (.charx, .png, .jpg,
// .json), modules (.risum, module .charx, module/regex/lorebook .json) and
// presets (.risup, .risupreset, preset .json).

import { rememberSpriteFolder } from './cleanup.js';
import { parseCharacterFile, collectAssets, convertCharbook, isModuleCard } from '../lib/cards.js';
import { readRisum, readRisup } from '../lib/formats.js';
import { isPng, rewritePngText, jsonToBase64 } from '../lib/png.js';
import { uploadMany, uploadSprite, sniffExt } from './assets.js';
import { EXT_KEY } from './bridge.js';
import { getSettings, saveSettings } from './settings.js';
import { v4 } from '../risu/shim.js';

const ctx = () => SillyTavern.getContext();
const toast = () => globalThis.toastr;

class Progress {
    constructor(title) { this.title = title; this.t = toast()?.info('Starting…', title, { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false }); }
    set(msg) { if (this.t) this.t.find('.toast-message').text(msg); }
    done() { if (this.t) toast()?.clear(this.t); }
}

/** Entry point: import any supported Risu file. */
export async function importRisuFile(file) {
    const name = file.name ?? 'file';
    const lower = name.toLowerCase();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (lower.endsWith('.risum')) return importModuleFile(bytes, name);
    if (lower.endsWith('.risup') || lower.endsWith('.risupreset')) return importPresetFile(bytes, name);
    if (lower.endsWith('.json')) {
        const json = JSON.parse(new TextDecoder().decode(bytes));
        const kind = classifyJson(json);
        if (kind === 'module') return importModuleObject(json.type === 'risuModule' && json.module ? json.module : json);
        if (kind === 'regex') return importModuleObject({ name: json.name || 'Imported Regex', description: 'Converted from Risu regex', regex: json.data });
        if (kind === 'lorebook') return importModuleObject({ name: json.name || 'Imported Lorebook', description: 'Converted from lorebook', lorebook: json.type === 'risu' ? json.data : convertExternalLorebook(json.entries) });
        if (kind === 'preset') return importPresetObject(json, name);
    }
    const parsed = await parseCharacterFile(bytes, name);
    if (isModuleCard(parsed, name)) return importModuleFromCard(parsed);
    return importCharacter(parsed, name);
}

function classifyJson(j) {
    if (j?.type === 'risuModule') return 'module';
    if (j?.type === 'regex' && Array.isArray(j.data)) return 'regex';
    if (j?.type === 'risu' && Array.isArray(j.data)) return 'lorebook';
    if (j?.entries && !j.spec) return 'lorebook';
    if (j?.spec === 'chara_card_v2' || j?.spec === 'chara_card_v3' || j?.char_name || j?.first_mes) return 'character';
    if (j?.promptTemplate !== undefined || j?.mainPrompt !== undefined || j?.presetVersion !== undefined) return 'preset';
    return 'character';
}

function convertExternalLorebook(entries) {
    return Object.values(entries ?? {}).map((d) => ({
        key: Array.isArray(d.key) ? d.key.join(', ') : (d.keys ?? []).join?.(', ') ?? '',
        secondkey: Array.isArray(d.keysecondary) ? d.keysecondary.join(', ') : '',
        insertorder: d.order ?? d.insertion_order ?? 100,
        comment: d.comment ?? d.name ?? '',
        content: d.content ?? '',
        mode: 'normal',
        alwaysActive: !!d.constant,
        selective: !!d.selective,
    }));
}

/* ------------------------------------------------------------------ */
/* Characters                                                           */
/* ------------------------------------------------------------------ */
async function toPng(bytes) {
    if (bytes && isPng(bytes)) return bytes;
    const canvas = document.createElement('canvas');
    if (bytes && bytes.length) {
        try {
            const bmp = await createImageBitmap(new Blob([bytes]));
            canvas.width = bmp.width; canvas.height = bmp.height;
            canvas.getContext('2d').drawImage(bmp, 0, 0);
        } catch {
            canvas.width = 400; canvas.height = 600;
        }
    } else {
        canvas.width = 400; canvas.height = 600;
        const g = canvas.getContext('2d');
        g.fillStyle = '#2b2d42'; g.fillRect(0, 0, 400, 600);
    }
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Creates a new character from a SillyTavern card object and an image, and
 * registers expression sprites from already uploaded emotion images.
 * @param {object} stCard chara_card_v2 object
 * @param {Uint8Array|null} imageBytes avatar image (any format)
 * @param {[string, string][]} emotions [name, url] pairs
 * @returns {Promise<{ avatar: string, index: number }>}
 */
export async function createCharacterCopy(stCard, imageBytes, emotions = [], onProgress) {
    const c = ctx();
    const s = getSettings();
    onProgress?.('Creating character…');
    const png = rewritePngText(await toPng(imageBytes), [{ key: 'chara', value: jsonToBase64(stCard) }]);
    const form = new FormData();
    form.append('avatar', new File([png], `${safeName(stCard.data.name)}.png`, { type: 'image/png' }));
    form.append('file_type', 'png');
    const res = await fetch('/api/characters/import', { method: 'POST', headers: c.getRequestHeaders({ omitContentType: true }), body: form });
    if (!res.ok) throw new Error(`Creating the character failed (${res.status})`);
    const j = await res.json();
    if (j.error || !j.file_name) throw new Error('SillyTavern rejected the character card');
    const avatar = `${j.file_name}.png`;
    await c.getCharacters();
    const idx = c.characters.findIndex(ch => ch.avatar === avatar);
    if (s.uploadSprites && emotions.length) {
        const charName = c.characters[idx]?.name ?? stCard.data.name;
        rememberSpriteFolder(charName);
        let n = 0;
        for (const [name, url] of emotions) {
            onProgress?.(`Registering expressions ${++n}/${emotions.length}`);
            try {
                const r = await fetch(url);
                if (!r.ok) continue;
                const bytes = new Uint8Array(await r.arrayBuffer());
                await uploadSprite(charName, spriteLabel(name), bytes, sniffExt(bytes, 'png'));
            } catch { }
        }
    }
    return { avatar, index: idx };
}

function spriteLabel(name) {
    return String(name).toLowerCase().trim().replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '') || 'neutral';
}

export async function importCharacter(parsed, fileName = '') {
    const s = getSettings();
    const c = ctx();
    const card = parsed.card;
    const data = card.data;
    const risu = data.extensions?.risuai ?? {};
    const progress = new Progress(`Importing ${data.name || fileName}`);
    try {
        const collected = collectAssets(parsed);
        // several avatar images: keep the main one too, so Portraits can switch back to it
        if (collected.icon && collected.cc.some(a => a.type === 'icon')) collected.cc.unshift({ type: 'icon', name: 'main', ext: 'png', bytes: collected.icon, main: true });
        const items = [
            ...collected.emotions.map(e => ({ name: e.name, bytes: e.bytes, ext: e.ext })),
            ...collected.additional.map(a => ({ name: a.name, bytes: a.bytes, ext: a.ext })),
            ...collected.cc.map(a => ({ name: a.name, bytes: a.bytes, ext: a.ext })),
            ...(parsed.moduleAssets ?? []).map((b, i) => ({ name: `module-${i}`, bytes: b, ext: '' })),
        ];
        const urls = await uploadMany(items, (d, t) => progress.set(`Uploading assets ${d}/${t}`));
        let k = 0;
        const emotions = collected.emotions.map(e => [e.name, urls[k++]]).filter(x => x[1]);
        const assets = collected.additional.map(a => [a.name, urls[k++], normalizeExt(a.ext, a.bytes)]).filter(x => x[1]);
        const ccAssets = collected.cc.map(a => ({ type: a.type, name: a.name, ext: a.ext, uri: urls[k++], ...(a.main ? { main: true } : {}) })).filter(x => x.uri);
        const moduleAssetUrls = (parsed.moduleAssets ?? []).map(() => urls[k++]);

        // Scripts and lorebook (CharX keeps them in module.risum)
        const md = parsed.module;
        const triggers = md?.trigger ?? risu.triggerscript ?? [];
        const regex = md?.regex ?? risu.customScripts ?? [];
        let lorebook = [], loreSettings, loreExt;
        if (data.character_book) {
            const r = convertCharbook(data.character_book);
            lorebook = r.lorebook; loreSettings = r.loresettings; loreExt = r.loreExt;
        }
        if (md?.lorebook) lorebook = md.lorebook;
        if (md?.assets && moduleAssetUrls.length) {
            md.assets.forEach((a, i) => { if (moduleAssetUrls[i]) assets.push([a[0], moduleAssetUrls[i], a[2] ?? '']); });
        }

        let lowLevelApproved = false;
        if (risu.lowLevelAccess || md?.lowLevelAccess) {
            progress.set('Waiting for confirmation…');
            lowLevelApproved = await c.callGenericPopup(
                `<h3>${escapeHtml(data.name)} requests low-level access</h3><p>Its scripts want to make network requests, call the AI model directly, and generate images. Only allow this for bots you trust.</p>`,
                c.POPUP_TYPE.CONFIRM, '', { okButton: 'Allow', cancelButton: 'Deny' }) === c.POPUP_RESULT.AFFIRMATIVE;
        }

        const rd = {
            version: 1,
            importedFrom: parsed.format,
            importedAt: Date.now(),
            emotions, assets, ccAssets,
            regex, triggers, lorebook, loreSettings, loreExt,
            lorePlus: risu.lorePlus ?? false,
            lowLevelAccess: !!(risu.lowLevelAccess || md?.lowLevelAccess),
            lowLevelAccessApproved: lowLevelApproved,
            defaultVariables: risu.defaultVariables ?? '',
            backgroundHTML: risu.backgroundHTML ?? md?.backgroundEmbedding ?? '',
            toggles: risu.toggles ?? md?.customModuleToggle ?? '',
            viewScreen: risu.viewScreen ?? 'none',
            utilityBot: risu.utilityBot ?? false,
            additionalText: risu.additionalText ?? '',
            moduleNamespace: risu.moduleNamespace,
            license: risu.license,
            hideChatIcon: risu.hideChatIcon ?? false,
            prebuiltAssetCommand: risu.prebuiltAssetCommand ?? '',
            prebuiltAssetExclude: risu.prebuiltAssetExclude ?? [],
            prebuiltAssetStyle: risu.prebuiltAssetStyle ?? '',
            largePortrait: risu.largePortrait,
            inlayViewScreen: risu.inlayViewScreen ?? false,
            sdData: risu.sdData,
            modules: [],
        };

        // SillyTavern card
        const ext = structuredClone(data.extensions ?? {});
        delete ext.risuai;
        ext[EXT_KEY] = rd;
        const stData = {
            name: data.name ?? 'Unnamed',
            description: data.description ?? '',
            personality: data.personality ?? '',
            scenario: data.scenario ?? '',
            first_mes: data.first_mes ?? '',
            mes_example: data.mes_example ?? '',
            creator_notes: data.creator_notes ?? '',
            system_prompt: data.system_prompt ?? '',
            post_history_instructions: data.post_history_instructions ?? '',
            alternate_greetings: data.alternate_greetings ?? [],
            tags: data.tags ?? [],
            creator: data.creator ?? '',
            character_version: data.character_version ?? '',
            extensions: ext,
        };
        if (data.nickname) stData.nickname = data.nickname;
        if (data.group_only_greetings) stData.group_only_greetings = data.group_only_greetings;
        if (!s.lorebookEngine && data.character_book) stData.character_book = data.character_book;
        const stCard = { spec: 'chara_card_v2', spec_version: '2.0', data: stData };
        Object.assign(stCard, { name: stData.name, description: stData.description, personality: stData.personality, scenario: stData.scenario, first_mes: stData.first_mes, mes_example: stData.mes_example });

        progress.set('Creating character…');
        const png = rewritePngText(await toPng(collected.icon), [{ key: 'chara', value: jsonToBase64(stCard) }]);
        const form = new FormData();
        form.append('avatar', new File([png], `${safeName(stData.name)}.png`, { type: 'image/png' }));
        form.append('file_type', 'png');
        const res = await fetch('/api/characters/import', { method: 'POST', headers: c.getRequestHeaders({ omitContentType: true }), body: form });
        if (!res.ok) throw new Error(`Import failed (${res.status})`);
        const j = await res.json();
        if (j.error || !j.file_name) throw new Error('SillyTavern rejected the character card');
        const avatar = `${j.file_name}.png`;
        await c.getCharacters();
        const idx = c.characters.findIndex(ch => ch.avatar === avatar);

        // Expression sprites for SillyTavern's Character Expressions extension
        if (s.uploadSprites && collected.emotions.length) {
            const charName = c.characters[idx]?.name ?? stData.name;
            rememberSpriteFolder(charName);
            let n = 0;
            for (const e of collected.emotions) {
                progress.set(`Registering expressions ${++n}/${collected.emotions.length}`);
                try { await uploadSprite(charName, spriteLabel(e.name), e.bytes, sniffExt(e.bytes, 'png')); } catch { }
            }
        }

        progress.done();
        const parts = [];
        if (assets.length) parts.push(`${assets.length} assets`);
        if (emotions.length) parts.push(`${emotions.length} emotions`);
        if (lorebook.length) parts.push(`${lorebook.length} lorebook entries`);
        if (regex.length) parts.push(`${regex.length} regex scripts`);
        if (triggers.length) parts.push(`${triggers.length} triggers`);
        if (collected.missing.length) parts.push(`${collected.missing.length} missing assets`);
        toast()?.success(`${stData.name} imported${parts.length ? ': ' + parts.join(', ') : ''}`, 'RisuAI');
        const failed = urls.filter(u => !u).length;
        if (failed) toast()?.warning(`${failed} of ${urls.length} assets could not be uploaded. Check the browser console for details, then re-import.`, 'RisuAI', { timeOut: 0, extendedTimeOut: 0 });
        if (idx >= 0) {
            const go = await c.callGenericPopup(`<h3>${escapeHtml(stData.name)} imported</h3><p>Open a chat with this character now?</p>`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Open', cancelButton: 'Later' });
            if (go === c.POPUP_RESULT.AFFIRMATIVE) await c.selectCharacterById(idx);
        }
        return { avatar, index: idx };
    } catch (e) {
        progress.done();
        throw e;
    }
}

function normalizeExt(ext, bytes) {
    const e = String(ext ?? '').toLowerCase();
    if (!e || e === 'unknown') return sniffExt(bytes, 'png');
    return e === 'jpeg' ? 'jpg' : e;
}

function safeName(n) { return String(n).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 100) || 'character'; }
function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

/* ------------------------------------------------------------------ */
/* Modules                                                              */
/* ------------------------------------------------------------------ */
async function importModuleFile(bytes) {
    const { module, assets } = await readRisum(bytes);
    const progress = new Progress(`Importing module ${module.name ?? ''}`);
    try {
        const urls = await uploadMany(assets.map((b, i) => ({ name: module.assets?.[i]?.[0] ?? String(i), bytes: b, ext: module.assets?.[i]?.[2] })),
            (d, t) => progress.set(`Uploading assets ${d}/${t}`));
        module.assets = (module.assets ?? []).map((a, i) => [a[0], urls[i] ?? '', a[2] ?? '']).filter(a => a[1]);
        progress.done();
        return importModuleObject(module);
    } catch (e) { progress.done(); throw e; }
}

async function importModuleFromCard(parsed) {
    const collected = collectAssets(parsed);
    const urls = await uploadMany(collected.additional.map(a => ({ name: a.name, bytes: a.bytes, ext: a.ext })));
    const data = parsed.card.data;
    const risu = data.extensions?.risuai ?? {};
    let lorebook = parsed.module?.lorebook;
    if (!lorebook && data.character_book) lorebook = convertCharbook(data.character_book).lorebook;
    return importModuleObject({
        name: data.name,
        description: data.creator_notes ?? '',
        lorebook: lorebook ?? [],
        regex: parsed.module?.regex ?? risu.customScripts ?? [],
        trigger: parsed.module?.trigger ?? risu.triggerscript ?? [],
        lowLevelAccess: risu.lowLevelAccess ?? false,
        hideIcon: risu.hideChatIcon ?? false,
        backgroundEmbedding: risu.backgroundHTML ?? '',
        assets: collected.additional.map((a, i) => [a.name, urls[i], a.ext]).filter(a => a[1]),
        namespace: risu.moduleNamespace,
        customModuleToggle: risu.toggles ?? '',
    });
}

export async function importModuleObject(module) {
    const c = ctx();
    const s = getSettings();
    module = { ...module };
    module.id = v4();
    delete module.mcp;
    module.name ||= 'Imported Module';
    if (module.lowLevelAccess) {
        const ok = await c.callGenericPopup(`<h3>Module “${escapeHtml(module.name)}” requests low-level access</h3><p>Allow its scripts to make network requests and call the AI model directly?</p>`,
            c.POPUP_TYPE.CONFIRM, '', { okButton: 'Allow', cancelButton: 'Deny' });
        module.lowLevelAccess = ok === c.POPUP_RESULT.AFFIRMATIVE;
    }
    s.modules.push(module);
    saveSettings();
    const where = await c.callGenericPopup(
        `<h3>Module “${escapeHtml(module.name)}” imported</h3><p>Where should it be active? You can change this later in the RisuAI Compatibility panel.</p>`,
        c.POPUP_TYPE.TEXT, '', { okButton: 'All chats', cancelButton: 'Not yet', customButtons: c.characterId !== undefined ? [{ text: 'This character', result: 2 }] : [] });
    if (where === c.POPUP_RESULT.AFFIRMATIVE) {
        s.enabledModules.push(module.id);
        saveSettings();
    } else if (where === 2) {
        const { enableModuleForCharacter } = await import('./ui.js');
        await enableModuleForCharacter(module.id, true);
    }
    globalThis.dispatchEvent(new CustomEvent('risu-compat-modules-changed'));
    toast()?.success(`Module “${module.name}” imported`, 'RisuAI');
    return module;
}

/* ------------------------------------------------------------------ */
/* Presets                                                              */
/* ------------------------------------------------------------------ */
async function importPresetFile(bytes, name) {
    const preset = await readRisup(bytes, name.toLowerCase());
    return importPresetObject(preset, name);
}

const MARKERS = {
    persona: ['personaDescription'],
    description: ['charDescription', 'charPersonality', 'scenario'],
    lorebook: ['worldInfoBefore', 'worldInfoAfter'],
};

/** Converts a Risu bot preset to a SillyTavern Chat Completion preset. */
export function convertRisuPreset(p) {
    const prompts = [];
    const order = [];
    const addCustom = (name, content, role = 'system') => {
        const identifier = 'risu_' + Math.random().toString(36).slice(2, 10);
        prompts.push({ identifier, name, role, content, system_prompt: false, marker: false, injection_position: 0, injection_depth: 4, forbid_overrides: false });
        order.push({ identifier, enabled: true });
    };
    const addMarker = (id) => { if (!order.some(o => o.identifier === id)) order.push({ identifier: id, enabled: true }); };
    const roleOf = (r) => (r === 'bot' ? 'assistant' : r === 'user' ? 'user' : 'system');
    // RisuAI's "Global Note" slot is what a character's global note replaces;
    // SillyTavern's equivalent is the Post-History Instructions ('jailbreak') prompt.
    let phiSet = false;
    const addPhi = (content, role = 'system', name = 'Post-History Instructions (RisuAI Global Note)') => {
        if (phiSet) { addCustom(name, content, role); return; }
        prompts.push({ identifier: 'jailbreak', name, role, content: content ?? '', system_prompt: true, forbid_overrides: false });
        order.push({ identifier: 'jailbreak', enabled: true });
        phiSet = true;
    };
    let mainSet = false;
    if (Array.isArray(p.promptTemplate) && p.promptTemplate.length) {
        p.promptTemplate.forEach((it, i) => {
            switch (it.type) {
                case 'plain': case 'jailbreak': case 'cot': {
                    if (it.type2 === 'main' && !mainSet) {
                        prompts.push({ identifier: 'main', name: it.name || 'Main Prompt', role: roleOf(it.role), content: it.text ?? '', system_prompt: true });
                        order.push({ identifier: 'main', enabled: true });
                        mainSet = true;
                    } else if (it.type2 === 'globalNote') {
                        addPhi(it.text ?? '', roleOf(it.role), it.name || undefined);
                    } else {
                        addCustom(it.name || `${it.type} ${i + 1}`, it.text ?? '', roleOf(it.role));
                    }
                    break;
                }
                case 'chatML': addCustom(it.name || `ChatML ${i + 1}`, it.text ?? ''); break;
                case 'persona': case 'description': case 'lorebook':
                    MARKERS[it.type].forEach(addMarker);
                    break;
                case 'chat':
                    addMarker('dialogueExamples');
                    addMarker('chatHistory');
                    break;
                case 'authornote': case 'memory': case 'postEverything': case 'cache':
                    break;
            }
        });
        if (!order.some(o => o.identifier === 'chatHistory')) { addMarker('dialogueExamples'); addMarker('chatHistory'); }
        // RisuAI templates without a Global Note item: SillyTavern still needs
        // the slot, or character post-history instructions are never sent.
        if (!phiSet) addPhi('');
    } else {
        const fo = p.formatingOrder ?? ['main', 'description', 'personaPrompt', 'chats', 'lastChat', 'jailbreak', 'lorebook', 'globalNote', 'authorNote'];
        for (const f of fo) {
            if (f === 'main') { prompts.push({ identifier: 'main', name: 'Main Prompt', role: 'system', content: p.mainPrompt ?? '', system_prompt: true }); order.push({ identifier: 'main', enabled: true }); }
            else if (f === 'description') MARKERS.description.forEach(addMarker);
            else if (f === 'personaPrompt') MARKERS.persona.forEach(addMarker);
            else if (f === 'lorebook') MARKERS.lorebook.forEach(addMarker);
            else if (f === 'chats') { addMarker('dialogueExamples'); addMarker('chatHistory'); }
            else if (f === 'jailbreak' && p.jailbreak) { addCustom('Jailbreak', p.jailbreak); order.at(-1).enabled = !!p.jailbreakToggle; }
            else if (f === 'globalNote') addPhi(p.globalNote ?? '');
        }
        if (!phiSet) addPhi('');
    }
    const pct = (v, d) => (typeof v === 'number' ? v / 100 : d);
    return {
        temperature: pct(p.temperature, 0.8),
        frequency_penalty: pct(p.frequencyPenalty, 0),
        presence_penalty: pct(p.PresensePenalty, 0),
        top_p: p.top_p ?? 1,
        top_k: p.top_k ?? 0,
        openai_max_context: p.maxContext ?? 8192,
        openai_max_tokens: p.maxResponse ?? 500,
        assistant_prefill: p.promptSettings?.assistantPrefill ?? '',
        names_behavior: p.promptSettings?.sendName ? 1 : 0,
        prompts,
        prompt_order: [{ character_id: 100001, order }],
        stream_openai: true,
    };
}

export async function importPresetObject(p, fileName = '') {
    const c = ctx();
    const name = (p.name || fileName.replace(/\.(risup|risupreset|json)$/i, '') || 'Risu Preset').trim();
    const st = convertRisuPreset(p);
    await c.getPresetManager('openai').savePreset(name, st);
    // Preset-level regex, toggles and default variables become a module.
    if ((p.regex?.length) || p.customPromptTemplateToggle || p.templateDefaultVariables) {
        const s = getSettings();
        if (p.templateDefaultVariables) {
            s.templateDefaultVariables = [s.templateDefaultVariables, p.templateDefaultVariables].filter(Boolean).join('\n');
        }
        await importModuleObject({ name: `Preset: ${name}`, description: 'Regex and toggles from a RisuAI preset', regex: p.regex ?? [], customModuleToggle: p.customPromptTemplateToggle ?? '' });
    }
    toast()?.success(`Preset “${name}” added to Chat Completion presets`, 'RisuAI');
    return name;
}
