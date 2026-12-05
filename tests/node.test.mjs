// Node tests for the RisuAI Compatibility extension (formats + Risu runtime).
import './mock-st.mjs';
import { stChat, meta, characters, calls, ctx } from './mock-st.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const EXT = new URL('../', import.meta.url);
const formats = await import(new URL('lib/formats.js', EXT));
const zip = await import(new URL('lib/zip.js', EXT));
const png = await import(new URL('lib/png.js', EXT));
const cards = await import(new URL('lib/cards.js', EXT));
await formats.initRPack(new Uint8Array(fs.readFileSync(new URL('lib/rpack_map.bin', EXT))));

const enc = new TextEncoder();

test('rpack round trip', async () => {
    const data = enc.encode('hello risu ✓');
    const e = await formats.encodeRPack(data);
    assert.notDeepEqual(e, data);
    assert.deepEqual(await formats.decodeRPack(e), data);
});

test('msgpack round trip', () => {
    const v = { a: 1, b: 'x'.repeat(40), c: [true, false, null, -5, 3.5, 70000], d: { nested: 'yes' }, bin: new Uint8Array([1, 2, 3]) };
    const out = formats.decodeMsgpack(formats.encodeMsgpack(v));
    assert.equal(out.a, 1); assert.equal(out.b, v.b); assert.deepEqual(out.c, v.c);
    assert.equal(out.d.nested, 'yes'); assert.deepEqual([...out.bin], [1, 2, 3]);
});

test('risum read/write', async () => {
    const module = { name: 'Test Mod', description: 'd', id: 'x', lorebook: [{ key: 'a', content: 'lore' }], regex: [], trigger: [], assets: [['bg', '', 'png']] };
    const buf = await formats.writeRisum(module, [new Uint8Array([9, 8, 7])]);
    const r = await formats.readRisum(buf);
    assert.equal(r.module.name, 'Test Mod');
    assert.deepEqual([...r.assets[0]], [9, 8, 7]);
});

test('risup preset decode (rpack → gzip → msgpack → AES-GCM)', async () => {
    const preset = { name: 'My Preset', temperature: 70, mainPrompt: 'Be {{char}}.', promptTemplate: [{ type: 'plain', type2: 'main', text: 'MAIN', role: 'system' }, { type: 'description' }, { type: 'chat', rangeStart: 0, rangeEnd: 'end' }, { type: 'jailbreak', type2: 'normal', text: 'JB', role: 'system' }], regex: [{ in: 'a', out: 'b', type: 'editdisplay' }] };
    const inner = await formats.encryptBuffer(formats.encodeMsgpack(preset), 'risupreset');
    const outer = formats.encodeMsgpack({ presetVersion: 2, type: 'preset', preset: inner });
    const file = await formats.encodeRPack(await formats.gzip(outer));
    const back = await formats.readRisup(file, 'x.risup');
    assert.equal(back.name, 'My Preset');
    assert.equal(back.promptTemplate[0].text, 'MAIN');
    const { convertRisuPreset } = await import(new URL('st/importer.js', EXT));
    const st = convertRisuPreset(back);
    assert.equal(st.temperature, 0.7);
    const ids = st.prompt_order[0].order.map(o => o.identifier);
    assert.equal(ids[0], 'main');
    assert.ok(ids.includes('charDescription') && ids.includes('chatHistory'));
    assert.ok(st.prompts.some(p => p.content === 'JB'));
});

function tinyPng() {
    // 1x1 transparent PNG
    return new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
}

test('zip store + read, also with JPEG prepended', async () => {
    const files = [['card.json', enc.encode('{"spec":"chara_card_v3","data":{}}')], ['assets/a.png', tinyPng()]];
    const z = zip.zipStore(files);
    const m = await zip.unzip(z);
    assert.equal(new TextDecoder().decode(m.get('card.json')), '{"spec":"chara_card_v3","data":{}}');
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    const both = new Uint8Array(jpg.length + z.length); both.set(jpg); both.set(z, jpg.length);
    const m2 = await zip.unzip(both);
    assert.deepEqual([...m2.get('assets/a.png')], [...tinyPng()]);
});

test('png text chunks and v2 risu assets', async () => {
    const card = { spec: 'chara_card_v2', data: { name: 'Pngy', description: 'd', first_mes: 'hi', extensions: { risuai: { emotions: [['happy', '__asset:0']], additionalAssets: [['bg1', '__asset:1', 'png']], customScripts: [{ in: 'x', out: 'y', type: 'editdisplay' }] } } } };
    const withText = png.rewritePngText(tinyPng(), [
        { key: 'chara', value: png.jsonToBase64(card) },
        { key: 'chara-ext-asset_:0', value: png.bytesToBase64(tinyPng()) },
        { key: 'chara-ext-asset_:1', value: png.bytesToBase64(new Uint8Array([1, 2, 3, 4])) },
    ]);
    const parsed = await cards.parseCharacterFile(withText, 'x.png');
    assert.equal(parsed.card.data.name, 'Pngy');
    const col = cards.collectAssets(parsed);
    assert.equal(col.emotions.length, 1);
    assert.equal(col.additional[0].name, 'bg1');
    assert.deepEqual([...col.additional[0].bytes], [1, 2, 3, 4]);
    // re-reading after rewrite keeps a valid png
    assert.ok(png.readChunks(withText).some(c => c.type === 'IEND'));
});

test('charx with module.risum and embeded:// assets', async () => {
    const card = {
        spec: 'chara_card_v3', spec_version: '3.0',
        data: {
            name: 'Charxy', description: 'desc', first_mes: 'Hello {{user}}', extensions: { risuai: { backgroundHTML: '<style>.x{}</style>', defaultVariables: 'hp=10' } },
            assets: [
                { type: 'icon', uri: 'embeded://assets/icon/image/main.png', name: 'main', ext: 'png' },
                { type: 'emotion', uri: 'embeded://assets/emotion/image/sad.png', name: 'sad', ext: 'png' },
                { type: 'x-risu-asset', uri: 'embeded://assets/other/image/map.png', name: 'map', ext: 'png' },
            ],
            character_book: { entries: [{ keys: ['castle'], content: 'A big castle', insertion_order: 10, extensions: { position: 4, depth: 2, role: 0 } }] },
        },
    };
    const mod = await formats.writeRisum({ name: 'm', trigger: [{ comment: 't', type: 'output', conditions: [], effect: [{ type: 'setvar', var: 'x', value: '1', operator: '=' }] }], regex: [{ in: 'foo', out: 'bar', type: 'editoutput' }] }, []);
    const z = zip.zipStore([
        ['card.json', enc.encode(JSON.stringify(card))],
        ['module.risum', mod],
        ['assets/icon/image/main.png', tinyPng()],
        ['assets/emotion/image/sad.png', tinyPng()],
        ['assets/other/image/map.png', new Uint8Array([5, 5])],
    ]);
    const parsed = await cards.parseCharacterFile(z, 'c.charx');
    assert.equal(parsed.module.trigger.length, 1);
    const col = cards.collectAssets(parsed);
    assert.ok(col.icon);
    assert.equal(col.emotions[0].name, 'sad');
    assert.equal(col.additional[0].name, 'map');
    const lore = cards.convertCharbook(card.data.character_book);
    assert.match(lore.lorebook[0].content, /^@@depth 2\n@@role system\nA big castle/);
});

/* ------------------------------------------------------------------ */
/* Risu runtime on top of the virtual database                         */
/* ------------------------------------------------------------------ */
const bridge = await import(new URL('st/bridge.js', EXT));
const parser = await import(new URL('risu/parser.js', EXT));
const scripts = await import(new URL('risu/scripts.js', EXT));
const triggers = await import(new URL('risu/triggers.js', EXT));
const lorebook = await import(new URL('risu/lorebook.js', EXT));
const shim = await import(new URL('risu/shim.js', EXT));

/** Fake model reply in the translator's marker format. */
async function markedReply(user, fn) {
    const core = await import(new URL('lib/translate-core.js', EXT));
    const texts = [...core.parseMarked(user.slice(user.indexOf('=====['))).items.values()];
    return core.formatMarked(texts.map(fn));
}
async function proofReply(user, pick) {
    const core = await import(new URL('lib/translate-core.js', EXT));
    const obj = JSON.parse(user.slice(user.indexOf('{')));
    let out = '';
    for (const [k, v] of Object.entries(obj)) { const r = pick(v); if (r) out += `=====[${k}]=====\nISSUES: ${r.issues}\nFIX:\n${r.fix}\n`; }
    return out + '=====[END]=====';
}

function setupCharacter(rd, chat) {
    characters.length = 0;
    characters.push({
        name: 'Aria', avatar: 'Aria.png', description: 'Aria is a knight.', first_mes: 'Greetings, {{user}}.', personality: '', scenario: '', mes_example: '',
        data: { alternate_greetings: ['Alt hello'], extensions: { risu_st: { importedFrom: 'charx', ...rd } } },
    });
    stChat.length = 0;
    stChat.push({ name: 'Aria', is_user: false, mes: 'Greetings, {{user}}.', swipe_id: 0, swipes: ['Greetings, {{user}}.', 'Alt hello'], extra: {} });
    for (const m of chat) stChat.push({ name: m.u ? 'Tester' : 'Aria', is_user: !!m.u, mes: m.t, extra: {} });
    for (const k of Object.keys(meta)) delete meta[k];
    meta.variables = {};
    calls.length = 0;
    bridge.markDirty();
    return bridge.sync(true);
}

test('CBS basics', () => {
    setupCharacter({ defaultVariables: 'hp=10\nname=Aria' }, [{ u: 1, t: 'hello there' }, { t: 'Hi! I am Aria.' }]);
    const p = (s, o = {}) => parser.risuChatParser(s, { chara: shim.getCurrentCharacter(), ...o });
    assert.equal(p('{{char}} & {{user}}'), 'Aria & Tester');
    assert.equal(p('{{getvar::hp}}'), '10');
    assert.equal(p('{{calc::2+3*4}}'), '14');
    assert.equal(p('{{? 10/4}}'), '2.5');
    assert.equal(p('{{#if 1}}yes{{/if}}{{#if 0}}no{{/if}}'), 'yes');
    assert.equal(p('{{#when::{{getvar::hp}}::is::10}}ten{{:else}}other{{/when}}'), 'ten');
    assert.equal(p('{{arraylength::["a","b","c"]}}'), '3');
    assert.equal(p('{{lastmessage}}'), 'Hi! I am Aria.');
    assert.equal(p('{{lastusermessage}}', { chatID: 1 }), 'hello there');
    assert.equal(p('{{upper::abc}}'), 'ABC');
    assert.equal(p('{{replace::banana::a::o}}'), 'bonono');
    assert.equal(p('<user> meets <char>'), 'Tester meets Aria');
    // setvar only runs with runVar
    p('{{setvar::mood::happy}}', { runVar: true });
    assert.equal(p('{{getvar::mood}}'), 'happy');
});

