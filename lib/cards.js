// Parsing RisuAI character files (CharX, PNG with embedded assets, JSON) into
// a normalized structure, and converting them to Risu's internal character
// shape (ported from RisuAI's characterCards.ts importCharacterCardSpec).

import { isZip, listZip, readEntry } from './zip.js';
import { isPng, readTextChunks, base64ToBytes, base64ToUtf8 } from './png.js';
import { readRisum, decryptBuffer } from './formats.js';

/**
 * @typedef {object} ParsedCard
 * @property {object} card        CCv2/CCv3 JSON
 * @property {Map<string, Uint8Array>} assets  asset key → bytes
 * @property {Uint8Array|null} image          main image (png/jpg/...)
 * @property {object|null} module             embedded module.risum (charx)
 * @property {Uint8Array[]} moduleAssets
 * @property {string} format
 */

/** @returns {Promise<ParsedCard>} */
export async function parseCharacterFile(bytes, fileName = '') {
    const lower = fileName.toLowerCase();
    if (isPng(bytes)) return parsePngCard(bytes);
    if (isZip(bytes)) return parseCharx(bytes);
    if (lower.endsWith('.json')) {
        const card = JSON.parse(new TextDecoder().decode(bytes));
        return { card: normalizeCard(card), assets: new Map(), image: null, module: null, moduleAssets: [], format: 'json' };
    }
    throw new Error('Unrecognized character file (expected .charx, .png, .jpg with CharX, or .json)');
}

export async function parseCharx(bytes) {
    const entries = listZip(bytes);
    const byName = new Map(entries.map(e => [e.name, e]));
    const cardEntry = byName.get('card.json');
    if (!cardEntry) throw new Error('CharX is missing card.json');
    const card = JSON.parse(new TextDecoder().decode(await readEntry(bytes, cardEntry)));
    if (card.spec !== 'chara_card_v3') throw new Error('CharX card.json is not a V3 card');
    const assets = new Map();
    for (const e of entries) {
        if (e.name === 'card.json' || e.name === 'module.risum' || e.name.endsWith('/')) continue;
        assets.set(e.name, await readEntry(bytes, e));
    }
    let module = null, moduleAssets = [];
    const modEntry = byName.get('module.risum');
    if (modEntry) {
        const r = await readRisum(await readEntry(bytes, modEntry));
        module = r.module;
        moduleAssets = r.assets;
    }
    // CharX-in-JPEG: the bytes before the ZIP are the cover image
    let image = null;
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
        const firstLocal = entries.length ? Math.min(...entries.map(e => e.offset)) : bytes.length;
        let end = 0;
        for (let i = 2; i < Math.min(firstLocal, bytes.length - 1); i++) {
            if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) end = i + 2;
        }
        if (end) image = bytes.subarray(0, end);
    }
    return { card, assets, image, module, moduleAssets, format: 'charx' };
}

export async function parsePngCard(bytes) {
    const texts = readTextChunks(bytes);
    let chara = '', ccv3 = '';
    const assets = new Map();
    for (const t of texts) {
        if (t.key === 'chara') chara = t.value;
        else if (t.key === 'ccv3') ccv3 = t.value;
        else if (t.key.startsWith('chara-ext-asset_')) {
            const idx = t.key.replace('chara-ext-asset_:', '').replace('chara-ext-asset_', '');
            assets.set(idx, base64ToBytes(t.value));
        }
    }
    let raw = ccv3 || chara;
    if (!raw) throw new Error('PNG has no character data');
    let card;
    if (raw.startsWith('rcc||')) {
        card = await decryptRcc(raw);
    } else {
        card = JSON.parse(base64ToUtf8(raw));
    }
    return { card: normalizeCard(card), assets, image: bytes, module: null, moduleAssets: [], format: 'png' };
}

