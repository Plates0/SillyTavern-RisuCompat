// Variables: the bot's chat variables for the open chat, with their defaults.
// Values can be changed or reset; changes go through the RisuAI runtime, so
// scripts, display and SillyTavern's {{getvar}} all see them.

import { getCurrentSTCharacter, getRisuData, withRisu, isRisuBot } from './bridge.js';
import { getSettings } from './settings.js';
import { parseKeyValue } from '../risu/shim.js';
import { rerenderAllSoon } from './render.js';

const ctx = () => SillyTavern.getContext();
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

/** Rows for the open chat: every set or defaulted variable. */
export function variableRows(rd = getRisuData(getCurrentSTCharacter()), state = ctx().chatMetadata?.risu_scriptstate ?? {}) {
    const defaults = new Map();
    for (const [k, v] of [...parseKeyValue(rd?.defaultVariables ?? ''), ...parseKeyValue(getSettings().templateDefaultVariables ?? '')]) if (!defaults.has(k)) defaults.set(k, v);
    const names = new Set([...defaults.keys(), ...Object.keys(state).filter(k => k.startsWith('$')).map(k => k.slice(1))]);
    return [...names].sort((a, b) => a.localeCompare(b)).map(name => {
        const raw = state['$' + name];
        const set = raw !== undefined && raw !== null;
        const def = defaults.has(name) ? defaults.get(name) : null;
        return { name, value: set ? String(raw) : def ?? '', def, set, changed: set && String(raw) !== def };
    });
}

/** Sets (value given) or clears (null: back to the default) chat variables: [[name, value], …]. */
export async function writeVariables(changes) {
    await withRisu(async (db) => {
        const char = db.characters[0];
        const chat = char.chats[char.chatPage];
        chat.scriptstate ??= {};
        for (const [name, value] of changes) {
            if (value === null) delete chat.scriptstate['$' + name];
            else chat.scriptstate['$' + name] = String(value);
        }
    });
    const cleared = changes.filter(([, v]) => v === null).map(([n]) => n);
    if (cleared.length) {
        // also forget SillyTavern's copy, or it would come back
        const meta = ctx().chatMetadata ?? {};
        for (const name of cleared) {
            delete meta.risu_scriptstate?.['$' + name];
            if (meta.risu_var_mirror?.[name] !== undefined) { delete meta.variables?.[name]; delete meta.risu_var_mirror[name]; }
        }
        await ctx().saveMetadata?.();
    }
    rerenderAllSoon(0);
}
export const writeVariable = (name, value) => writeVariables([[name, value]]);