test('regex scripts: editdisplay, @@move_top, <cbs> flag, ordering', async () => {
    setupCharacter({
        regex: [
            { comment: 'status', in: '\\[HP:(\\d+)\\]', out: '<div class="hp">$1 / {{getvar::hp}}</div>', type: 'editdisplay', ableFlag: false },
            { comment: 'move', in: '<note>(.*?)</note>', out: '@@move_top [$1]', type: 'editdisplay' },
            { comment: 'second', in: 'apple', out: 'pear', type: 'editdisplay', ableFlag: true, flag: 'g<order 5>' },
            { comment: 'first', in: 'pear', out: 'plum', type: 'editdisplay', ableFlag: true, flag: 'g<order 1>' },
            { comment: 'out', in: 'foo', out: 'bar', type: 'editoutput' },
        ], defaultVariables: 'hp=20',
    }, [{ t: 'x' }]);
    const char = shim.getCurrentCharacter();
    const r = await scripts.processScriptFull(char, 'Hit! [HP:7] apple <note>N</note>', 'editdisplay', 0);
    assert.match(r.data, /^\[N\]\n/);
    assert.match(r.data, /<div class="hp">7 \/ 20<\/div>/);
    assert.match(r.data, /plum/);
    const o = await scripts.processScriptFull(char, 'foo foo', 'editoutput', 0);
    assert.equal(o.data, 'bar bar');
});

test('speed shortcuts keep CBS + regex output identical', async () => {
    setupCharacter({
        regex: [
            { in: 'zzz-no-match', out: 'never', type: 'editdisplay' },
            { in: '\\[X\\]', out: '<b>{{getvar::hp}}</b>', type: 'editdisplay' },
            { in: 'also-no-match', out: 'never', type: 'editdisplay' },
            { in: 'tail', out: '{{setvar::seen::1}}{{getvar::seen}}', type: 'editdisplay' },
        ], defaultVariables: 'hp=3',
    }, [{ t: 'x' }]);
    const char = shim.getCurrentCharacter();
    const p = (s) => parser.risuChatParser(s, { chara: char });
    // text with nothing for the parser is returned as-is (fast path)
    const css = '.a { color: red } .b{ x: y } #c } { # }';
    assert.equal(p(css), css);
    // <user>/<char> and {# still go through the parser
    assert.equal(p('<USER> and <char>'), 'Tester and Aria');
    // leftover unknown {{...}} (a CBS fixed point) stays, and later scripts still
    // apply; expected value is what the code produced before the shortcuts
    const r = await scripts.processScriptFull(char, '{{notarealmacro}} [X] tail', 'editdisplay', 0);
    assert.equal(r.data, '{{notarealmacro}} <b>3</b>\n {{setvar::seen::1}}null');
});

test('trigger V1 + V2 change variables and chat; commit writes back to ST', async () => {
    const t = [
        { comment: 'count', type: 'output', conditions: [], effect: [{ type: 'setvar', var: 'turns', value: '1', operator: '+=' }] },
        {
            comment: 'v2', type: 'output', conditions: [], effect: [
                { type: 'v2Header', code: '', indent: 0 },
                { type: 'v2SetVar', operator: '=', var: 'flag', value: 'on', valueType: 'value', indent: 0 },
                { type: 'v2If', condition: '=', targetType: 'value', target: 'on', source: 'flag', indent: 0 },
                { type: 'v2SetVar', operator: '=', var: 'branch', value: 'taken', valueType: 'value', indent: 1 },
                { type: 'v2EndIndent', endOfLoop: false, indent: 1 },
                { type: 'v2ModifyChat', indexType: 'value', index: '1', valueType: 'value', value: 'EDITED BY TRIGGER', indent: 0 },
            ],
        },
    ];
    setupCharacter({ triggers: t }, [{ u: 1, t: 'hi' }, { t: 'original reply' }]);
    const char = shim.getCurrentCharacter();
    const r = await triggers.runTrigger(char, 'output', { chat: char.chats[0] });
    shim.setCurrentChat(r.chat);
    const res = await bridge.commit({ render: true });
    assert.equal(meta.variables.turns, '1');
    assert.equal(meta.variables.flag, 'on');
    assert.equal(meta.variables.branch, 'taken');
    assert.equal(stChat.at(-1).mes, 'EDITED BY TRIGGER');
    assert.deepEqual(res.changedIndexes, [2]);
    assert.ok(calls.includes('saveChat'));
    // second run increments
    bridge.markDirty();
    const db = bridge.sync(true);
    const r2 = await triggers.runTrigger(db.characters[0], 'output', { chat: db.characters[0].chats[0] });
    shim.setCurrentChat(r2.chat);
    await bridge.commit();
    assert.equal(meta.variables.turns, '2');
});

test('trigger cutchat is structural and rebuilds ST chat preserving greeting', async () => {
    const t = [{ comment: 'cut', type: 'manual', conditions: [], effect: [{ type: 'cutchat', start: '0', end: '1' }] }];
    setupCharacter({ triggers: t }, [{ u: 1, t: 'one' }, { t: 'two' }, { u: 1, t: 'three' }]);
    const char = shim.getCurrentCharacter();
    const r = await triggers.runTrigger(char, 'manual', { chat: char.chats[0], manualName: 'cut' });
    shim.setCurrentChat(r.chat);
    const res = await bridge.commit();
    assert.equal(res.chatChanged, true);
    assert.deepEqual(stChat.map(m => m.mes), ['Greetings, {{user}}.', 'one']);
    assert.ok(calls.includes('reloadChat'));
});

test('variables set through SillyTavern are visible to Risu', () => {
    setupCharacter({}, [{ t: 'x' }]);
    meta.variables.gold = '55';
    bridge.markDirty();
    bridge.sync(true);
    assert.equal(parser.risuChatParser('{{getvar::gold}}', {}), '55');
});

test('lorebook engine with decorators', async () => {
    const lore = [
        { key: 'castle', secondkey: '', insertorder: 10, comment: 'Castle', content: 'The castle is old.', mode: 'normal', alwaysActive: false, selective: false },
        { key: '', secondkey: '', insertorder: 5, comment: 'Rule', content: '@@depth 2\n@@role user\nAlways rhyme.', mode: 'normal', alwaysActive: true, selective: false },
        { key: 'dragon', secondkey: '', insertorder: 1, comment: 'Dragon', content: 'Dragons fly.', mode: 'normal', alwaysActive: false, selective: false },
    ];
    setupCharacter({ lorebook: lore }, [{ u: 1, t: 'Tell me about the castle' }]);
    const res = await lorebook.loadLoreBookV3Prompt();
    const prompts = res.actives.map(a => a.prompt);
    assert.ok(prompts.some(p => p.includes('The castle is old.')));
    assert.ok(!prompts.some(p => p.includes('Dragons fly.')));
    const rule = res.actives.find(a => a.prompt.includes('rhyme'));
    assert.equal(rule.pos, 'depth'); assert.equal(rule.depth, 2); assert.equal(rule.role, 'user');
});

test('lorebook inspector: why each entry activated, recursion parents, budget', async () => {
    const lv = await import(new URL('st/loreview.js', EXT));
    const lore = [
        { key: 'castle', secondkey: '', insertorder: 10, comment: 'Castle', content: 'The castle has a moat and a dragon.', mode: 'normal', alwaysActive: false, selective: false },
        { key: 'dragon', secondkey: '', insertorder: 5, comment: 'Dragon', content: 'Dragons hoard gold.', mode: 'normal', alwaysActive: false, selective: false },
        { key: 'gold', secondkey: '', insertorder: 4, comment: 'Gold', content: 'Gold ' + 'is shiny. '.repeat(400), mode: 'normal', alwaysActive: false, selective: false },
        { key: '', secondkey: '', insertorder: 1, comment: 'Rule', content: 'Always rhyme.', mode: 'normal', alwaysActive: true, selective: false },
    ];
    setupCharacter({ lorebook: lore }, [{ u: 1, t: 'Hello' }, { t: 'Hi' }, { u: 1, t: 'Tell me about the castle' }]);
    const res = await lorebook.loadLoreBookV3Prompt();
    const r = lv.buildLoreReport(res, 1);
    const by = Object.fromEntries(r.entries.map(e => [e.name, e]));
    assert.deepEqual(by.Castle.matches, [{ key: 'castle', kind: 'message', mesId: 3, role: 'user' }]);
    assert.deepEqual(by.Dragon.matches, [{ key: 'dragon', kind: 'lore', parent: 'Castle' }]);
    assert.equal(by.Gold.matches[0].parent, 'Dragon');
    assert.equal(by.Gold.state, 'budget'); // ~1000 tokens, over the 800 budget
    {   // extension setting 0 = no limit (when the bot sets no budget of its own)
        const settings = await import(new URL('st/settings.js', EXT));
        settings.getSettings().loreBookToken = 0;
        bridge.sync(true);
        const r0 = lv.buildLoreReport(await lorebook.loadLoreBookV3Prompt(), 1);
        assert.equal(r0.entries.find(e => e.name === 'Gold').state, 'injected');
        assert.match(lv.renderLoreReport(r0), /\(no limit\) tokens/);
        settings.getSettings().loreBookToken = 800;
        bridge.sync(true);
    }
    assert.equal(by.Rule.always, true);
    assert.equal(by.Castle.state, 'injected');
    const html = lv.renderLoreReport(r);
    // recursion children are nested under their parent
    assert.match(html, /Castle[\s\S]*<ul class="risu-lore-tree">[\s\S]*Dragon[\s\S]*<ul class="risu-lore-tree">[\s\S]*Gold/);
    assert.match(html, /over token budget/);
    // attached to the reply and survives JSON (chat file) round trip
    const msg = { mes: 'x', extra: {}, swipe_id: 0, swipe_info: [{ extra: {} }] };
    lv.setLastLoreReport(r);
    assert.ok(lv.attachLoreReport(msg));
    assert.equal(JSON.parse(JSON.stringify(msg)).extra.risu_lore.entries.length, 4);
    assert.ok(msg.swipe_info[0].extra.risu_lore);
    {   // full entry text and what was sent (macros run)
        const castle = res.actives.find(a => a.source === 'Castle');
        const resolved = new Map([[castle, 'The castle has a moat and a dragon. Rolled: 4']]);
        const r2 = lv.buildLoreReport(res, 1, resolved);
        const c2 = r2.entries.find(e => e.name === 'Castle');
        assert.equal(c2.fullText, 'The castle has a moat and a dragon.');
        assert.equal(c2.sentText, 'The castle has a moat and a dragon. Rolled: 4');
        const h2 = lv.renderLoreReport(r2);
        assert.match(h2, /Entry text \(as written\)[\s\S]*Sent to the AI[\s\S]*Rolled: 4/);
        assert.match(h2, /Not sent to the AI: over the token budget/);
        // only the last few replies keep full texts
        const chat = Array.from({ length: 8 }, () => ({ mes: 'x', extra: { risu_lore: structuredClone(r2) } }));
        lv.trimOldLoreReports(chat);
        assert.ok(chat[7].extra.risu_lore.entries[0].fullText !== undefined);
        assert.equal(chat[6].extra.risu_lore.entries[0].fullText, undefined);
        assert.ok(chat[6].extra.risu_lore.trimmed && typeof chat[6].extra.risu_lore.entries[0].preview === 'string');
        assert.match(lv.renderLoreReport(chat[0].extra.risu_lore), /kept for the latest reply only/);
    }
});

