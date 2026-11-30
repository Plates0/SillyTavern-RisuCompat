// A small pill at the top of the chat while the bot's scripts wait for the
// AI (auxiliary models, or extra requests to the main model): so a slow
// status panel or memory update doesn't look like a frozen page.

import { getSettings } from './settings.js';

const active = new Map(); // id → { label, at }
let nextId = 1;
let pill = null;
let timer = 0;
let hideTimer = 0;

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

function ensurePill() {
    if (pill?.isConnected) return pill;
    pill = document.createElement('div');
    pill.id = 'risu-request-pill';
    pill.className = 'risu-request-pill';
    pill.setAttribute('role', 'status');
    pill.setAttribute('aria-live', 'polite');
    document.body.append(pill);
    return pill;
}

function draw() {
    if (!active.size) return;
    const el = ensurePill();
    const list = [...active.values()];
    const oldest = Math.min(...list.map(r => r.at));
    const secs = Math.floor((Date.now() - oldest) / 1000);
    const label = list.length === 1 ? list[0].label : `${list.length} requests`;
    el.className = 'risu-request-pill';
    el.innerHTML = `<span class="risu-request-spin"></span><span>Waiting for the AI · ${esc(label)}${secs >= 2 ? ` · ${secs}s` : ''}</span>`;
    el.title = list.map(r => r.label).join('\n');
}

/**
 * Shows the pill until the returned function is called with the outcome:
 * done(true) hides it, done(false, message) shows the failure for a moment.
 */
export function requestStarted(label) {
    if (getSettings().showRequestPill === false || typeof document === 'undefined') return () => { };
    const id = nextId++;
    active.set(id, { label, at: Date.now() });
    clearTimeout(hideTimer);
    draw();
    if (!timer) timer = setInterval(draw, 1000);
    const done = (ok = true, message = '') => {
        if (!active.delete(id)) return;
        if (!active.size) { clearInterval(timer); timer = 0; }
        if (!ok) {
            const el = ensurePill();
            el.className = 'risu-request-pill risu-request-failed';
            el.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i><span>Request failed · ${esc(label)}${message ? `: ${esc(String(message).slice(0, 120))}` : ''}</span>`;
            el.title = String(message ?? '');
            clearTimeout(hideTimer);
            hideTimer = setTimeout(() => { if (!active.size) pill?.remove(); else draw(); }, 6000);
            return;
        }
        if (active.size) draw();
        else pill?.remove();
    };
    // retries / fallback: say so on the pill
    done.relabel = (text) => { const r = active.get(id); if (r) { r.label = text; draw(); } };
    return done;
}

export const _test = { active: () => active.size };
