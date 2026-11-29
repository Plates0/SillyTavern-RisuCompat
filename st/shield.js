// Keeps SillyTavern's macro engine away from RisuAI CBS syntax.
//
// SillyTavern 1.19's macro engine treats `{{#if}}…{{/if}}` as its own `if`
// block, keeps RisuAI-only macros as raw (truthy) text, and resolves
// `{{getvar}}` without the bot's default variables. Worse, it writes the
// processed greeting back into the chat. For RisuAI characters, a
// pre-processor hides every CBS RisuAI understands behind private-use
// sentinels; a post-processor restores them so RisuAI's own parser (render
// time and final prompt pass) handles them with the right semantics.

import { isRisuCBSName } from '../risu/parser.js';
import { isActive } from './bridge.js';
import { getSettings } from './settings.js';

const OPEN = '';
const CLOSE = '';
// Macros SillyTavern resolves identically; leaving them avoids raw {{user}} in ST UI.
const PASS_THROUGH = new Set(['char', 'user']);
// Asset/inlay tags are handled outside RisuAI's macro table.
const RISU_TAGS = new Set(['raw', 'path', 'img', 'image', 'video', 'audio', 'bgm', 'bg', 'emotion', 'asset', 'video-img', 'source', 'inlay', 'inlayed', 'inlayeddata', 'position', 'slot', 'arg']);

function macroName(content) {
    const c = content.replace(/^\s+/, '');
    if (!c) return '';
    if (/^[#/:?]/.test(c) && !c.startsWith('//')) return c[0];
    const m = c.match(/^([^\s:}]+)/);
    return m ? m[1] : '';
}

function shouldShield(content) {
    const name = macroName(content);
    if (!name) return false;
    if (name === '#' || name === '/' || name === ':' || name === '?') return true; // blocks, {{? math}}
    if (PASS_THROUGH.has(name.toLowerCase())) return false;
    if (RISU_TAGS.has(name.toLowerCase())) return true;
    return isRisuCBSName(name);
}

/** Replaces the braces of RisuAI macros with sentinels (handles nesting). */
export function shieldText(text) {
    if (typeof text !== 'string' || !text.includes('{{')) return text;
    const chars = text.split('');
    const stack = [];
    for (let i = 0; i < text.length - 1; i++) {
        if (text[i] === '{' && text[i + 1] === '{') {
            stack.push(i);
            i++;
        } else if (text[i] === '}' && text[i + 1] === '}' && stack.length) {
            const start = stack.pop();
            // Only the macro's name matters: don't copy whole (possibly huge) blocks.
            const inner = text.slice(start + 2, Math.min(i, start + 2 + 96));
            if (shouldShield(inner)) {
                chars[start] = OPEN; chars[start + 1] = '';
                chars[i] = CLOSE; chars[i + 1] = '';
            }
            i++;
        }
    }
    return chars.join('');
}

export function unshieldText(text) {
    if (typeof text !== 'string') return text;
    if (!text.includes(OPEN) && !text.includes(CLOSE)) return text;
    return text.replaceAll(OPEN, '{{').replaceAll(CLOSE, '}}');
}

let installed = false;
export function installMacroShield() {
    if (installed) return true;
    const engine = SillyTavern.getContext().macros?.engine;
    if (!engine?.addPreProcessor) return false;
    engine.addPreProcessor((text) => {
        try { return getSettings().enabled && isActive() ? shieldText(text) : text; }
        catch { return text; }
    }, { priority: 0, source: 'risu-compat' });
    engine.addPostProcessor((text) => unshieldText(text), { priority: 1000, source: 'risu-compat' });
    installed = true;
    return true;
}

export function isMacroEngineExperimental() {
    return !!SillyTavern.getContext().powerUserSettings?.experimental_macro_engine;
}