test('runtime: input/output hooks and interceptor', async () => {
    const rt = await import(new URL('st/runtime.js', EXT));
    const settings = await import(new URL('st/settings.js', EXT));
    settings.getSettings().enabled = true;
    setupCharacter({
        regex: [
            { in: 'please', out: 'PLEASE', type: 'editinput' },
            { in: 'secret', out: '[redacted]', type: 'editprocess' },
            { in: 'raw', out: 'cooked', type: 'editoutput' },
        ],
        triggers: [
            { comment: 'in', type: 'input', conditions: [], effect: [{ type: 'setvar', var: 'inputs', value: '1', operator: '+=' }] },
            { comment: 'start', type: 'start', conditions: [], effect: [{ type: 'systemprompt', location: 'promptend', value: 'Stay in character.' }] },
        ],
        lorebook: [{ key: 'castle', insertorder: 1, comment: 'c', content: 'Castle lore', mode: 'normal', alwaysActive: false, selective: false, secondkey: '' }],
    }, [{ u: 1, t: 'visit the castle please' }]);
    await rt.onMessageSent(1);
    assert.equal(stChat[1].mes, 'visit the castle PLEASE');
    assert.equal(meta.variables.inputs, '1');
    const core = stChat.map(m => ({ ...m }));
    core.push({ name: 'Aria', is_user: false, mes: 'my secret', extra: {} });
    let aborted = false;
    await rt.generationInterceptor(core, 8000, () => { aborted = true; }, 'normal');
    assert.equal(aborted, false);
    assert.equal(core.at(-1).mes, 'my [redacted]');
    assert.match(ctx.extensionPrompts.risu_compat_lore?.value ?? '', /Castle lore/);
    // Chat Completion: lore goes at the top of chat history (counted correctly by itemization)
    assert.equal(ctx.extensionPrompts.risu_compat_lore.position, 1);
    assert.equal(ctx.extensionPrompts.risu_compat_lore.depth, core.length);
    // Text Completion: lore stays in the story string ("in prompt")
    ctx.mainApi = 'textgenerationwebui';
    const core2 = stChat.map(m => ({ ...m }));
    await rt.generationInterceptor(core2, 8000, () => { }, 'normal');
    assert.equal(ctx.extensionPrompts.risu_compat_lore.position, 0);
    ctx.mainApi = 'openai';
    await rt.generationInterceptor(core, 8000, () => { }, 'normal');
    const ev = { chat: [{ role: 'system', content: 'You are {{char}}. {{getvar::inputs}}' }, { role: 'user', content: 'x' }], dryRun: false };
    await rt.onChatCompletionPromptReady(ev);
    assert.equal(ev.chat[0].content, 'You are Aria. 1');
    assert.match(ev.chat.at(-1).content, /^Stay in character./);
    stChat.push({ name: 'Aria', is_user: false, mes: 'raw answer', extra: {} });
    bridge.markDirty();
    await rt.onMessageReceived(stChat.length - 1, 'normal');
    assert.equal(stChat.at(-1).mes, 'cooked answer');
    // the reply remembers which lorebook entries its prompt used
    const lr = stChat.at(-1).extra.risu_lore;
    assert.equal(lr?.entries?.[0]?.name, 'c');
    assert.deepEqual(lr.entries[0].matches[0], { key: 'castle', kind: 'message', mesId: 1, role: 'user' });
    // and how big the prompt really was, step by step
    for (let i = 0; i < 50 && !stChat.at(-1).extra.risu_lore.size; i++) await new Promise(r => setTimeout(r, 20));
    const size = stChat.at(-1).extra.risu_lore.size;
    assert.ok(size && size.sent === size.built + size.steps.reduce((n, st) => n + st.tokens, 0), JSON.stringify(size));
    assert.ok(size.steps.some(st => /post-history/.test(st.label)), JSON.stringify(size.steps));
    // and how many requests went to the AI for it
    const req = stChat.at(-1).extra.risu_lore.requests;
    assert.ok(req && req.known.some(k => k.what === 'the reply' && k.n === 1), JSON.stringify(req));
});

test('request log: what asked for each request this turn', async () => {
    const rl = await import(new URL('st/requestlog.js', EXT));
    const shim = await import(new URL('risu/shim.js', EXT));
    const t = rl.startTurn('message');
    rl.noteRequest('the reply', 'your message');
    const savedGen = ctx.generateRaw;
    ctx.generateRaw = async () => 'ok';
    try {
        globalThis.__risuRunStack = ['trigger "output"', 'Lua "output"'];
        for (let i = 0; i < 4; i++) await shim.requestChatData({ formated: [{ role: 'user', content: 'status?' + i }] }, 'model');
        ctx.generateRaw = async () => { throw new Error('Boom'); };
        const bad = await shim.requestChatData({ formated: [{ role: 'user', content: 'will fail' }] }, 'otherAx');
        assert.equal(bad.type, 'fail');
        ctx.generateRaw = async () => 'ok';
        await shim.requestChatData({ formated: [{ role: 'user', content: 'mood?' }] }, 'emotion');
    } finally { ctx.generateRaw = savedGen; globalThis.__risuRunStack = []; }
    t.total = 8; // what the page actually sent (counted at the fetch level)
    const r = rl.summary();
    assert.equal(r.total, 8);
    assert.deepEqual(r.known.map(k => [k.what, k.via, k.mode, k.n]), [['the reply', 'your message', '', 1], ["the bot's scripts", 'Lua "output"', 'model', 1], ["the bot's scripts", 'Lua "output"', 'model', 1], ["the bot's scripts", 'Lua "output"', 'model', 1], ["the bot's scripts", 'Lua "output"', 'model', 1], ["the bot's scripts", 'Lua "output"', 'otherAx', 1], ["the bot's scripts", 'Lua "output"', 'emotion', 1]]);
    assert.equal(r.known[1].about, 'status?0');
    assert.equal(r.known[5].failed, 1); assert.match(r.known[5].error, /Boom/);
    assert.equal(r.other, 1);
    const html = rl.requestsHtml(r, (x) => x);
    assert.match(html, /Requests to the AI this turn:<\/b> 8/);
    assert.match(html, /the bot's scripts <small>\(Lua "output"\)<\/small><div class="risu-lore-note">asked: “status\?1”/);
    assert.match(html, /another extension or SillyTavern feature/);
});

test('Chat Completion: lorebook goes through World Info slots; delivery is checked', async () => {
    const rt = await import(new URL('st/runtime.js', EXT));
    const lv = await import(new URL('st/loreview.js', EXT));
    setupCharacter({
        lorebook: [
            { key: 'castle', insertorder: 3, comment: 'Castle', content: 'The castle stands on a cliff above the sea.', mode: 'normal', alwaysActive: false, selective: false, secondkey: '' },
            { key: '', insertorder: 2, comment: 'Before', content: '@@position before_desc\nWorld rules come first in this story.', mode: 'normal', alwaysActive: true, selective: false, secondkey: '' },
            { key: '', insertorder: 1, comment: 'Deep', content: '@@depth 2\n@@role user\nRemember the oath you swore.', mode: 'normal', alwaysActive: true, selective: false, secondkey: '' },
        ],
    }, [{ u: 1, t: 'Hi' }, { t: 'Hello' }, { u: 1, t: 'Show me the castle' }]);
    ctx.mainApi = 'openai';
    ctx.eventTypes.WORLDINFO_ENTRIES_LOADED = 'wil';
    const saved = ctx.chatCompletionSettings;
    ctx.chatCompletionSettings = { prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'worldInfoBefore', enabled: true }, { identifier: 'worldInfoAfter', enabled: true }] }] };
    try {
        for (const k of Object.keys(ctx.extensionPrompts)) delete ctx.extensionPrompts[k];
        const core = stChat.map(m => ({ ...m }));
        await rt.generationInterceptor(core, 8000, () => { }, 'normal');
        assert.equal(ctx.extensionPrompts.risu_compat_lore, undefined, 'no extension prompt when World Info is used');
        const mine = { uid: 7, world: 'My lorebook', order: 100, content: 'my own entry', constant: true };
        const data = { globalLore: [], characterLore: [mine], chatLore: [], personaLore: [] };
        rt.onWorldInfoEntriesLoaded(data);
        const by = (t) => data.globalLore.find(e => e.content.includes(t));
        assert.equal(data.globalLore.length, 3);
        assert.equal(data.chatLore.length, 0, 'not in the chat lorebook (SillyTavern goes through that first)');
        assert.ok(data.globalLore.every(e => e.constant && e.ignoreBudget && e.world === 'RisuAI lorebook' && !e.disable));
        // SillyTavern (character first): chat, persona, character, global, each by order (high first);
        // the budget counts entries in that order, so the user's own entry comes before the RisuAI ones
        const sortFn = (a, b) => b.order - a.order;
        const order = [...data.chatLore.sort(sortFn), ...data.personaLore.sort(sortFn), ...data.characterLore.sort(sortFn), ...data.globalLore.sort(sortFn)];
        assert.equal(order[0], mine);
        assert.ok(order.slice(1).every(e => e.world === 'RisuAI lorebook'));
        assert.equal(by('cliff').position, 1);          // after description
        assert.equal(by('World rules').position, 0);    // @@position before_desc
        assert.equal(by('oath').position, 4);           // @@depth 2 → at depth
        assert.equal(by('oath').depth, 2); assert.equal(by('oath').role, 1);
        // the prompt that is sent: two entries present, one missing (cut)
        const ev = { chat: [
            { role: 'system', content: 'You are Aria.\n[World  rules come first\nin this story]\n<lore>The castle stands on a *cliff* above the sea.</lore>\nThe harbor is busy at dawn, full of fishing boats.' },
            { role: 'user', content: 'Show me the castle' },
        ], dryRun: false };
        // SillyTavern's own lorebook entries for this reply (WORLD_INFO_ACTIVATED)
        rt.noteStWorldInfo([
            { world: 'My chat lore', uid: 1, comment: 'Harbor', content: 'The harbor is busy at dawn, full of fishing boats.', position: 0, constant: true },
            { world: 'My chat lore', uid: 2, comment: 'Lighthouse', content: 'The lighthouse keeper never sleeps at night.', position: 1 },
        ]);
        await rt.onChatCompletionPromptReady(ev);
        const rep = lv.lastLoreReport;
        const st = Object.fromEntries(rep.st.entries.map(x => [x.name, x]));
        assert.ok(st.Harbor.sent, 'a SillyTavern entry that is in the prompt is found');
        assert.equal(st.Lighthouse.sent, false, 'one that is not is reported');
        assert.match(lv.renderLoreReport(rep), /SillyTavern lorebooks[\s\S]*1 not found in the sent prompt/);
        const e = Object.fromEntries(rep.entries.map(x => [x.name, x]));
        assert.deepEqual(e.Castle.sent, { at: 1, of: 2, role: 'system' });
        assert.equal(e.Deep.sent, false);
        assert.deepEqual(e.Before.sent, { at: 1, of: 2, role: 'system' }); // spacing/markup changes don't matter
        assert.match(lv.renderLoreReport(rep), /1 not found in the sent prompt/);
        // a dry run afterwards doesn't get stale entries
        rt.clearPendingWorldInfo();
        const d2 = { globalLore: [], characterLore: [], chatLore: [], personaLore: [] };
        rt.onWorldInfoEntriesLoaded(d2);
        assert.equal(d2.chatLore.length + d2.globalLore.length + d2.characterLore.length, 0);
        // the popup says when the preset sends no World Info slots
        assert.match(lv.renderLoreReport({ at: 0, entries: [], st: { entries: [], slots: { before: false, after: false }, chatWorld: 'My chat lore' } }), /neither “World Info \(before\)” nor “World Info \(after\)”[\s\S]*none from the chat lorebook “My chat lore”/);
        // preset without World Info slots → old extension-prompt path
        ctx.chatCompletionSettings = { prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'worldInfoAfter', enabled: false }] }] };
        await rt.generationInterceptor(stChat.map(m => ({ ...m })), 8000, () => { }, 'normal');
        assert.match(ctx.extensionPrompts.risu_compat_lore?.value ?? '', /cliff/);
    } finally {
        ctx.chatCompletionSettings = saved;
        delete ctx.eventTypes.WORLDINFO_ENTRIES_LOADED;
    }
});

