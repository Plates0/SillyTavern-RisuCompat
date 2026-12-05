// Feature hub: one place for all of the extension's tools, reachable from a
// floating button (drag it anywhere), an edge tab (slides up and down), or a
// single entry in the wand menu.

import { isPaused, resumeBot } from './freeze.js';
import { getSettings, saveSettings } from './settings.js';
import { getCurrentSTCharacter, getRisuData, isRisuBot } from './bridge.js';

let features = [];
const DEVICE_HELP = 'The screen button next to ? switches how bots\' floating UI (shops, menus, status panels) is laid out on this device. Desktop: as on a computer. Phone/tablet: kept inside the chat area, so it isn\'t hidden behind the top bar, the input bar or the browser\'s toolbars. Each device remembers its own choice; desktop is the default.';
const HUB_OPTIONS_HELP = 'Show as: a floating button you can drag anywhere, an edge tab that slides up and down the side of the screen, both, or neither (then use "RisuAI tools" in the wand menu). Tab side puts the tab on the left or right. Lock position stops the button and tab from moving when touched by accident. "Also list everything in the wand menu" adds every tool there as well.';
let btn = null, tab = null, panel = null;

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

// Positions are per device (a phone and a PC have different screens), so they
// live in this browser's storage, as fractions of the screen.
function loadPos(key) { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } }
function savePos(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { } }
const BTN_KEY = 'risuCompat.hubButton', TAB_KEY = 'risuCompat.hubTab', DEVICE_KEY = 'risuCompat.device';

/** Desktop or mobile layout for bot UI; chosen per device (this browser), desktop by default. */
export function getDevice() { try { return localStorage.getItem(DEVICE_KEY) === 'mobile' ? 'mobile' : 'desktop'; } catch { return 'desktop'; } }
export function setDevice(d) { try { localStorage.setItem(DEVICE_KEY, d === 'mobile' ? 'mobile' : 'desktop'); } catch { } applyDevice(); }
export function applyDevice() { document.body.classList.toggle('risu-device-mobile', getDevice() === 'mobile'); }
const DEVICE_LOOK = {
    desktop: { icon: 'fa-desktop', title: 'Layout: desktop (tap for phone/tablet)' },
    mobile: { icon: 'fa-mobile-screen', title: 'Layout: phone/tablet (tap for desktop)' },
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const isRisuChat = () => { try { return isRisuBot(getCurrentSTCharacter()); } catch { return false; } };

/**
 * Makes an element draggable (both axes, or only up and down). A short press
 * without movement counts as a tap.
 */
function draggable(el, { vertical = false, onTap, onDrop }) {
    let start = null, moved = false;
    el.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        const r = el.getBoundingClientRect();
        start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
        moved = false;
        try { el.setPointerCapture(e.pointerId); } catch { }
    });
    el.addEventListener('pointermove', (e) => {
        if (!start) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (!moved && Math.hypot(dx, dy) < 6) return;
        if (getSettings().hubLocked) { start.slid = true; return; } // locked: a slide is neither a move nor a tap
        moved = true;
        el.classList.add('risu-hub-dragging');
        const r = el.getBoundingClientRect();
        const top = clamp(start.top + dy, 0, window.innerHeight - r.height);
        el.style.top = `${top}px`;
        if (!vertical) { el.style.left = `${clamp(start.left + dx, 0, window.innerWidth - r.width)}px`; el.style.right = 'auto'; }
    });
    const end = (e) => {
        if (!start) return;
        const slid = start.slid;
        start = null;
        el.classList.remove('risu-hub-dragging');
        if (moved) onDrop?.(); else if (e.type === 'pointerup' && !slid) onTap?.();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onTap?.(); } });
}

function placeButton() {
    if (!btn) return;
    const p = loadPos(BTN_KEY) ?? { x: 1, y: 0.62 };
    const w = btn.offsetWidth || 44, h = btn.offsetHeight || 44;
    btn.style.left = `${clamp(p.x * (window.innerWidth - w), 0, window.innerWidth - w)}px`;
    btn.style.top = `${clamp(p.y * (window.innerHeight - h), 0, window.innerHeight - h)}px`;
    btn.style.right = 'auto';
}