async function decryptRcc(raw, password) {
    const parts = raw.split('||');
    if (parts[1] !== 'rccv1' || parts.length !== 5) throw new Error('Unsupported encrypted card');
    const meta = JSON.parse(base64ToUtf8(parts[4]));
    const encrypted = base64ToBytes(parts[2]);
    let pass = 'RISU_NONE';
    if (meta.usePassword) {
        pass = password ?? await (async () => {
            const c = globalThis.SillyTavern?.getContext?.();
            if (!c) throw new Error('Card is password protected');
            const r = await c.callGenericPopup('This card is password protected. Enter the password:', c.POPUP_TYPE.INPUT, '');
            if (!r) throw new Error('Password required');
            return String(r);
        })();
    }
    const dec = await decryptBuffer(encrypted, pass);
    return JSON.parse(new TextDecoder().decode(dec));
}

/** Wraps V1 cards into V2 shape so the rest of the pipeline is uniform. */
export function normalizeCard(card) {
    if (card?.spec === 'chara_card_v2' || card?.spec === 'chara_card_v3') {
        card.data ??= {};
        card.data.extensions ??= {};
        if (typeof card.data.character_version === 'number') card.data.character_version = String(card.data.character_version);
        return card;
    }
    // V1 / off-spec
    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: card.char_name ?? card.name ?? '',
            description: card.char_persona ?? card.description ?? '',
            personality: card.personality ?? '',
            scenario: card.world_scenario ?? card.scenario ?? '',
            first_mes: card.char_greeting ?? card.first_mes ?? '',
            mes_example: card.example_dialogue ?? card.mes_example ?? '',
            creator_notes: card.creator_notes ?? card.creatorcomment ?? '',
            system_prompt: '', post_history_instructions: '', alternate_greetings: [],
            tags: [], creator: '', character_version: '', extensions: {},
        },
    };
}

/* ------------------------------------------------------------------ */
/* Lorebook conversion (characterCards.ts convertCharbook)             */
/* ------------------------------------------------------------------ */
const isNullish = (v) => v === null || v === undefined;

export function convertCharbook(charbook) {
    let loresettings;
    if (!isNullish(charbook.recursive_scanning) && !isNullish(charbook.scan_depth) && !isNullish(charbook.token_budget)) {
        loresettings = {
            tokenBudget: charbook.token_budget,
            scanDepth: charbook.scan_depth,
            recursiveScanning: charbook.recursive_scanning,
            fullWordMatching: charbook?.extensions?.risu_fullWordMatching ?? false,
        };
    }
    const loreExt = charbook.extensions;
    const lorebook = [];
    for (const src of charbook.entries ?? []) {
        const book = structuredClone(src);
        let content = book.content ?? '';
        if (book.use_regex && !book.keys?.[0]?.startsWith('/')) book.use_regex = false;
        const extensions = book.extensions ?? {};
        if (extensions.useProbability && extensions.probability !== undefined && extensions.probability !== 100) {
            content = `@@probability ${extensions.probability}\n` + content;
            delete extensions.useProbability; delete extensions.probability;
        }
        if (extensions.position === 4 && typeof extensions.depth === 'number' && typeof extensions.role === 'number') {
            content = `@@depth ${extensions.depth}\n@@role ${['system', 'user', 'assistant'][extensions.role]}\n` + content;
            delete extensions.position; delete extensions.depth; delete extensions.role;
        }
        if (typeof extensions.selectiveLogic === 'number' && book.secondary_keys && book.secondary_keys.length > 0) {
            switch (extensions.selectiveLogic) {
                case 0: break;
                case 1: book.selective = false; content = `@@exclude_keys_all ${book.secondary_keys.join(',')}\n` + content; break;
                case 2: book.selective = false; for (const k of book.secondary_keys) content = `@@exclude_keys ${k}\n` + content; break;
                case 3: book.selective = false; for (const k of book.secondary_keys) content = `@@additional_keys ${k}\n` + content; break;
            }
        }
        if (typeof extensions.delay === 'number' && extensions.delay > 0) {
            content = `@@activate_only_after ${extensions.delay}\n` + content;
            delete extensions.delay;
        }
        if (extensions.match_whole_words === true) { content = '@@match_full_word\n' + content; delete extensions.match_whole_words; }
        if (extensions.match_whole_words === false) { content = '@@match_partial_word\n' + content; delete extensions.match_whole_words; }
        lorebook.push({
            key: (book.keys ?? []).join(', '),
            secondkey: book.secondary_keys?.join(', ') ?? '',
            insertorder: book.insertion_order ?? 100,
            comment: book.name ?? book.comment ?? '',
            content,
            mode: book.mode ?? 'normal',
            alwaysActive: book.constant ?? false,
            selective: book.selective ?? false,
            extentions: { ...extensions, risu_case_sensitive: book.case_sensitive },
            activationPercent: book.extensions?.risu_activationPercent,
            loreCache: book.extensions?.risu_loreCache ?? null,
            useRegex: book.use_regex ?? false,
            folder: book.folder,
            id: book.id !== undefined ? String(book.id) : undefined,
        });
    }
    return { lorebook, loresettings, loreExt };
}