test('bot translator: code stays intact, words used in code get one translation', async () => {
    const tr = await import(new URL('st/translate.js', EXT));
    const DICT = { '상태창': 'Status', '체력': 'HP', '교실': 'Classroom', '이미지 출력': 'Image output', '끄기': 'Off', '켜기': 'On', '아리아': 'Aria', '웃는다': 'smiles', '안녕하세요 여러분 반갑습니다 오늘도': 'Hello everyone, nice to meet you again today', '그녀는': 'She', '기사다': 'is a knight', '수업': 'Lesson' };
    const HANGUL = /[\uAC00-\uD7A3]+(?:[ \uAC00-\uD7A3]*[\uAC00-\uD7A3])?/g;
    const fake = (text) => text.replace(HANGUL, (w) => DICT[w] ?? w.split(' ').map(x => DICT[x] ?? 'word').join(' '));
    const requests = [];
    const savedGen = ctx.generateRaw;
    ctx.generateRaw = async ({ prompt }) => {
        const user = prompt.at(-1).content;
        requests.push(prompt);
        if (user.includes('Terms:\n')) {
            const list = JSON.parse(user.slice(user.indexOf('Terms:\n') + 7));
            return JSON.stringify(Object.fromEntries(list.map(t => [t, fake(t)])));
        }
        return 'Here you go:\n' + await markedReply(user, (v) => (v.includes('DROP') ? v.replace(/⟦\d+⟧/, '') : fake(v)));
    };
    try {
        setupCharacter({
            defaultVariables: '장소=교실\n호감도=0',
            toggles: 'img=이미지 출력=select=끄기,켜기',
            assets: [['웃음', '/user/files/risu_' + 'a'.repeat(24) + '.png', 'png']],
            emotions: [],
            regex: [
                { comment: '상태창', in: '^\\[상태창\\] 체력: (\\d+)$', out: '<div class="hp" title="체력">체력 $1</div>', type: 'editdisplay', flag: 'g' },
                { comment: '', in: '[가-힣]+', out: 'x', type: 'editdisplay', flag: 'g' },
            ],
            lorebook: [{ key: '교실, 수업', comment: '교실', content: '@@depth 2\n그녀는 기사다 DROP ⟦ {{getvar::호감도}}', mode: 'normal', insertorder: 1 }],
            triggers: [{ comment: '수업', type: 'manual', conditions: [{ type: 'var', var: '장소', value: '교실', operator: '=' }],
                effect: [{ type: 'setvar', var: '장소', value: '교실', operator: '=' },
                    { type: 'triggerlua', code: 'local s = "체력"\nsetChatVar(triggerId, "호감도", 1)\nalert("안녕하세요 여러분 반갑습니다 오늘도")' }] }],
        }, []);
        const char = characters[0];
        char.name = '아리아';
        char.data.description = '그녀는 기사다. {{setvar::장소::교실}}{{#if {{equal::{{getvar::장소}}::교실}}}}<img="웃음"> 웃는다{{/if}}';
        const project = tr.collectProject(char);
        assert.ok(project.varNames.has('장소') && project.varNames.has('호감도') && project.prot.has('웃음'), 'variable names known, asset names protected');
        const signal = { aborted: false };
        await tr.runTranslation(project, signal);
        const { card, rd } = tr.applyProject(project);
        assert.equal(card.name, 'Aria');
        assert.equal(card.description, 'She is a knight. {{setvar::장소::Classroom}}{{#if {{equal::{{getvar::장소}}::Classroom}}}}<img="웃음"> smiles{{/if}}');
        assert.equal(rd.regex[0].in, '^\\[Status\\] HP: (\\d+)$');
        assert.equal(rd.regex[0].out, '<div class="hp" title="HP">HP $1</div>');
        assert.equal(rd.regex[1].in, '[가-힣]+', 'character classes are untouched');
        assert.equal(rd.regex[0].comment, 'Status');
        assert.equal(rd.defaultVariables, '장소=Classroom\n호감도=0');
        assert.equal(rd.toggles, 'img=Image output=select=Off,On');
        assert.equal(rd.triggers[0].comment, 'Lesson');
        assert.deepEqual(rd.triggers[0].conditions[0], { type: 'var', var: '장소', value: 'Classroom', operator: '=' });
        assert.equal(rd.triggers[0].effect[0].value, 'Classroom');
        assert.equal(rd.triggers[0].effect[1].code, 'local s = "HP"\nsetChatVar(triggerId, "호감도", 1)\nalert("Hello everyone, nice to meet you again today")');
        assert.equal(rd.lorebook[0].key, 'Classroom, Lesson');
        assert.equal(rd.lorebook[0].comment, 'Classroom');
        // the model dropped a code marker twice: the item failed and the original is kept
        const lore = project.items.find(i => i.path.join('.') === 'rd.lorebook.0.content');
        assert.equal(lore.status, 'error');
        assert.equal(rd.lorebook[0].content, '@@depth 2\n그녀는 기사다 DROP ⟦ {{getvar::호감도}}');
        assert.equal(rd.translatedFrom.avatar, 'Aria.png');
        // editing the glossary updates every place the word is used, without new requests
        const n = requests.length;
        project.glossary.set('교실', 'Hall');
        tr.buildAll(project);
        const r2 = tr.applyProject(project);
        assert.equal(r2.rd.defaultVariables, '장소=Hall\n호감도=0');
        assert.equal(r2.rd.triggers[0].conditions[0].value, 'Hall');
        assert.match(r2.card.description, /\{\{equal::\{\{getvar::장소\}\}::Hall\}\}/);
        assert.equal(requests.length, n);
        // a hand edit is kept and saved even if the item had failed
        lore.translation = 'She is a knight. {{getvar::호감도}}'; lore.edited = true;
        assert.equal(tr.applyProject(project).rd.lorebook[0].content, 'She is a knight. {{getvar::호감도}}');
        // code markers never reach the saved text
        assert.doesNotMatch(JSON.stringify(r2), /⟦\d+⟧/);
    } finally {
        ctx.generateRaw = savedGen;
    }
});