function placeTab() {
    if (!tab) return;
    const side = getSettings().hubTabSide === 'left' ? 'left' : 'right';
    tab.classList.toggle('risu-hub-tab-left', side === 'left');
    tab.style.left = side === 'left' ? '0' : 'auto';
    tab.style.right = side === 'right' ? '0' : 'auto';
    const y = loadPos(TAB_KEY) ?? 0.4;
    const h = tab.offsetHeight || 56;
    tab.style.top = `${clamp(y * (window.innerHeight - h), 0, window.innerHeight - h)}px`;
}

function makeButton() {
    btn = document.createElement('div');
    btn.id = 'risu-hub-button';
    btn.className = 'risu-hub-button';
    btn.tabIndex = 0;
    btn.title = 'RisuAI tools (drag to move)';
    btn.innerHTML = '<span class="risu-hub-r">R</span>';
    document.body.append(btn);
    draggable(btn, {
        onTap: () => toggleHub(btn),
        onDrop: () => {
            const r = btn.getBoundingClientRect();
            savePos(BTN_KEY, { x: r.left / Math.max(1, window.innerWidth - r.width), y: r.top / Math.max(1, window.innerHeight - r.height) });
            placeButton();
        },
    });
    placeButton();
}

function makeTab() {
    tab = document.createElement('div');
    tab.id = 'risu-hub-tab';
    tab.className = 'risu-hub-tab';
    tab.tabIndex = 0;
    tab.title = 'RisuAI tools (slide up or down to move)';
    tab.innerHTML = '<span class="risu-hub-r">R</span>';
    document.body.append(tab);
    draggable(tab, {
        vertical: true,
        onTap: () => toggleHub(tab),
        onDrop: () => {
            const r = tab.getBoundingClientRect();
            savePos(TAB_KEY, r.top / Math.max(1, window.innerHeight - r.height));
            placeTab();
        },
    });
    placeTab();
}

function updateLockLook() {
    const locked = !!getSettings().hubLocked;
    for (const el of [btn, tab]) {
        if (!el) continue;
        el.classList.toggle('risu-hub-locked', locked);
        el.title = locked ? 'RisuAI tools (position locked)' : el === btn ? 'RisuAI tools (drag to move)' : 'RisuAI tools (slide up or down to move)';
    }
}

/** Shows the button and/or tab the settings ask for. */
export function updateHub() {
    const s = getSettings();
    const mode = s.enabled === false ? 'menu' : s.hubMode;
    const wantBtn = mode === 'button' || mode === 'both';
    const wantTab = mode === 'tab' || mode === 'both';
    if (wantBtn && !btn) makeButton();
    if (!wantBtn && btn) { btn.remove(); btn = null; }
    if (wantTab && !tab) makeTab();
    if (!wantTab && tab) { tab.remove(); tab = null; }
    placeTab();
    updateLockLook();
}

let reposition = null;
let vpTimer = 0;
function onViewport() { clearTimeout(vpTimer); vpTimer = setTimeout(() => reposition?.(), 60); }

export function closeHub() {
    panel?.remove();
    panel = null;
    reposition = null;
    window.visualViewport?.removeEventListener('resize', onViewport);
    window.removeEventListener('resize', onViewport);
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
}

function outside(e) {
    if (!panel) return;
    if (panel.contains(e.target) || btn?.contains(e.target) || tab?.contains(e.target)) return;
    closeHub();
}
function onKey(e) { if (e.key === 'Escape') closeHub(); }

function toggleHub(anchor) {
    if (panel) { closeHub(); return; }
    openHub(anchor);
}

