// Ports selected RisuAI TypeScript sources into plain ES modules for the
// SillyTavern extension. Types are stripped with Node's built-in stripper,
// imports are redirected to the extension's shim layer, and a small list of
// surgical patches adapts browser/platform specific bits.
//
// Usage: node tools/port.mjs <risu_src_ts_dir> <ext_dir>
import { stripTypeScriptTypes } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const [, , SRC, EXT] = process.argv;
if (!SRC || !EXT) {
    console.error('usage: node port.mjs <risu/src/ts> <ext>');
    process.exit(1);
}

const FILES = {
    'cbs.ts': 'cbs.js',
    'parser/parser.svelte.ts': 'parser.js',
    'parser/chatVar.svelte.ts': 'chatVar.js',
    'parser/chatML.ts': 'chatML.js',
    'process/scripts.ts': 'scripts.js',
    'process/triggers.ts': 'triggers.js',
    'process/scriptings.ts': 'scriptings.js',
    'process/infunctions.ts': 'infunctions.js',
    'process/lorebook.svelte.ts': 'lorebook.js',
    'model/types.ts': 'modeltypes.js',
};

// Module specifier (last path segment, without extension) -> ported file
const LOCAL = {
    'parser.svelte': './parser.js',
    'chatVar.svelte': './chatVar.js',
    'chatML': './chatML.js',
    'scripts': './scripts.js',
    'triggers': './triggers.js',
    'scriptings': './scriptings.js',
    'infunctions': './infunctions.js',
    'lorebook.svelte': './lorebook.js',
    'cbs': './cbs.js',
    'types': './modeltypes.js',
};

// default import name -> named export of the shim
const DEFAULT_AS = {
    DOMPurify: 'DOMPurify',
    markdownit: 'markdownit',
    css: 'css',
    hljs: 'hljs',
    katex: 'katex',
    cssSelectorParser: 'cssSelectorParser',
};

function rewriteImports(code, file) {
    const usesBuffer = /\bBuffer\./.test(code);
    const usesClone = /\bsafeStructuredClone\b/.test(code) && !/function safeStructuredClone|import[^;]*safeStructuredClone/.test(code);
    // side-effect only imports
    code = code.replace(/^import\s+["'][^"']+["'];?[ \t]*$/gm, '');
    code = code.replace(/^import\s+([\s\S]*?)\s+from\s+["']([^"']+)["'];?\s*$/gm, (full, what, spec) => {
        const base = spec.split('/').pop().replace(/\.(ts|js)$/, '');
        const target = (spec.startsWith('.') || spec.startsWith('src/')) && LOCAL[base] ? LOCAL[base] : './shim.js';
        what = what.trim();
        if (what.startsWith('{')) {
            return `import ${what} from '${target}';`;
        }
        if (what.startsWith('* as ')) {
            return `import ${what} from '${target}';`;
        }
        // default import (possibly combined with named)
        const m = what.match(/^([A-Za-z_$][\w$]*)\s*(?:,\s*(\{[\s\S]*\}))?$/);
        if (!m) throw new Error(`Unhandled import in ${file}: ${full}`);
        const def = m[1];
        const named = m[2] ? m[2].slice(1, -1).trim() : '';
        const alias = DEFAULT_AS[def] ?? def;
        const parts = [alias === def ? def : `${alias} as ${def}`];
        if (named) parts.push(named);
        return `import { ${parts.join(', ')} } from '${target}';`;
    });
    // side-effect only imports
    code = code.replace(/^import\s+["'][^"']+["'];?\s*$/gm, '');
    const extra = [];
    if (usesBuffer) extra.push('Buffer');
    if (usesClone) extra.push('safeStructuredClone');
    if (extra.length) {
        code = `import { ${extra.join(', ')} } from './shim.js';\n` + code;
    }
    return code;
}