test('bot translator: a variable name used as a label is translated where shown, kept where used as a name', async () => {
    const tr = await import(new URL('st/translate.js', EXT));
    const DICT = { '호감도': 'Affection', '출력': 'Output', '상태': 'Status' };
    const HANGUL = /[\uAC00-\uD7A3]+(?:[ \uAC00-\uD7A3]*[\uAC00-\uD7A3])?/g;
    const fake = (t) => t.replace(HANGUL, (w) => DICT[w] ?? w.split(' ').map(x => DICT[x] ?? 'word').join(' '));
    const savedGen = ctx.generateRaw;
    ctx.generateRaw = async ({ prompt }) => {
        const user = prompt.at(-1).content;
        if (user.includes('Terms:\n')) { const list = JSON.parse(user.slice(user.indexOf('Terms:\n') + 7)); return JSON.stringify(Object.fromEntries(list.map(t => [t, fake(t)]))); }
        return markedReply(user, fake);
    };
    try {
        setupCharacter({
            defaultVariables: '호감도=0',
            regex: [{ comment: 's', in: '호감도: (\\d+)', out: '<b>{{getvar::호감도}}</b> {{? $호감도 + 1}}', type: 'editdisplay', flag: 'g' }],
            lorebook: [{ key: 'x', comment: 'rules', content: '상태 출력: "호감도: N" {{getvar::호감도}}', mode: 'normal' }],
            triggers: [{ comment: 't', type: 'output', conditions: [{ type: 'var', var: '호감도', value: '10', operator: '>' }], effect: [
                { type: 'triggerlua', code: 'local n = string.match(data, "호감도: (%d+)")\nsetChatVar(triggerId, "호감도", n)\nlocal k = "호감도"' }] }],
        }, []);
        const project = tr.collectProject(characters[0]);
        await tr.runTranslation(project, { aborted: false });
        const { rd } = tr.applyProject(project);
        assert.equal(rd.lorebook[0].content, 'Status Output: "Affection: N" {{getvar::호감도}}');
        assert.equal(rd.regex[0].in, 'Affection: (\\d+)');
        assert.equal(rd.regex[0].out, '<b>{{getvar::호감도}}</b> {{? $호감도 + 1}}');
        assert.equal(rd.triggers[0].effect[0].code, 'local n = string.match(data, "Affection: (%d+)")\nsetChatVar(triggerId, "호감도", n)\nlocal k = "호감도"');
        assert.equal(rd.triggers[0].conditions[0].var, '호감도');
        assert.equal(rd.defaultVariables, '호감도=0');
    } finally {
        ctx.generateRaw = savedGen;
    }
});