/** Opens the hub next to `anchor` (the button or tab), or in the middle of the screen. */
export function openHub(anchor = null) {
    closeHub();
    const s = getSettings();
    const risu = isRisuChat();
    const paused = isPaused(getCurrentSTCharacter()?.avatar);
    panel = document.createElement('div');
    panel.id = 'risu-hub';
    panel.className = 'risu-hub';
    panel.setAttribute('role', 'dialog');
    panel.innerHTML = `
<div class="risu-hub-head"><b>RisuAI</b><span class="risu-hub-sub">${risu ? esc(getCurrentSTCharacter()?.name ?? '') : 'not a RisuAI chat'}</span>
  <div class="menu_button menu_button_icon risu-hub-device" title="${DEVICE_LOOK[getDevice()].title}"><i class="fa-solid ${DEVICE_LOOK[getDevice()].icon}"></i></div>
  <div class="menu_button menu_button_icon risu-hub-help-btn" title="What each button does"><i class="fa-solid fa-question"></i></div>
  <div class="menu_button menu_button_icon risu-hub-close" title="Close"><i class="fa-solid fa-xmark"></i></div></div>
<div class="risu-hub-help" style="display:none">
  <div class="risu-hub-help-intro">Tap <i class="fa-solid fa-question"></i> again to go back to the buttons. Tools under <b>This bot</b> work on the RisuAI bot of the open chat; they're greyed out in other chats.</div>
  ${[...features.filter(f => f.bot), ...features.filter(f => !f.bot)].map(f => `<div class="risu-hub-help-row"><i class="fa-solid ${f.icon}"></i><div><b>${esc(f.label)}</b><div>${esc(f.help ?? f.desc ?? '')}</div></div></div>`).join('')}
  <div class="risu-hub-help-row"><i class="fa-solid fa-desktop"></i><div><b>Desktop / phone layout</b><div>${esc(DEVICE_HELP)}</div></div></div>
  <div class="risu-hub-help-row"><i class="fa-solid fa-gear"></i><div><b>Options at the bottom</b><div>${esc(HUB_OPTIONS_HELP)}</div></div></div>
</div>
<div class="risu-hub-main">
${paused ? `<div class="risu-hub-paused"><i class="fa-solid fa-circle-pause"></i><span>RisuAI is paused for this bot because the page stopped responding last time. Its messages show as plain text and its scripts don't run.</span><div class="menu_button risu-hub-resume">Turn back on</div></div>` : ''}
${[['This bot', true], ['General', false]].map(([title, bot]) => `<div class="risu-hub-title">${title}</div>
<div class="risu-hub-grid${bot ? '' : ' risu-hub-grid4'}">${features.map((f, i) => {
        if (!!f.bot !== bot) return '';
        const off = f.needsBot && !risu;
        return `<div class="risu-hub-item${off ? ' risu-hub-off' : ''}" data-i="${i}" tabindex="0" title="${esc(f.desc ?? f.label)}${off ? ' (open a chat with a RisuAI bot first)' : ''}">
  <i class="fa-solid ${f.icon}"></i><span>${esc(f.label)}</span></div>`;
    }).join('')}</div>`).join('')}
<div class="risu-hub-foot">
  <label>Show as <select class="text_pole risu-hub-mode">
    <option value="button">Floating button</option><option value="tab">Edge tab</option><option value="both">Both</option><option value="menu">Wand menu only</option>
  </select></label>
  <label class="risu-hub-sidewrap">Tab side <select class="text_pole risu-hub-side"><option value="right">Right</option><option value="left">Left</option></select></label>
  <label class="checkbox_label risu-hub-lockwrap"><input type="checkbox" class="risu-hub-lock"><span><i class="fa-solid fa-lock"></i> Lock position</span></label>
  <label class="checkbox_label"><input type="checkbox" class="risu-hub-all"><span>Also list everything in the wand menu</span></label>
</div></div>`;
    document.body.append(panel);
    const mode = panel.querySelector('.risu-hub-mode');
    const side = panel.querySelector('.risu-hub-side');
    const all = panel.querySelector('.risu-hub-all');
    mode.value = s.hubMode;
    side.value = s.hubTabSide === 'left' ? 'left' : 'right';
    all.checked = !!s.wandMenuAll;
    const lock = panel.querySelector('.risu-hub-lock');
    lock.checked = !!s.hubLocked;
    lock.addEventListener('change', () => { s.hubLocked = lock.checked; saveSettings(); updateLockLook(); });
    const showSide = () => {
        const tabShown = mode.value === 'tab' || mode.value === 'both';
        panel.querySelector('.risu-hub-sidewrap').style.display = tabShown ? '' : 'none';
        panel.querySelector('.risu-hub-lockwrap').style.display = mode.value === 'menu' ? 'none' : '';
    };
    showSide();
    mode.addEventListener('change', () => { s.hubMode = mode.value; saveSettings(); updateHub(); showSide(); position(); });
    side.addEventListener('change', () => { s.hubTabSide = side.value; saveSettings(); placeTab(); position(); });
    all.addEventListener('change', () => { s.wandMenuAll = all.checked; saveSettings(); onMenuChange?.(); });
    panel.querySelector('.risu-hub-close').addEventListener('click', closeHub);
    panel.querySelector('.risu-hub-resume')?.addEventListener('click', () => { closeHub(); resumeBot(getCurrentSTCharacter()?.avatar).catch(e => globalThis.toastr?.error(String(e?.message ?? e))); });
    const devBtn = panel.querySelector('.risu-hub-device');
    devBtn.addEventListener('click', () => {
        const next = getDevice() === 'mobile' ? 'desktop' : 'mobile';
        setDevice(next);
        devBtn.title = DEVICE_LOOK[next].title;
        devBtn.innerHTML = `<i class="fa-solid ${DEVICE_LOOK[next].icon}"></i>`;
        globalThis.toastr?.info(next === 'mobile' ? 'Phone/tablet layout: bot UI stays inside the chat area.' : 'Desktop layout.', 'RisuAI', { timeOut: 2500 });
    });
    const helpBtn = panel.querySelector('.risu-hub-help-btn');
    helpBtn.addEventListener('click', () => {
        const help = panel.querySelector('.risu-hub-help');
        const on = help.style.display === 'none';
        help.style.display = on ? '' : 'none';
        panel.querySelector('.risu-hub-main').style.display = on ? 'none' : '';
        helpBtn.classList.toggle('risu-hub-help-on', on);
        position();
    });
    const run = (el) => {
        const f = features[Number(el.dataset.i)];
        if (!f) return;
        if (f.needsBot && !isRisuChat()) { globalThis.toastr?.info('Open a chat with a RisuAI bot first.'); return; }
        closeHub();
        try { Promise.resolve(f.run()).catch(e => globalThis.toastr?.error(e?.message ?? String(e), f.label)); }
        catch (e) { globalThis.toastr?.error(e?.message ?? String(e), f.label); }
    };
    panel.addEventListener('click', (e) => { const el = e.target.closest('.risu-hub-item'); if (el) run(el); });
    panel.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const el = e.target.closest('.risu-hub-item'); if (el) run(el); } });

    const live = (a) => a && a.isConnected ? a : null;
    function position() {
        if (!panel) return;
        const a = live(anchor) ?? (anchor === tab ? null : live(btn)) ?? null;
        // The visible part of the page: on phones 100vh/innerHeight can include
        // the area behind the browser's toolbars (and the keyboard).
        const vv = window.visualViewport;
        const W = Math.min(window.innerWidth, vv?.width ?? Infinity), H = Math.min(window.innerHeight, vv?.height ?? Infinity), m = 8;
        const oy = vv?.offsetTop ?? 0, ox = vv?.offsetLeft ?? 0;
        panel.style.maxHeight = `${Math.max(120, H - 2 * m)}px`;
        const pw = panel.offsetWidth, ph = Math.min(panel.offsetHeight, H - 2 * m);
        let left, top;
        if (!a) { left = (W - pw) / 2; top = (H - ph) / 2; }
        else {
            const r = a.getBoundingClientRect();
            // beside the anchor, on the side with more room
            left = r.left + r.width / 2 > W / 2 ? r.left - pw - m : r.right + m;
            if (left < m || left + pw > W - m) left = clamp(r.left + r.width / 2 - pw / 2, m, W - pw - m);
            top = clamp(r.top + r.height / 2 - ph / 2, m, H - ph - m);
            // narrow screens: no room beside it, so above or below
            if (pw > W - r.width - 3 * m) top = r.top > H / 2 ? clamp(r.top - ph - m, m, H - ph - m) : clamp(r.bottom + m, m, H - ph - m);
        }
        panel.style.left = `${ox + clamp(left - ox, m, Math.max(m, W - pw - m))}px`;
        panel.style.top = `${oy + clamp(top - oy, m, Math.max(m, H - ph - m))}px`;
    }
    position();
    reposition = position;
    window.visualViewport?.addEventListener('resize', onViewport);
    window.addEventListener('resize', onViewport);
    setTimeout(() => {
        document.addEventListener('pointerdown', outside, true);
        document.addEventListener('keydown', onKey, true);
    }, 0);
    return panel;
}

let onMenuChange = null;
let resizeHooked = false;

/**
 * @param {{id:string, icon:string, label:string, desc?:string, needsBot?:boolean, run:Function}[]} list
 * @param {Function} menuChanged called when the "list everything in the wand menu" option changes
 */
export function installHub(list, menuChanged) {
    features = list;
    onMenuChange = menuChanged;
    applyDevice();
    updateHub();
    if (!resizeHooked) {
        resizeHooked = true;
        let t = 0;
        window.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { placeButton(); placeTab(); }, 100); });
    }
}

export const _test = { features: () => features, placeButton, placeTab };