export async function openVariables() {
    const c = ctx();
    const char = getCurrentSTCharacter();
    if (!char || !isRisuBot(char)) { globalThis.toastr?.info('Open a chat with a RisuAI bot first.'); return; }
    const wrap = document.createElement('div');
    wrap.className = 'risu-vars';
    wrap.innerHTML = `<h3>Variables · ${esc(char.name)}</h3>
<p class="risu-vars-note">The bot's variables in this chat. Change values, then press <b>Save</b>. <i class="fa-solid fa-rotate-left"></i> puts one back to the bot's default.</p>
<div class="risu-vars-bar"><input type="search" class="text_pole risu-vars-filter" placeholder="Search…">
  <label class="checkbox_label"><input type="checkbox" class="risu-vars-changed"><span>Only changed</span></label>
  <div class="menu_button menu_button_icon risu-vars-refresh" title="Reload the values"><i class="fa-solid fa-arrows-rotate"></i></div></div>
<div class="risu-vars-list"></div>
<div class="risu-vars-bar"><input type="text" class="text_pole risu-vars-newname" placeholder="new variable"><input type="text" class="text_pole risu-vars-newval" placeholder="value">
  <div class="menu_button menu_button_icon risu-vars-add"><i class="fa-solid fa-plus"></i><span>Add</span></div>
  <div class="menu_button menu_button_icon risu-vars-resetall" title="Put every variable back to the bot's defaults"><i class="fa-solid fa-rotate-left"></i><span>Reset all</span></div></div>
<div class="risu-vars-savebar"><span class="risu-vars-status"></span>
  <div class="menu_button menu_button_icon risu-vars-save disabled"><i class="fa-solid fa-floppy-disk"></i><span>Save</span></div></div>`;
    const list = wrap.querySelector('.risu-vars-list');
    const filter = wrap.querySelector('.risu-vars-filter');
    const onlyChanged = wrap.querySelector('.risu-vars-changed');
    // edits wait here until Save: name → new value, or null (back to the default)
    const pending = new Map();
    const saveBtn = wrap.querySelector('.risu-vars-save');
    const status = wrap.querySelector('.risu-vars-status');
    const showPending = (msg = '') => {
        saveBtn.classList.toggle('disabled', !pending.size);
        saveBtn.querySelector('span').textContent = pending.size ? `Save (${pending.size})` : 'Save';
        status.textContent = msg || (pending.size ? `${pending.size} unsaved change${pending.size === 1 ? '' : 's'}` : '');
        status.classList.toggle('risu-vars-ok', !!msg);
    };
    const withPending = () => {
        const rows = variableRows();
        const byName = new Map(rows.map(r => [r.name, r]));
        for (const [name, v] of pending) {
            const r = byName.get(name) ?? { name, def: null, set: false };
            const value = v === null ? (r.def ?? '') : v;
            const set = v !== null;
            const row = { ...r, value, set, changed: set && value !== r.def, unsaved: true, gone: v === null && r.def === null };
            if (byName.has(name)) rows[rows.indexOf(r)] = row; else rows.push(row);
            byName.set(name, row);
        }
        return rows.sort((a, b) => a.name.localeCompare(b.name));
    };
    const draw = () => {
        const q = filter.value.trim().toLowerCase();
        const rows = withPending().filter(r => !r.gone).filter(r => (!q || r.name.toLowerCase().includes(q) || r.value.toLowerCase().includes(q)) && (!onlyChanged.checked || r.changed || (r.set && r.def === null)));
        list.innerHTML = rows.length ? rows.map(r => `<div class="risu-var-row${r.changed ? ' risu-var-changed' : ''}${r.unsaved ? ' risu-var-unsaved' : ''}" data-name="${esc(r.name)}">
  <div class="risu-var-name" title="${esc(r.name)}">${esc(r.name)}${r.def === null ? '<small> · no default</small>' : r.changed ? `<small> · default ${esc(r.def.length > 40 ? r.def.slice(0, 40) + '…' : r.def)}</small>` : r.set ? '' : '<small> · default</small>'}</div>
  <input type="text" class="text_pole risu-var-value" value="${esc(r.value)}">
  <div class="menu_button menu_button_icon risu-var-reset${r.set ? '' : ' disabled'}" title="${r.def === null ? 'Remove' : 'Back to the default'}"><i class="fa-solid ${r.def === null ? 'fa-trash-can' : 'fa-rotate-left'}"></i></div>
</div>`).join('') : `<p class="risu-vars-note">${q || onlyChanged.checked ? 'Nothing matches.' : 'This bot has no variables yet.'}</p>`;
    };
    draw();
    showPending();
    const mark = (name, value) => {
        const saved = variableRows().find(r => r.name === name);
        const same = value === null ? !saved?.set : saved?.set && saved.value === value;
        if (same) pending.delete(name); else pending.set(name, value);
        showPending();
    };
    const saveAll = async () => {
        if (!pending.size) return true;
        const n = pending.size;
        try {
            await writeVariables([...pending]);
            pending.clear();
            draw();
            showPending(`✓ Saved ${n} change${n === 1 ? '' : 's'}`);
            globalThis.toastr?.success(`Saved ${n} variable${n === 1 ? '' : 's'}.`, 'RisuAI', { timeOut: 2000 });
            return true;
        } catch (e) {
            globalThis.toastr?.error(e.message ?? String(e), 'RisuAI variables');
            return false;
        }
    };
    saveBtn.addEventListener('click', () => { if (!saveBtn.classList.contains('disabled')) saveAll(); });
    list.addEventListener('input', (e) => {
        const input = e.target.closest('.risu-var-value');
        if (!input) return;
        const row = input.closest('.risu-var-row');
        mark(row.dataset.name, input.value);
        row.classList.toggle('risu-var-unsaved', pending.has(row.dataset.name));
    });
    list.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.closest('.risu-var-value')) { e.preventDefault(); e.target.blur(); } });
    list.addEventListener('click', (e) => {
        const b = e.target.closest('.risu-var-reset');
        if (b && !b.classList.contains('disabled')) { mark(b.closest('.risu-var-row').dataset.name, null); draw(); }
    });
    filter.addEventListener('input', draw);
    onlyChanged.addEventListener('change', draw);
    wrap.querySelector('.risu-vars-refresh').addEventListener('click', draw);
    wrap.querySelector('.risu-vars-add').addEventListener('click', async () => {
        const n = wrap.querySelector('.risu-vars-newname'), v = wrap.querySelector('.risu-vars-newval');
        const name = n.value.trim();
        if (!name) return;
        mark(name, v.value);
        n.value = ''; v.value = '';
        draw();
    });
    wrap.querySelector('.risu-vars-resetall').addEventListener('click', async () => {
        const set = variableRows().filter(r => r.set);
        if (!set.length) return;
        const ok = await c.callGenericPopup(`Put all ${set.length} variables of this chat back to the bot's defaults? Variables without a default are removed. This can't be undone.`, c.POPUP_TYPE.CONFIRM);
        if (!ok) return;
        try { await writeVariables(set.map(r => [r.name, null])); pending.clear(); showPending('✓ Reset to the defaults'); } catch (e) { globalThis.toastr?.error(e.message ?? String(e), 'RisuAI variables'); }
        draw();
    });
    // closing with unsaved changes asks first: leave them, or go back and save
    const onClosing = async () => {
        if (!pending.size) return true;
        const n = pending.size;
        const leave = await c.callGenericPopup(`You have ${n} unsaved change${n === 1 ? '' : 's'}. Leave without saving?`, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Leave without saving', cancelButton: 'Go back' });
        return !!leave;
    };
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close', allowVerticalScrolling: true, onClosing });
}