test('bot translator: short terms are sent with where they are used; counters can be left out', async () => {
    const tr = await import(new URL('st/translate.js', EXT));
    const sent = [];
    const savedGen = ctx.generateRaw;
    ctx.generateRaw = async ({ prompt }) => {
        const user = prompt.at(-1).content;
        sent.push(prompt[0].content + '\n' + user);
        if (user.includes('Terms:\n')) return JSON.stringify({ '개': '', '사과': 'Apple' });
        return markedReply(user, (v) => v.replace('사과', 'Apples').replace(/개/g, ''));
    };
    try {
        setupCharacter({ regex: [{ comment: 'c', in: '사과 (\\d+)개', out: '<b>사과</b> $1개', type: 'editdisplay', flag: 'g' }] }, []);
        const project = tr.collectProject(characters[0]);
        assert.ok(project.termContexts.get('개')?.[0].includes('(\\d+)개'));
        await tr.runTranslation(project, { aborted: false });
        assert.match(sent[0], /Where the short terms are used:\n[\s\S]*\n개: "사과 /);
        assert.equal(project.glossary.get('개'), '');
        const { rd } = tr.applyProject(project);
        assert.equal(rd.regex[0].in, 'Apple (\\d+)');
    } finally {
        ctx.generateRaw = savedGen;
    }
});

test('bot translator: long or refused texts are split until they go through', async () => {
    const tr = await import(new URL('st/translate.js', EXT));
    const settings = await import(new URL('st/settings.js', EXT));
    const savedGen = ctx.generateRaw;
    let calls = 0;
    ctx.generateRaw = async ({ prompt }) => {
        calls++;
        const user = prompt.at(-1).content;
        if (user.includes('Terms:\n')) return '{}';
        const body = user.slice(user.indexOf('=====['));
        if (body.includes('금지')) {
            // the "filter" refuses any request containing the bad paragraph
            if (body.length < 400) return "I can't help with that.";
            return "I can't help with that.";
        }
        if (body.length > 1500) return body.slice(0, 700).replace(/[가-힣]+/g, 'x'); // cut off, no END
        return markedReply(user, (v) => v.replace(/[가-힣]+/g, 'x'));
    };
    const s = settings.getSettings();
    const saved = [s.translateBatchChars, s.translateConcurrency];
    s.translateBatchChars = 20000; s.translateConcurrency = 1;
    try {
        const para = (i) => `${i}번째 문단입니다. "따옴표"와 {중괄호}가 있어도 괜찮아요. `.repeat(6);
        const greeting = Array.from({ length: 12 }, (_, i) => para(i)).join('\n\n') + '\n\n금지된 문단\n\n' + para(99);
        setupCharacter({}, []);
        characters[0].data.first_mes = greeting;
        const project = tr.collectProject(characters[0]);
        await tr.runTranslation(project, { aborted: false });
        const item = project.items.find(i => i.path.join('.') === 'card.first_mes');
        assert.equal(item.status, 'warn', item.note);
        assert.match(item.note, /1 small part couldn't be translated/);
        assert.ok(item.translation.includes('금지된 문단'), 'the refused paragraph stays in the original');
        assert.ok(!/[가-힣]/.test(item.translation.replace('금지된 문단', '')), 'everything else is translated');
        assert.equal(item.translation.split('\n\n').length, greeting.split('\n\n').length, 'paragraph breaks are kept');
        assert.ok(calls < 60, `requests: ${calls}`);
    } finally {
        ctx.generateRaw = savedGen;
        [s.translateBatchChars, s.translateConcurrency] = saved;
    }
});

test('bot translator: optional names, code check, proofreading', async () => {
    const tr = await import(new URL('st/translate.js', EXT));
    const DICT = { '호감도': 'Affection', '장소': 'Place', '교실': 'Classroom', '웃음': 'Smile', '그녀는': 'She', '웃는다': 'smiles', '체력': 'HP' };
    const HANGUL = /[\uAC00-\uD7A3]+(?:[ \uAC00-\uD7A3]*[\uAC00-\uD7A3])?/g;
    const fake = (t) => t.replace(HANGUL, (w) => DICT[w] ?? w.split(' ').map(x => DICT[x] ?? 'word').join(' '));
    const savedGen = ctx.generateRaw;
    let mode = 'translate';
    ctx.generateRaw = async ({ prompt }) => {
        const user = prompt.at(-1).content, system = prompt[0].content;
        if (system.includes('check a glossary')) return JSON.stringify({ '교실': { issue: 'too generic', fix: 'Class 3-B' } });
        if (system.includes('proofread')) {
            return proofReply(user, (v) => (v.translation.includes('smiles') ? { issues: 'grammar', fix: v.translation.replace('smiles', 'smiles warmly') } : null));
        }
        if (user.includes('Terms:\n')) { const list = JSON.parse(user.slice(user.indexOf('Terms:\n') + 7)); return JSON.stringify(Object.fromEntries(list.map(t => [t, fake(t)]))); }
        return markedReply(user, fake);
    };
    try {
        setupCharacter({
            defaultVariables: '호감도=0\n장소=교실',
            assets: [['웃음', '/user/files/risu_' + 'b'.repeat(24) + '.png', 'png']], emotions: [['웃음', '/user/files/risu_' + 'b'.repeat(24) + '.png']],
            regex: [{ comment: 'r', in: '체력', out: '<b>{{getvar::호감도}}</b>', type: 'editdisplay', flag: 'g' }],
            triggers: [{ comment: 't', type: 'output', conditions: [], effect: [
                { type: 'setvar', var: '호감도', value: '1', operator: '+=' },
                { type: 'triggerlua', code: 'setChatVar(triggerId, "호감도", 2)\nlocal n = getChatVar(triggerId, "stat" .. 1)' }] }],
        }, []);
        const char = characters[0];
        char.data.description = '그녀는 웃는다 {{getvar::호감도}} <img="웃음"> {{getvar::장소}}';
        // default: names stay
        let project = tr.collectProject(char);
        await tr.runTranslation(project, { aborted: false });
        assert.equal(tr.applyProject(project).rd.defaultVariables, '호감도=0\n장소=Classroom');
        // opt in: variable and asset names translated consistently everywhere
        project = tr.rebuildProject(project, char, { translateVars: true, translateAssets: true });
        await tr.runTranslation(project, { aborted: false });
        const { card, rd } = tr.applyProject(project);
        assert.equal(card.description, 'She smiles {{getvar::Affection}} <img="Smile"> {{getvar::Place}}');
        assert.equal(rd.defaultVariables, 'Affection=0\nPlace=Classroom');
        assert.equal(rd.triggers[0].effect[0].var, 'Affection');
        assert.match(rd.triggers[0].effect[1].code, /setChatVar\(triggerId, "Affection", 2\)/);
        assert.equal(rd.regex[0].out, '<b>{{getvar::Affection}}</b>');
        assert.equal(rd.assets[0][0], 'Smile');
        assert.equal(rd.emotions[0][0], 'Smile');
        // code check
        let counts = await tr.checkProject(project);
        const luaItem = project.items.find(i => i.kind === 'lua');
        assert.ok(luaItem.checks.some(c => /builds variable names in code/.test(c.msg)), 'dynamic variable names are flagged');
        const re = project.items.find(i => i.kind === 'regex');
        re.translation = '체력('; re.edited = true;
        const desc = project.items.find(i => i.path.join('.') === 'card.description');
        desc.translation = 'She smiles {{getvar::Affection} <img="Smile">'; desc.edited = true;
        counts = await tr.checkProject(project);
        assert.ok(re.checks.some(c => c.level === 'error' && /no longer works/.test(c.msg)));
        assert.ok(desc.checks.some(c => c.level === 'error' && /macros changed/.test(c.msg)));
        assert.ok(counts.error >= 2);
        // collision: two variables → same name
        project.glossary.set('장소', 'Affection');
        tr.buildAll(project);
        await tr.checkProject(project);
        assert.match(project.varCollision, /would both become the variable "Affection"/);
        project.glossary.set('장소', 'Place'); desc.edited = false; re.edited = false; tr.buildAll(project);
        // proofreading: suggestion with a fix; applying it updates the text
        const n = await tr.runProofread(project, { aborted: false });
        assert.ok(n >= 2);
        assert.equal(project.glossaryReviews.get('교실').fix, 'Class 3-B');
        assert.equal(desc.reviews.length, 1);
        assert.ok(tr.applyReview(project, desc, desc.reviews[0]));
        assert.equal(desc.translation, 'She smiles warmly {{getvar::Affection}} <img="Smile"> {{getvar::Place}}');
    } finally {
        ctx.generateRaw = savedGen;
    }
});

test('bot assistant: outline, read, search, edits, tool loop', async () => {
    const as = await import(new URL('st/assistant.js', EXT));
    setupCharacter({
        regex: [{ comment: 'status', in: 'HP: (\\d+)', out: '<b>$1</b>', type: 'editdisplay', flag: 'g' }],
        triggers: [{ comment: 'attack', type: 'manual', conditions: [], effect: [{ type: 'triggerlua', code: 'function onButtonClick(id, data)\n  setChatVar(id, "hp", 1)\nend' }] }],
        lorebook: [{ key: 'castle', comment: 'Castle', content: 'A big castle.', mode: 'normal' }],
        backgroundHTML: '<div class="hud">HUD</div>',
    }, []);
    const o = as.outline();
    assert.match(o, /regex\.1 "status"/); assert.match(o, /trigger\.1 "attack" type manual, effects: triggerlua; Lua: trigger\.1\.lua/); assert.match(o, /lore\.1 "Castle"/); assert.match(o, /background/);
    assert.match(as._test.readTool('trigger.1.lua'), /2\|   setChatVar\(id, "hp", 1\)/);
    assert.match(as._test.readTool('trigger.1'), /<Lua, \d+ characters: read trigger\.1\.lua>/);
    assert.match(as._test.readTool('nope.1'), /No such part/);
    assert.match(as._test.searchTool('setChatVar'), /trigger\.1\.lua line 2/);
    // long lines: the hit is shown around the match, never with half an emoji
    characters[0].data.extensions.risu_st.backgroundHTML = '😀'.repeat(150) + '<button risu-trigger="shop_hide">x</button>' + '😀'.repeat(150);
    const hit = as._test.searchTool('shop_hide');
    assert.match(hit, /background line 1: …😀+<button risu-trigger="shop_hide">x<\/button>😀+…/u);
    assert.ok(hit.toWellFormed() === hit, 'no lone surrogates');
    // edits
    const edits = as.parseEdits('Fix:\n=====[EDIT trigger.1.lua]=====\nFIND:\n2|   setChatVar(id, "hp", 1)\nREPLACE:\n  setChatVar(id, "hp", 2)\n=====[END]=====\n=====[EDIT regex.1.in]=====\nSET:\nHP: ((\n=====[END]=====\n=====[EDIT lore.new]=====\nSET:\n{"key":"moat","content":"Water."}\n=====[END]=====');
    assert.equal(edits.length, 3);
    const p1 = as.prepareEdit(edits[0]);
    assert.ok(p1.ok, p1.error); assert.match(p1.after, /setChatVar\(id, "hp", 2\)/, 'line-number prefixes are tolerated');
    const p2 = as.prepareEdit(edits[1]);
    assert.ok(!p2.ok && /doesn't compile/.test(p2.error));
    assert.ok(as.prepareEdit(edits[2]).ok);
    assert.ok(!as.prepareEdit({ path: 'trigger.1.lua', mode: 'replace', find: 'nothing like this', text: 'x' }).ok);
    // trigger JSON edit keeps the hidden Lua code
    const tj = JSON.parse(as.resolvePath('trigger.1').get()); tj.comment = 'attack2';
    const p3 = as.prepareEdit({ path: 'trigger.1', mode: 'set', text: JSON.stringify(tj) });
    const copy = structuredClone(characters[0].data.extensions.risu_st); p3.apply.rd(copy);
    assert.equal(copy.triggers[0].comment, 'attack2'); assert.match(copy.triggers[0].effect[0].code, /onButtonClick/);
    // tool loop with a fake model
    const savedGen = ctx.generateRaw;
    const seen = [];
    ctx.generateRaw = async ({ prompt }) => {
        const last = prompt.at(-1).content;
        seen.push(last);
        seen.first ??= prompt[1].content;
        if (!last.startsWith('Tool results')) return 'Let me look.\n>>> search onButtonClick\n>>> read trigger.1.lua';
        return 'The handler sets hp to 1.\n=====[EDIT trigger.1.lua]=====\nFIND:\nsetChatVar(id, "hp", 1)\nREPLACE:\nsetChatVar(id, "hp", 5)\n=====[END]=====';
    };
    try {
        const steps = [];
        const res = await as.ask('Aria.png', 'Why does the attack button set hp to 1?', { onStep: (s) => steps.push(...s) });
        assert.deepEqual(steps, ['search onButtonClick', 'read trigger.1.lua']);
        assert.match(seen[1], /Tool results:[\s\S]*trigger\.1\.lua line 1[\s\S]*1\| function onButtonClick/);
        assert.match(res.text, /sets hp to 1/);
        assert.equal(res.edits.length, 1);
        assert.ok(as.prepareEdit(res.edits[0]).ok);
        assert.match(seen.first, /Outline of the bot/, 'the outline is sent first');
    } finally {
        ctx.generateRaw = savedGen;
        as._test.sessions.clear();
    }
});

test('bot assistant: requests stay small (paging, caps, trimming, smaller retry)', async () => {
    const as = await import(new URL('st/assistant.js', EXT));
    const lore = Array.from({ length: 150 }, (_, i) => ({ key: `k${i}`, comment: `Entry ${i + 1}`, content: '가'.repeat(3000), mode: 'normal' }));
    setupCharacter({ lorebook: lore, triggers: [{ comment: 't', type: 'manual', conditions: [], effect: [{ type: 'triggerlua', code: 'x = 1\n'.repeat(5000) }] }] }, []);
    // a long lorebook is paged in the outline
    const o = as.outline();
    assert.match(o, /lore\.60 "Entry 60"/); assert.doesNotMatch(o, /lore\.61 /);
    assert.match(o, /\[90 more entries: >>> outline lore 61\]/);
    const page = await as._test.runTools('>>> outline lore 61');
    assert.match(page[0], /lore entries 61-150 of 150/); assert.match(page[0], /lore\.150 "Entry 150"/);
    // one round's results share a cap
    as._test.setBudget(as.SIZES.small);
    const big = await as._test.runTools('>>> read lore.1.content\n>>> read lore.2.content\n>>> read trigger.1.lua\n>>> search 가가');
    const total = big.reduce((n, r) => n + r.length, 0);
    assert.ok(total < 8000, `round results ${total} chars`);
    assert.equal(as.estTokens('hello world!'), 3); assert.equal(as.estTokens('안녕하세요'), 5);
    assert.match(as._test.searchTool('x = 1'), /first 12 hits/);
    // history trimming keeps the newest tool result and drops older ones first
    const msgs = [
        { role: 'user', content: 'Outline\n' + 'o'.repeat(5000), tool: true },
        { role: 'user', content: 'question' },
        { role: 'assistant', content: '>>> read lore.1' },
        { role: 'user', content: 'Tool results:\n' + '가'.repeat(8000), tool: true },
        { role: 'assistant', content: '>>> read lore.2' },
        { role: 'user', content: 'Tool results:\n' + '나'.repeat(6000), tool: true },
    ];
    const n = as._test.trimHistory(msgs, 7000);
    assert.ok(n <= 7000, `trimmed to ${n} tokens`);
    assert.match(msgs[3].content, /older tool result removed/);
    assert.match(msgs[5].content, /^Tool results:\n나/);
    // a failed request reports its size; "smaller" retries send less
    const savedGen = ctx.generateRaw;
    const sizes = [];
    ctx.generateRaw = async ({ prompt }) => {
        const chars = prompt.reduce((k, m) => k + m.content.length, 0);
        sizes.push(chars);
        if (!prompt.at(-1).content.startsWith('Tool results')) return '>>> read trigger.1.lua\n>>> read lore.5.content\n>>> search 가';
        if (chars > 12000) throw new Error('Internal Server Error');
        return 'Done.';
    };
    try {
        const settings = (await import(new URL('st/settings.js', EXT))).getSettings();
        settings.assistantContextChars = 'large';
        const err = await as.ask('Aria.png', 'Why?').catch(e => e);
        assert.equal(err.message, 'Internal Server Error'); assert.equal(err.round, 1); assert.ok(err.chars > 12000); assert.ok(err.tokens > 3000);
        const res = await as.ask('Aria.png', 'Why?', { retry: true, budget: 3000 });
        assert.equal(res.text, 'Done.');
        assert.ok(sizes.at(-1) < 12000, `smaller retry sent ${sizes.at(-1)} chars`);
        const log = as.conversationLog(as._test.sessions.get('Aria.png'), 'Aria');
        assert.match(log, /Last request: \d+ messages, \d+ characters, about \d+ tokens \(estimated\), reply limit 8000 tokens/);
        settings.assistantContextChars = 'normal';
    } finally {
        ctx.generateRaw = savedGen;
        as._test.sessions.clear();
    }
});

test('inspector: risu-trigger names handled by Lua functions', async () => {
    const ins = await import(new URL('st/inspect.js', EXT));
    setupCharacter({ triggers: [{ comment: 'main', type: 'start', conditions: [], effect: [{ type: 'triggerlua', code: '_G["shop_hide"] = function(id)\n  setChatVar(id, "shop", "0")\nend\nfunction inv_hide(id) end\nfor i = 1, 3 do\n  _G["shop_buy_core_" .. i] = function(id) end\nend' }] }] }, []);
    assert.deepEqual(ins.luaFunctionFor('shop_hide').exact.length, 1);
    assert.deepEqual(ins.luaFunctionFor('inv_hide').exact.length, 1);
    const built = ins.luaFunctionFor('shop_buy_core_2');
    assert.equal(built.exact.length, 0); assert.equal(built.built.length, 1); assert.match(built.built[0].pattern, /shop_buy_core_/);
    const none = ins.luaFunctionFor('nothing_here');
    assert.equal(none.exact.length + none.built.length, 0);
    assert.equal(ins.luaFunctionFor('hide').exact.length, 0, 'only whole names count');
});

test('prompt size: measured at each step, biggest growth found', async () => {
    const ps = await import(new URL('st/promptsize.js', EXT));
    const msgs = [{ role: 'system', content: 'Main prompt {{position::lore}}' }, { role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello {{getvar::x}}' }];
    ps.sizeStage('built', msgs);
    msgs[0].content = 'Main prompt ' + 'lore text '.repeat(700);
    msgs[2].content = 'Hello 5';
    ps.sizeStage('parsed', msgs);
    msgs.push({ role: 'system', content: 'Post-history instructions here.' });
    ps.sizeStage('phi', msgs);
    ps.sizeStage('lua', msgs);
    ps.sizeSent(msgs);
    const size = await ps.finishSizes(3);
    assert.ok(size.sent > size.built * 10, JSON.stringify(size));
    assert.equal(size.grew[0].at, 1);
    assert.equal(size.steps[0].label, 'RisuAI macros and {{position}} lorebook slots');
    assert.ok(size.historyDelta < 0, 'the history message got shorter');
    const lv = await import(new URL('st/loreview.js', EXT));
    const html = lv.renderLoreReport({ at: Date.now(), budget: null, used: 0, entries: [], size });
    assert.match(html, /Prompt size:<\/b> about [\d.]+k tokens sent \(SillyTavern counted \d+ before RisuAI finished the prompt\)/);
    assert.equal(await ps.finishSizes(3), null, 'used once');
});

test('aux models: retries before falling back to the main connection', async () => {
    const aux = await import(new URL('st/auxmodels.js', EXT));
    const settings = (await import(new URL('st/settings.js', EXT))).getSettings();
    const savedSvc = ctx.ConnectionManagerRequestService, savedGen = ctx.generateRaw, savedExt = ctx.extensionSettings.connectionManager;
    const savedTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (f) => savedTimeout(f, 0); // no real waiting between tries
    let calls = 0, mainCalls = 0, fail = 2;
    ctx.ConnectionManagerRequestService = {
        getSupportedProfiles: () => [{ id: 'p1', name: 'Cheap' }],
        constructPrompt: (m) => m,
        sendRequest: async () => { calls++; if (fail-- > 0) throw new Error('503 busy'); return { content: 'aux answer' }; },
    };
    ctx.extensionSettings.connectionManager ??= { profiles: [{ id: 'p1', name: 'Cheap' }] };
    ctx.generateRaw = async () => { mainCalls++; return 'main answer'; };
    const before = { ...settings };
    try {
        settings.auxModels = { default: 'p1' };
        settings.auxRetries = 2; settings.auxFallbackToMain = true;
        assert.equal(await aux.sendRisuRequest([{ role: 'user', content: 'mood?' }], 'emotion'), 'aux answer');
        assert.equal(calls, 3); assert.equal(mainCalls, 0);
        // still failing after the retries: the main connection takes over
        calls = 0; fail = 99; const relabels = [];
        assert.equal(await aux.sendRisuRequest([{ role: 'user', content: 'mood?' }], 'emotion', { onRetry: (n, of) => relabels.push(`${n}/${of}`), onFallback: () => relabels.push('main') }), 'main answer');
        assert.equal(calls, 3); assert.equal(mainCalls, 1); assert.deepEqual(relabels, ['1/2', '2/2', 'main']);
        // no fallback: a clear error
        calls = 0; settings.auxFallbackToMain = false; settings.auxRetries = 0;
        await assert.rejects(aux.sendRisuRequest([{ role: 'user', content: 'x' }], 'emotion'), /Auxiliary model request failed: 503 busy/);
        assert.equal(calls, 1);
    } finally {
        Object.assign(settings, { auxModels: before.auxModels, auxRetries: before.auxRetries, auxFallbackToMain: before.auxFallbackToMain });
        ctx.ConnectionManagerRequestService = savedSvc; ctx.generateRaw = savedGen; globalThis.setTimeout = savedTimeout;
        if (savedExt === undefined) delete ctx.extensionSettings.connectionManager;
    }
});

test('translator: name tokens may be reworded under instructions', async () => {
    const T = await import(new URL('lib/translate-core.js', EXT));
    const { masked, masks } = T.mask('{{user}} opens the door. {{getvar::x}} {{char}} smiles.');
    const opt = T.nameTokens(masks);
    assert.deepEqual([...opt].sort(), ['0', '2']);
    const youText = masked.replace('⟦0⟧ opens', 'You open');
    assert.equal(T.tokensMatch(masked, youText), false, 'strict: a token is missing');
    assert.equal(T.tokensMatch(masked, youText, opt), true, 'allowed: {{user}} reworded');
    assert.equal(T.tokensMatch(masked, masked.replace('⟦1⟧', ''), opt), false, 'other code must stay');
    assert.equal(T.tokensMatch(masked, masked + ' ⟦0⟧', opt), false, 'never added');
});

test('the extension\'s own requests are not touched by its prompt hooks', async () => {
    const rt = await import(new URL('st/runtime.js', EXT));
    const aux = await import(new URL('st/auxmodels.js', EXT));
    setupCharacter({ defaultVariables: 'hp=7' }, [{ t: 'hi' }]);
    const savedGen = ctx.generateRaw;
    let seen = null;
    ctx.generateRaw = async ({ prompt }) => {
        const chat = prompt.map(m => ({ ...m }));
        await rt.onChatCompletionPromptReady({ chat, dryRun: false }); // what SillyTavern does inside generateRaw
        seen = chat;
        return 'ok';
    };
    try {
        await aux.sendRisuRequest([{ role: 'system', content: 'You are the bot assistant.' }, { role: 'user', content: 'Code: {{getvar::hp}} {{#if 1}}x{{/if}}' }], 'assistant');
        assert.equal(seen[1].content, 'Code: {{getvar::hp}} {{#if 1}}x{{/if}}', 'RisuAI syntax is left as written');
        // a normal roleplay prompt is still processed
        const chat = [{ role: 'user', content: 'HP {{getvar::hp}}' }];
        await rt.onChatCompletionPromptReady({ chat, dryRun: true });
        assert.equal(chat[0].content, 'HP 7');
        // half an emoji (e.g. a cut-off line) never reaches the API
        let sent = null;
        ctx.generateRaw = async ({ prompt }) => { sent = prompt; return 'ok'; };
        await aux.sendRisuRequest([{ role: 'user', content: 'cut 😀'.slice(0, 5) + ' and\u0000 nul' }], 'assistant');
        assert.equal(sent[0].content, 'cut \uFFFD and nul');
        // errors thrown as JSON objects become readable
        ctx.generateRaw = async () => { throw { error: { message: 'quota exceeded' } }; };
        await assert.rejects(aux.sendRisuRequest([{ role: 'user', content: 'x' }], 'assistant'), /quota exceeded/);
    } finally {
        ctx.generateRaw = savedGen;
    }
});

test('Lua plumbing with a stand-in engine (APIs, access keys, edit listeners)', async () => {
    const store = {};
    let wrapped = '';
    globalThis.wasmoon = {
        LuaFactory: class {
            async mountFile() { }
            async createEngine() {
                return {
                    global: { set: (k, v) => { store[k] = v; }, get: (k) => store[k], close() { } },
                    doString: async (code) => {
                        wrapped = code;
                        store.onStart = async (id) => { store.setChatVar(id, 'luavar', 'from lua'); store.setChatVar('bogus-id', 'hacked', '1'); };
                        store.__registerEditListener('editDisplay');
                        store.callListenMain = async (mode, id, value) => value + ' [lua]';
                    },
                };
            }
        },
    };
    setupCharacter({ triggers: [{ comment: 'lua', type: 'start', conditions: [], effect: [{ type: 'triggerlua', code: 'function onStart(id) end' }] }] }, [{ t: 'hey' }]);
    const char = shim.getCurrentCharacter();
    const { runScripted, runLuaEditTrigger } = await import(new URL('risu/scriptings.js', EXT));
    await runScripted('function onStart(id) end', { char, mode: 'start' });
    assert.match(wrapped, /json = require 'json'/);
    assert.match(wrapped, /function onStart\(id\) end/);
    const state = shim.getCurrentChat().scriptstate;
    assert.equal(state['$luavar'], 'from lua');
    assert.equal(state['$hacked'], undefined, 'calls with an invalid access key are ignored');
    assert.ok(['getChat', 'setChat', 'addChat', 'cutChat', 'LLMMain', 'getLoreBooksMain', 'alertInput'].every(n => typeof store[n] === 'function' || n === 'getChat'));
    const out = await runLuaEditTrigger(char, 'editdisplay', 'text', {});
    assert.equal(out, 'text [lua]');
    // trigger path: runTrigger runs triggerlua effects for the matching mode
    const r = await triggers.runTrigger(char, 'start', { chat: char.chats[0] });
    assert.ok(r);
    delete globalThis.wasmoon;
});

test('macro shield hides RisuAI CBS from SillyTavern and restores it', async () => {
    const { shieldText, unshieldText } = await import(new URL('st/shield.js', EXT));
    const src = 'Hi {{user}}! {{#when::lang::vis::0}}Hello{{:else}}안녕{{/when}} {{getvar::hp}} {{charDescription}} {{img::{{getvar::outfit}}}} {{? 1+1}} {{random::a::b}}';
    const sh = shieldText(src);
    // ST-only and pass-through macros stay visible to ST
    assert.ok(sh.includes('{{user}}'));
    assert.ok(sh.includes('{{charDescription}}'));
    // RisuAI syntax is hidden (no "{{#", "{{/", "{{:" or "{{getvar" left for ST)
    assert.ok(!/\{\{[#/:?]/.test(sh), sh);
    assert.ok(!sh.includes('{{getvar'), sh);
    assert.ok(!sh.includes('{{img'), sh);
    assert.equal(unshieldText(sh), src);
    // Simulate ST resolving only what it can still see
    const stResolved = unshieldText(sh.replace('{{user}}', 'Tester').replace('{{charDescription}}', 'DESC'));
    setupCharacter({ defaultVariables: 'hp=10\nlang=0' }, [{ t: 'x' }]);
    const out = parser.risuChatParser(stResolved, { chara: shim.getCurrentCharacter() });
    assert.match(out, /^Hi Tester! Hello 10 DESC/);
});

test('auxiliary models route through Connection Manager profiles', async () => {
    const settings = await import(new URL('st/settings.js', EXT));
    const s = settings.getSettings();
    const sent = [];
    let failNext = false;
    ctx.extensionSettings.disabledExtensions = [];
    ctx.extensionSettings.connectionManager = { profiles: [{ id: 'cheap', name: 'Cheap', api: 'openai', model: 'mini' }] };
    ctx.ConnectionManagerRequestService = {
        getSupportedProfiles: () => ctx.extensionSettings.connectionManager.profiles,
        constructPrompt: (p) => p,
        sendRequest: async (id, prompt, max) => { if (failNext) { failNext = false; throw new Error('boom'); } sent.push({ id, prompt, max }); return { content: 'AUX:' + prompt.at(-1).content }; },
    };
    const mainCalls = [];
    ctx.generateRaw = async ({ prompt }) => { mainCalls.push(prompt); return 'MAIN'; };
    s.auxModels = { default: 'cheap' };
    s.auxMaxTokens = 333;
    const req = (mode) => shim.requestChatData({ formated: [{ role: 'user', content: 'hi ' + mode }] }, mode);
    assert.deepEqual(await req('otherAx'), { type: 'success', result: 'AUX:hi otherAx' });
    assert.equal(sent[0].max, 333);
    assert.deepEqual(await req('model'), { type: 'success', result: 'MAIN' }, 'main slot stays on the current connection');
    s.auxModels = { default: '', emotion: 'cheap' };
    assert.equal((await req('emotion')).result, 'AUX:hi emotion');
    assert.equal((await req('memory')).result, 'MAIN', 'unassigned job uses the current connection');
    s.auxModels = { default: 'cheap' };
    failNext = true; s.auxFallbackToMain = true;
    assert.equal((await req('submodel')).result, 'MAIN', 'falls back when the profile fails');
    failNext = true; s.auxFallbackToMain = false;
    assert.equal((await req('submodel')).type, 'fail');
    s.auxModels = { default: 'deleted-profile' };
    assert.equal((await req('otherAx')).result, 'MAIN', 'missing profile is ignored');

    // A V2 "Run LLM" effect set to the sub-model goes to the aux profile.
    s.auxModels = { default: 'cheap' };
    setupCharacter({ lowLevelAccess: true, lowLevelAccessApproved: true, triggers: [{ comment: 'ask', type: 'manual', conditions: [], effect: [
        { type: 'v2RunLLM', value: 'summarize please', valueType: 'value', outputVar: 'summary', model: 'submodel', indent: 0 }] }] }, [{ t: 'x' }]);
    const char = shim.getCurrentCharacter();
    const r = await triggers.runTrigger(char, 'manual', { chat: char.chats[0], manualName: 'ask' });
    shim.setCurrentChat(r.chat);
    await bridge.commit();
    assert.equal(meta.variables.summary, 'AUX:summarize please');
    s.auxModels = { default: '' };
});

test('version shown in Diagnostics matches manifest.json', () => {
    const m = JSON.parse(fs.readFileSync(new URL('manifest.json', EXT), 'utf8'));
    const src = fs.readFileSync(new URL('st/perf.js', EXT), 'utf8');
    assert.equal(src.match(/CODE_VERSION = '([^']+)'/)[1], m.version);
});

test('every file name is valid on Windows', () => {
    const root = new URL('../', import.meta.url).pathname.replace(/\/ext\/?$/, '/');
    const base = fs.existsSync(new URL('manifest.json', EXT)) ? new URL('.', EXT).pathname : root;
    const bad = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.name === '.git' || e.name === 'node_modules') continue;
            const stem = e.name.split('.')[0].toLowerCase();
            if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(stem) || /[<>:"\\|?*]/.test(e.name) || /[. ]$/.test(e.name)) bad.push(dir + '/' + e.name);
            if (e.isDirectory()) walk(dir + '/' + e.name);
        }
    };
    walk(base.replace(/\/$/, ''));
    assert.deepEqual(bad, []);
});

test('crypto fallbacks (plain-HTTP LAN access, no crypto.subtle)', async () => {
    const nodeCrypto = await import('node:crypto');
    const c = await import(new URL('lib/crypto.js', EXT));
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1000, 70001]) {
        const data = nodeCrypto.randomBytes(n);
        assert.equal(Buffer.from(c.sha256Sync(new Uint8Array(data))).toString('hex'), nodeCrypto.createHash('sha256').update(data).digest('hex'), `sha256 len ${n}`);
    }
    const key = new Uint8Array(nodeCrypto.randomBytes(32));
    for (const n of [1, 15, 16, 17, 100, 4096]) {
        const pt = new Uint8Array(nodeCrypto.randomBytes(n));
        const k = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, k, pt));
        assert.deepEqual(c._internals.aesGcmDecryptJS(key, new Uint8Array(12), ct), pt, `aes len ${n}`);
    }
    // Build a .risup and an rcc card while subtle exists, then read them without it.
    const preset = { name: 'LAN preset', temperature: 55 };
    const inner = await formats.encryptBuffer(formats.encodeMsgpack(preset), 'risupreset');
    const file = await formats.encodeRPack(await formats.gzip(formats.encodeMsgpack({ presetVersion: 2, type: 'preset', preset: inner })));
    const cardJson = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Secret', description: '', first_mes: 'hi', extensions: {} } });
    const enc2 = await formats.encryptBuffer(new TextEncoder().encode(cardJson), 'RISU_NONE');
    const encB64 = png.bytesToBase64(enc2);
    const hash = Buffer.from(nodeCrypto.createHash('sha256').update(enc2).digest()).toString('hex');
    const rcc = `rcc||rccv1||${encB64}||${hash}||${Buffer.from(JSON.stringify({ usePassword: false })).toString('base64')}`;
    const rccPng = png.rewritePngText(tinyPng(), [{ key: 'chara', value: rcc }]);
    const real = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: (a) => real.getRandomValues(a) }, configurable: true });
    try {
        assert.equal(globalThis.crypto.subtle, undefined);
        assert.equal((await formats.readRisup(file, 'x.risup')).name, 'LAN preset');
        assert.equal((await cards.parseCharacterFile(rccPng, 'x.png')).card.data.name, 'Secret');
        assert.equal(await c.sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
        assert.match(shim.v4(), /^[0-9a-f-]{36}$/);
    } finally {
        Object.defineProperty(globalThis, 'crypto', { value: real, configurable: true });
    }
});

test('post-history instructions: preset slot + safety net', async () => {
    const { convertRisuPreset } = await import(new URL('st/importer.js', EXT));
    const order = (st) => st.prompt_order[0].order.map(o => o.identifier);
    // RisuAI template with a Global Note item → SillyTavern's Post-History Instructions slot
    const a = convertRisuPreset({ promptTemplate: [{ type: 'plain', type2: 'main', text: 'M', role: 'system' }, { type: 'chat', rangeStart: 0, rangeEnd: 'end' }, { type: 'plain', type2: 'globalNote', text: 'GN text', role: 'system' }] });
    assert.equal(order(a).at(-1), 'jailbreak');
    assert.equal(a.prompts.find(p => p.identifier === 'jailbreak').content, 'GN text');
    // No Global Note item → empty slot still created
    const b = convertRisuPreset({ promptTemplate: [{ type: 'chat', rangeStart: 0, rangeEnd: 'end' }] });
    assert.ok(order(b).includes('jailbreak'));
    // Legacy format
    const l = convertRisuPreset({ mainPrompt: 'M', globalNote: 'legacy GN', jailbreak: 'JB', jailbreakToggle: false });
    assert.equal(l.prompts.find(p => p.identifier === 'jailbreak').content, 'legacy GN');
    assert.equal(l.prompt_order[0].order.find(o => l.prompts.find(p => p.identifier === o.identifier)?.content === 'JB').enabled, false);

    const rt = await import(new URL('st/runtime.js', EXT));
    const settings = await import(new URL('st/settings.js', EXT));
    settings.getSettings().enabled = true;
    setupCharacter({}, [{ u: 1, t: 'hello' }]);
    characters[0].data.post_history_instructions = 'Always reply to {{user}} in short sentences, max three.';
    ctx.powerUserSettings.prefer_character_jailbreak = true;
    const run = async (msgs) => {
        await rt.generationInterceptor(stChat.map(m => ({ ...m })), 8000, () => { }, 'normal');
        const ev = { chat: msgs, dryRun: false };
        await rt.onChatCompletionPromptReady(ev);
        return ev.chat;
    };
    // Preset slot missing: appended
    let out = await run([{ role: 'system', content: 'main' }, { role: 'user', content: 'hello' }]);
    assert.equal(out.at(-1).content, 'Always reply to Tester in short sentences, max three.');
    assert.match(rt.lastPhi.status, /added at the end by RisuAI Compatibility/);
    // Preset slot present (SillyTavern already included it): not duplicated
    out = await run([{ role: 'system', content: 'main' }, { role: 'user', content: 'hello' }, { role: 'system', content: 'Always reply to Tester in short sentences, max three.' }]);
    assert.equal(out.filter(m => /short sentences/.test(m.content)).length, 1);
    assert.match(rt.lastPhi.status, /sent by the preset/);
    assert.deepEqual(rt.lastPhi.sent, { at: 3, of: 3, role: 'system' });
    // Same text with different spacing/line breaks still counts as sent (no duplicate)
    out = await run([{ role: 'user', content: 'hello' }, { role: 'system', content: 'Always reply to Tester in short\nsentences,  max three' }]);
    assert.equal(out.length, 2);
    assert.match(rt.lastPhi.status, /sent by the preset/);
    // Chat Completion: SillyTavern first emits the text-completion event with a
    // combined string; that must not end the generation for the CC handler.
    await rt.generationInterceptor(stChat.map(m => ({ ...m })), 8000, () => { }, 'normal');
    await rt.onTextPromptReady({ prompt: 'combined text that is never sent', dryRun: false });
    const ev2 = { chat: [{ role: 'system', content: 'main' }, { role: 'user', content: 'hello' }], dryRun: false };
    await rt.onChatCompletionPromptReady(ev2);
    assert.equal(ev2.chat.at(-1).content, 'Always reply to Tester in short sentences, max three.');
    assert.match(rt.lastPhi.status, /added at the end/);
    // "Prefer Char. Instructions" off: respected
    ctx.powerUserSettings.prefer_character_jailbreak = false;
    out = await run([{ role: 'user', content: 'hello' }]);
    assert.ok(!out.some(m => /short sentences/.test(m.content)));
    ctx.powerUserSettings.prefer_character_jailbreak = true;
    delete characters[0].data.post_history_instructions;
});