/** [file, find, replace] — every patch must match exactly once (or `all`). */
const PATCHES = [
    // Svelte rune: asset cache is refreshed by the bridge instead.
    ['parser.js', /\$effect\.root\(\(\)=>\{\n    \$effect\(\(\)=>\{[\s\S]*?\n    \}\);\n\}\);\n/, ''],
    // SHA-256 must also work on plain-HTTP LAN access, where crypto.subtle is missing.
    ['parser.js', `return Buffer.from(await crypto.subtle.digest("SHA-256", data)).toString('hex');`, 'return await sha256Hex(data);'],
    // Lua helper files are served from the extension folder.
    ['scriptings.js', "fetch('/lua/' + name)", 'fetch(luaFileUrl(name))'],
    // Python scripting is not available inside SillyTavern.
    ['scriptings.js', /constructor\(\)\{\n(\s+)this\.worker = new Worker\(new URL\('\.\/pyworker\.ts', import\.meta\.url\), \{\n\s+type: 'module'\n\s+\}\);/,
        "constructor(){\n$1throw new Error('Python scripting is not supported in SillyTavern');"],
    // One engine per (mode, code): with several Lua triggers (card + modules)
    // a single engine per mode would be torn down and rebuilt on every call.
    ['scriptings.js', 'let ScriptingEngineState = await getOrCreateEngineState(mode, type);',
        "let ScriptingEngineState = await getOrCreateEngineState(mode + '\\u0000' + engineCodeKey(code), type);"],
    // Fast path: text with nothing for the CBS parser to act on comes out
    // unchanged. Regex scripts re-parse the whole message (or a background
    // with thousands of CSS rules) once per script, so this matters a lot.
    ['parser.js', "    da = da.replace(/\\<(user|char|bot)\\>/gi, '{{$1}}');",
        "    if (typeof da === 'string' && da.indexOf('{{') === -1 && da.indexOf('{#') === -1 && !/<(?:user|char|bot)>/i.test(da)) {\n        return da;\n    }\n    da = da.replace(/\\<(user|char|bot)\\>/gi, '{{$1}}');"],
    // Every regex script re-parses the whole text with CBS, matched or not.
    // When the text is already a CBS fixed point (parsing returned it
    // unchanged, e.g. it only holds unknown {{...}}) and the script did not
    // change it, parsing it again would return the same: skip that.
    ['scripts.js', "                data = risuChatParser(data.replace(reg, outScript), {\n                    chatID: chatID,\n                    cbsConditions\n                });",
        "                const replaced = data.replace(reg, outScript);\n                if (replaced === cbsFixedPoint) {\n                    data = replaced;\n                } else {\n                    data = risuChatParser(replaced, {\n                        chatID: chatID,\n                        cbsConditions\n                    });\n                    cbsFixedPoint = data === replaced ? data : null;\n                }"],
    ['scripts.js', "    function executeScript(pscript) {", "    let cbsFixedPoint = null;\n    function executeScript(pscript) {"],
    // Inspector "Run it and watch": record which RisuAI Lua APIs a script calls.
    ['scriptings.js', "                declareAPI = (name, func)=>{\n                    luaEngine.global.set(name, func);\n                };",
        "                declareAPI = (name, func)=>{\n                    luaEngine.global.set(name, (...args)=>{\n                        globalThis.__risuLuaApi?.(name, args);\n                        return func(...args);\n                    });\n                };"],
    // Timing hooks for the performance report (wrappers appended below).
    ['triggers.js', 'export async function runTrigger(char, mode, arg) {', 'async function __runTriggerImpl(char, mode, arg) {'],
    ['scriptings.js', 'export async function runScripted(code, arg) {', 'async function __runScriptedImpl(code, arg) {'],
    ['scriptings.js', "console.log('Creating new Lua engine for mode:', mode);", "perfAdd('Lua engine started', 0);"],
    // Lorebook inspector: record why each entry was activated.
    ['lorebook.js', '    let matchTimes = 0;\n    while(matching){\n        matching = false;',
        '    let matchTimes = 0;\n    let __round = 0;\n    while(matching){\n        __round++;\n        matching = false;'],
    ['lorebook.js', "            if (!activated || forceState !== 'none' || fullLore[i].alwaysActive) {} else {",
        "            const __mStart = matchLog.length;\n            if (!activated || forceState !== 'none' || fullLore[i].alwaysActive) {} else {"],
    ['lorebook.js', '                    inject: inject ?? null\n                });',
        '                    inject: inject ?? null,\n                    __why: {\n                        index: i,\n                        round: __round,\n                        always: !!fullLore[i].alwaysActive,\n                        forced: forceState,\n                        matches: matchLog.slice(__mStart),\n                        scanDepth,\n                        chatLen: currentChat.length,\n                        key: fullLore[i].key ?? \'\',\n                        secondkey: fullLore[i].selective ? fullLore[i].secondkey ?? \'\' : \'\'\n                    }\n                });'],
    ['lorebook.js', '        actives: activesResorted.reverse(),\n        matchLog: matchLog', '        actives: activesResorted.reverse(),\n        matchLog: matchLog,\n        __all: actives,\n        __budget: loreToken'],
    ['lorebook.js', "    console.log('loreinjectionLores', loreinjectionLores);\n", ''],
    // Speed (same results): big lorebooks (modules with thousands of entries)
    // made every entry lowercase every message and every recursively added
    // entry again, look up activated entries in an array, and wait for one
    // tokenizer request per activated entry, one after another. Here the
    // cleaned-up texts are cached, the lookup is a Set, the token counts are
    // requested together after the scan, and the scan lets the page breathe.
    ['lorebook.js', '    let recursivePrompt = [];',
        '    let recursivePrompt = [];\n    const __lowerCache = new Map();\n    const __lower = (s)=>{\n        let v = __lowerCache.get(s);\n        if (v === undefined) {\n            v = s.toLocaleLowerCase().replace(/\\{\\{\\/\\/(.+?)\\}\\}/g, \'\').replace(/\\{\\{comment:(.+?)\\}\\}/g, \'\');\n            __lowerCache.set(s, v);\n        }\n        return v;\n    };\n    const __noSpaceCache = new Map();\n    const __noSpace = (s)=>{\n        let v = __noSpaceCache.get(s);\n        if (v === undefined) {\n            v = s.replace(/ /g, \'\');\n            __noSpaceCache.set(s, v);\n        }\n        return v;\n    };\n    const __wordsCache = new Map();\n    const __words = (s)=>{\n        let v = __wordsCache.get(s);\n        if (v === undefined) {\n            v = new Set(s.split(\' \'));\n            __wordsCache.set(s, v);\n        }\n        return v;\n    };\n    const __activated = new Set();\n    let __breath = performance.now();'],
    ['lorebook.js', /                prompt: m\.prompt\.toLocaleLowerCase\(\)\.replace\([^\n]*\n                data: m\.data\.toLocaleLowerCase\(\)\.replace\([^\n]*/,
        '                prompt: __lower(m.prompt),\n                data: __lower(m.data)'],
    ['lorebook.js', "                const splited = mText.split(' ');", '                const splited = __words(mText);'],
    ['lorebook.js', '                    if (splited.includes(key.toLocaleLowerCase())) {', '                    if (splited.has(key.toLocaleLowerCase())) {'],
    ['lorebook.js', "                mText = mText.replace(/ /g, '');", '                mText = __noSpace(mText);'],
    ['lorebook.js', '            if (activatedIndexes.includes(i)) {\n                continue;\n            }',
        '            if (__activated.has(i)) {\n                continue;\n            }\n            if (performance.now() - __breath > 40) {\n                await new Promise((r)=>setTimeout(r, 0));\n                __breath = performance.now();\n            }'],
    ['lorebook.js', '                        if (!activatedIndexes.includes(j)) {', '                        if (!__activated.has(j)) {'],
    ['lorebook.js', '                activatedIndexes.push(i);', '                activatedIndexes.push(i);\n                __activated.add(i);'],
    ['lorebook.js', /                    tokens: await tokenize\(risuChatParser\(content, \{\n                        chara: char\n                    \}\)\),/,
        '                    tokens: 0,\n                    __tokenText: risuChatParser(content, {\n                        chara: char\n                    }),'],
    ['lorebook.js', '    const activesSorted = actives.sort((a, b)=>{',
        '    await countLoreTokens(actives);\n    const activesSorted = actives.sort((a, b)=>{'],
    // Logged once per message per render.
    ['scripts.js', "console.log('Trigger time', performance.now() - perf);", ''],
];

function applyPatches(name, code) {
    for (const [file, find, repl] of PATCHES) {
        if (file !== name) continue;
        const before = code;
        code = typeof find === 'string' ? code.replace(find, repl) : code.replace(find, repl);
        if (before === code) throw new Error(`Patch did not apply in ${name}: ${String(find).slice(0, 80)}`);
    }
    return code;
}

const header = (src) => `// Ported from RisuAI (https://github.com/kwaroran/Risuai) ${src}\n// Licensed under GPL-3.0; distributed here as part of an AGPL-3.0 work.\n// Generated by tools/port.mjs — edit the shim, not this file.\n`;

for (const [src, dst] of Object.entries(FILES)) {
    const raw = fs.readFileSync(path.join(SRC, src), 'utf8');
    let code = stripTypeScriptTypes(raw, { mode: 'transform' });
    code = rewriteImports(code, src);
    code = applyPatches(dst, code);
    if (dst === 'parser.js') {
        code = code.replace("from './shim.js';", "from './shim.js';\nimport { sha256Hex } from './shim.js';");
        // Used by the macro shield to tell RisuAI CBS apart from SillyTavern macros.
        code += `\nexport function isRisuCBSName(name) {\n    initMatcher();\n    return matcherMap.has(String(name).toLocaleLowerCase().replace(/[\\s_-]/g, ''));\n}\n`;
    }
    if (dst === 'scriptings.js') {
        code = code.replace("from './shim.js';", "from './shim.js';\nimport { luaFileUrl } from './shim.js';");
        code = code.replace("from './shim.js';", "from './shim.js';\nimport { perfAdd } from './shim.js';");
        code += `\nexport async function runScripted(code, arg) {\n    const t = performance.now();\n    const stack = (globalThis.__risuRunStack ??= []);\n    const label = \`Lua "\${arg?.mode ?? 'manual'}"\`;\n    stack.push(label);\n    globalThis.__risuStageStep?.(label);\n    try {\n        return await __runScriptedImpl(code, arg);\n    } finally {\n        stack.splice(stack.lastIndexOf(label), 1);\n        perfAdd('Lua ' + (arg?.mode ?? 'manual'), performance.now() - t);\n    }\n}\n`;
        code += `\nfunction engineCodeKey(code) {\n    let h = 2166136261;\n    for (let i = 0; i < code.length; i++) { h ^= code.charCodeAt(i); h = Math.imul(h, 16777619); }\n    return code.length + ':' + (h >>> 0).toString(36);\n}\n`;
    }
    if (dst === 'lorebook.js') {
        code += `\n/** Token counts for the activated entries, a few requests at a time (they used to go one by one). */\nasync function countLoreTokens(actives) {\n    let next = 0;\n    const worker = async ()=>{\n        while (next < actives.length) {\n            const a = actives[next++];\n            a.tokens = a.__tokenText ? await tokenize(a.__tokenText) : 0;\n            delete a.__tokenText;\n        }\n    };\n    await Promise.all(Array.from({ length: Math.min(6, actives.length) }, worker));\n}\n`;
    }
    if (dst === 'triggers.js') {
        code = code.replace("from './shim.js';", "from './shim.js';\nimport { perfAdd } from './shim.js';");
        code += `\nexport async function runTrigger(char, mode, arg) {\n    const t = performance.now();\n    const stack = (globalThis.__risuRunStack ??= []);\n    stack.push(\`trigger "\${mode}"\`);\n    globalThis.__risuStageStep?.(\`trigger "\${mode}"\`);\n    try {\n        return await __runTriggerImpl(char, mode, arg);\n    } finally {\n        stack.splice(stack.lastIndexOf(\`trigger "\${mode}"\`), 1);\n        perfAdd('trigger ' + mode, performance.now() - t);\n    }\n}\n`;
    }
    fs.writeFileSync(path.join(EXT, 'risu', dst), header(src) + code);
    console.log('ported', src, '->', dst);
}