/* ------------------------------------------------------------------ */
/* Asset resolution                                                    */
/* ------------------------------------------------------------------ */
/**
 * Collects every asset referenced by a card.
 * @returns {{emotions:{name,key,bytes}[], additional:{name,bytes,ext}[], cc:{type,name,ext,bytes}[], icon:Uint8Array|null, missing:string[]}}
 */
export function collectAssets(parsed) {
    const { card, assets } = parsed;
    const data = card.data ?? {};
    const risu = data.extensions?.risuai ?? {};
    const out = { emotions: [], additional: [], cc: [], icon: null, missing: [] };
    const resolve = (ref) => {
        if (typeof ref !== 'string') return null;
        if (ref.startsWith('__asset:')) return assets.get(ref.slice(8)) ?? null;
        if (ref.startsWith('embeded://') || ref.startsWith('embedded://')) return assets.get(ref.replace(/^embedd?ed:\/\//, '')) ?? null;
        if (ref.startsWith('data:')) { const b64 = ref.split(',')[1] ?? ''; return base64ToBytes(b64); }
        if (ref === 'ccdefault:') return parsed.image ?? null;
        if (/^[A-Za-z0-9+/=\s]{64,}$/.test(ref)) { try { return base64ToBytes(ref); } catch { return null; } }
        return null;
    };
    if (card.spec === 'chara_card_v2') {
        for (const [name, ref] of risu.emotions ?? []) {
            const b = resolve(ref);
            if (b) out.emotions.push({ name, bytes: b }); else out.missing.push(name);
        }
        for (const a of risu.additionalAssets ?? []) {
            const b = resolve(a[1]);
            if (b) out.additional.push({ name: a[0], bytes: b, ext: a[2] || '' }); else out.missing.push(a[0]);
        }
    }
    if (card.spec === 'chara_card_v3') {
        for (const a of data.assets ?? []) {
            const b = resolve(a.uri);
            if (!b) {
                if (a.uri && !/^https?:/.test(a.uri)) out.missing.push(a.name ?? a.uri);
                continue;
            }
            const name = a.name ?? '';
            if (a.type === 'emotion') out.emotions.push({ name, bytes: b, ext: a.ext });
            else if (a.type === 'x-risu-asset') out.additional.push({ name, bytes: b, ext: a.ext ?? 'unknown' });
            else if (a.type === 'icon' && a.name === 'main') out.icon = b;
            else out.cc.push({ type: a.type ?? 'asset', name, ext: a.ext ?? 'unknown', bytes: b });
        }
    }
    if (!out.icon) out.icon = parsed.image ?? null;
    return out;
}

/** True if a CharX/JSON card is actually an exported Risu module. */
export function isModuleCard(parsed, fileName = '') {
    return /\.module\.charx$/i.test(fileName) || !!parsed.card?.data?.extensions?.risuai?.moduleNoneImage;
}
