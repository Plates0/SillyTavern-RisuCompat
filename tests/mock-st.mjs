// Minimal SillyTavern mock for Node tests.
globalThis.window = globalThis;
const listeners = {};
export const stChat = [];
export const meta = { variables: {} };
export const extensionSettings = { variables: { global: {} } };
export const characters = [];
export const calls = [];
const ctx = {
  getCurrentChatId: () => 'chat-1',
  substituteParams: (s) => String(s).replace(/{{user}}/gi, 'Tester').replace(/{{char}}/gi, 'Bot'),
  chat: stChat, characters, characterId: 0, groupId: null, name1: 'Tester', name2: 'Bot',
  chatMetadata: meta, extensionSettings, maxContext: 8192, mainApi: 'openai',
  chatCompletionSettings: { chat_completion_source: 'openai' },
  powerUserSettings: { persona_description: 'A curious tester.' },
  eventTypes: {}, eventSource: { on: (e, f) => (listeners[e] ??= []).push(f) },
  saveSettingsDebounced: () => calls.push('saveSettings'),
  saveMetadataDebounced: () => calls.push('saveMeta'),
  saveChat: async () => calls.push('saveChat'),
  reloadCurrentChat: async () => calls.push('reloadChat'),
  updateMessageBlock: (i) => calls.push('update:' + i),
  getTokenCountAsync: async (s) => Math.ceil(s.length / 4),
  getRequestHeaders: () => ({}),
  writeExtensionField: async (id, k, v) => { characters[id].data.extensions[k] = v; calls.push('writeExt'); },
  extensionPrompts: {},
  setExtensionPrompt: (k, v, p, d, s, r) => { ctx.extensionPrompts[k] = { value: v, position: p, depth: d, role: r }; },
  executeSlashCommandsWithOptions: async (cmd) => { calls.push('slash:' + cmd); return { pipe: '' }; },
  generateRaw: async ({ prompt }) => 'LLM:' + JSON.stringify(prompt).length,
  getChatCompletionModel: () => 'gpt-test',
  POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 }, POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0 },
  callGenericPopup: async () => 1,
};
const identityPurify = () => ({ sanitize: (s) => s, addHook: () => {} });
globalThis.SillyTavern = {
  getContext: () => ctx,
  libs: {
    DOMPurify: identityPurify,
    css: { parse: (t) => ({ stylesheet: { rules: [] } }), stringify: () => '' },
    hljs: { getLanguage: () => true, highlight: (c) => ({ value: c }), registerLanguage() {} },
    showdown: { Converter: class { makeHtml(s) { return s; } } },
    localforage: { createInstance: () => { const m = new Map(); return { setItem: async (k, v) => m.set(k, v), getItem: async (k) => m.get(k) ?? null }; } },
  },
};
globalThis.toastr = { info() {}, error(m) { calls.push('toastError:' + m); }, success() {}, clear() {} };
export { ctx, listeners };
