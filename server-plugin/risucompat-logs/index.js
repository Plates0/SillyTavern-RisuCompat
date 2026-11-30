// SillyTavern server plugin for the RisuAI Compatibility extension:
// keeps the last lines SillyTavern printed to its terminal, so they can be
// read in the browser (Server log in the RisuAI hub).
//
// Install: copy this folder into SillyTavern/plugins/, set
// enableServerPlugins: true in config.yaml, and restart SillyTavern.

const MAX_LINES = 3000;
const MAX_LINE = 4000;
const lines = [];
let counter = 0;
let partial = { stdout: '', stderr: '' };
const originals = {};

// colours and cursor codes from the terminal
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

function record(stream, chunk) {
    try {
        const text = partial[stream] + (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        const parts = text.split(/\r?\n/);
        partial[stream] = parts.pop() ?? '';
        if (partial[stream].length > MAX_LINE) { parts.push(partial[stream]); partial[stream] = ''; }
        for (const raw of parts) {
            const line = raw.replace(ANSI, '');
            lines.push({ n: ++counter, t: Date.now(), s: stream === 'stderr' ? 'err' : 'out', text: line.length > MAX_LINE ? line.slice(0, MAX_LINE) + ' …' : line });
        }
        if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    } catch { /* never break SillyTavern's own output */ }
}

function hook(stream) {
    const target = process[stream];
    originals[stream] = target.write.bind(target);
    target.write = function (chunk, ...rest) {
        record(stream, chunk);
        return originals[stream](chunk, ...rest);
    };
}

// The terminal may hold private details: in multi-user setups only admins can read it.
function allowed(req) {
    const profile = req.user?.profile;
    return !profile || profile.admin !== false;
}

export const info = {
    id: 'risucompat-logs',
    name: 'RisuAI Compatibility: server log',
    description: 'Shows SillyTavern\'s terminal output in the browser, for the RisuAI Compatibility extension.',
};

export async function init(router) {
    hook('stdout');
    hook('stderr');
    router.get('/lines', (req, res) => {
        if (!allowed(req)) return res.status(403).send({ error: 'Only admins can read the server log.' });
        const since = Number(req.query.since) || 0;
        const out = lines.filter(l => l.n > since);
        res.send({ lines: out.slice(-1000), next: counter, version: 1 });
    });
    router.post('/clear', (req, res) => {
        if (!allowed(req)) return res.status(403).send({ error: 'Only admins can clear the server log.' });
        lines.length = 0;
        res.send({ ok: true, next: counter });
    });
}

export async function exit() {
    for (const [stream, write] of Object.entries(originals)) process[stream].write = write;
}
