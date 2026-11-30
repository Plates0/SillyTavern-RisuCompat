// Server log: SillyTavern's terminal output in the browser (needs the small
// server plugin in server-plugin/risucompat-logs), plus the failed requests
// as the browser saw them, which works without it.

import { copyText } from '../lib/crypto.js';
import { recentFailures } from './requestlog.js';

const ctx = () => SillyTavern.getContext();
const URL_BASE = '/api/plugins/risucompat-logs';
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

const lines = [];
let next = 0;
const PROBLEM_RE = /error|warn|fail|exception|refused|denied|invalid|unauthori[sz]ed|forbidden|timeout|timed out|\b[45]\d\d\b|quota|rate.?limit/i;

/** New lines from the server plugin; null when the plugin isn't installed. */
async function fetchLines() {
    const res = await fetch(`${URL_BASE}/lines?since=${next}`, { headers: ctx().getRequestHeaders?.() ?? {} });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}${res.status === 403 ? ': only admins can read the server log' : ''}`);
    const j = await res.json();
    for (const l of j.lines ?? []) lines.push(l);
    if (lines.length > 3000) lines.splice(0, lines.length - 3000);
    next = j.next ?? next;
    return j;
}

const time = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function installHelp() {
    return `<div class="risu-log-help">
<p><b>The server log needs a small SillyTavern server plugin</b> (it comes with this extension). Without it, only the failed requests below can be shown.</p>
<ol>
  <li>Find the extension's folder on the computer that runs SillyTavern: <code>SillyTavern/data/&lt;user&gt;/extensions/SillyTavern-RisuCompat</code> (or <code>SillyTavern/public/scripts/extensions/third-party/SillyTavern-RisuCompat</code> if it was installed for all users).</li>
  <li>Copy its <code>server-plugin/risucompat-logs</code> folder into <code>SillyTavern/plugins/</code>.</li>
  <li>In <code>SillyTavern/config.yaml</code>, set <code>enableServerPlugins: true</code>.</li>
  <li>Restart SillyTavern. From then on the log is collected, also when you look at it from your phone.</li>
</ol>
<small>Server plugins run on your computer with full access, like SillyTavern itself; this one only reads what SillyTavern prints. In multi-user setups only admins can read it.</small></div>`;
}

function failuresHtml() {
    if (!recentFailures.length) return '<p class="risu-log-note">No failed requests since the page was opened.</p>';
    return recentFailures.slice().reverse().map(f => `<details class="risu-log-fail"><summary><b>${esc(time(f.at))}</b> · ${esc(f.url)} · ${f.status ? `${f.status} ${esc(f.statusText)}` : esc(f.statusText)}</summary><pre>${esc(f.body || '(no details)')}</pre></details>`).join('');
}

export async function openServerLog() {
    const c = ctx();
    const wrap = document.createElement('div');
    wrap.className = 'risu-log';
    wrap.innerHTML = `<h3>Server log</h3>
<div class="risu-log-bar">
  <label class="checkbox_label"><input type="checkbox" class="risu-log-problems"><span>Only errors and warnings</span></label>
  <label class="checkbox_label"><input type="checkbox" class="risu-log-follow" checked><span>Follow</span></label>
  <div class="menu_button menu_button_icon risu-log-copy" title="Copy what's shown"><i class="fa-solid fa-copy"></i><span>Copy</span></div>
  <div class="menu_button menu_button_icon risu-log-clear" title="Clear the log"><i class="fa-solid fa-eraser"></i><span>Clear</span></div>
</div>
<div class="risu-log-status"></div>
<pre class="risu-log-lines"></pre>
<details class="risu-log-failures" open><summary><b>Failed requests</b> <small>(as the browser saw them: works without the plugin)</small></summary><div class="risu-log-failist"></div></details>`;
    const box = wrap.querySelector('.risu-log-lines');
    const status = wrap.querySelector('.risu-log-status');
    const problems = wrap.querySelector('.risu-log-problems');
    const follow = wrap.querySelector('.risu-log-follow');
    let plugin = null;
    let shown = '';
    const draw = () => {
        const list = problems.checked ? lines.filter(l => l.s === 'err' || PROBLEM_RE.test(l.text)) : lines;
        const text = list.slice(-800).map(l => `${time(l.t)}  ${l.text}`).join('\n');
        if (text !== shown) {
            shown = text;
            box.innerHTML = list.slice(-800).map(l => `<span class="${l.s === 'err' || PROBLEM_RE.test(l.text) ? 'risu-log-bad' : ''}">${esc(time(l.t))}  ${esc(l.text)}</span>`).join('\n') || '<span class="risu-log-note">Nothing yet.</span>';
            if (follow.checked) box.scrollTop = box.scrollHeight;
        }
        wrap.querySelector('.risu-log-failist').innerHTML = failuresHtml();
    };
    const poll = async () => {
        try {
            const r = await fetchLines();
            if (r === null) {
                plugin = false;
                box.style.display = 'none';
                wrap.querySelector('.risu-log-bar').style.display = 'none';
                status.innerHTML = installHelp();
            } else {
                plugin = true;
                status.textContent = `${lines.length} line${lines.length === 1 ? '' : 's'} · updates every 2 seconds`;
            }
        } catch (e) {
            status.textContent = `Couldn't read the server log: ${e.message ?? e}`;
        }
        draw();
    };
    await poll();
    const timer = setInterval(() => { if (!wrap.isConnected) { clearInterval(timer); return; } if (plugin !== false) poll(); else draw(); }, 2000);
    problems.addEventListener('change', () => { shown = ''; draw(); });
    wrap.querySelector('.risu-log-copy').addEventListener('click', async () => {
        const text = shown || '';
        if (await copyText(text)) globalThis.toastr?.success('Log copied.', 'RisuAI');
        else {
            const sel = window.getSelection(); const range = document.createRange(); range.selectNodeContents(box); sel.removeAllRanges(); sel.addRange(range);
            globalThis.toastr?.info('Your browser blocked copying: the log is selected, copy it from there.', 'RisuAI');
        }
    });
    wrap.querySelector('.risu-log-clear').addEventListener('click', async () => {
        try { await fetch(`${URL_BASE}/clear`, { method: 'POST', headers: c.getRequestHeaders?.() ?? {} }); } catch { }
        lines.length = 0; shown = ''; draw();
    });
    await c.callGenericPopup(wrap, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true });
    clearInterval(timer);
}
