import assert from 'node:assert/strict';
import { test } from 'node:test';
import historySearch from '../src/index.ts';

const message = (content) => ({ type: 'message', message: { role: 'user', content } });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A command-only harness: a focused editor, one custom dialog and a scripted PiFi client. */
function harness({ answers, draft = 'draft' } = {}) {
  const editor = { getText: () => text, setText: (value) => { text = value; } };
  let text = draft;
  const dialogs = [];
  const signals = [];
  let command;
  let closed = false;
  let listener;
  const handlers = new Map();
  historySearch({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (_name, spec) => { command = spec; },
    events: { emit: (channel, request) => {
      if (channel !== 'pifi.remote-ui.v1' || !answers) return;
      request.ui = { present: async (dialog, { signal }) => {
        dialogs.push(dialog);
        signals.push(signal);
        const next = answers.shift();
        return next ? next(dialog) : new Promise(() => {});
      } };
    } },
  });
  const tui = { getFocusedComponent: () => editor, requestRender() {} };
  let picker;
  const ctx = {
    mode: 'tui',
    sessionManager: { getBranch: () => [message('older deploy'), message('run the tests')], getSessionId: () => 's', getLeafId: () => 'l' },
    ui: {
      notify() {},
      getEditorText: () => text,
      setEditorText: (value) => { text = value; },
      onTerminalInput: (fn) => { listener = fn; return () => {}; },
      setWidget: (_key, factory) => { factory?.(tui); },
      custom: (factory) => new Promise((resolve) => {
        picker = factory(tui, { fg: (_c, s) => s, bold: (s) => s }, { matches: () => false }, (value) => { closed = true; resolve(value); });
      }),
    },
  };
  handlers.get('session_start')({}, ctx);
  return { run: () => command.handler('', ctx), dialogs, signals, text: () => text, closed: () => closed, picker: () => picker, key: (data) => listener(data) };
}

test('a client searches, picks and adds a prompt after the existing draft', async () => {
  const h = harness({ answers: [
    () => ({ kind: 'form', values: { query: 'deploy' } }),
    (dialog) => {
      assert.deepEqual(dialog.presentation.fields[0].options.map((o) => o.label), ['older deploy']);
      return { kind: 'form', values: { prompt: '0' } };
    },
    (dialog) => {
      assert.deepEqual(dialog.presentation.children[0], { t: 'code', text: 'older deploy' });
      return { kind: 'action', actionId: 'insert' };
    },
  ] });
  await h.run();
  assert.equal(h.text(), 'draft\nolder deploy');
  assert.equal(h.closed(), true);
});

test('a client cancel closes the picker and leaves the draft', async () => {
  const h = harness({ answers: [() => ({ kind: 'cancel' })] });
  await h.run();
  assert.equal(h.text(), 'draft');
  assert.equal(h.closed(), true);
});

test('the terminal wins and retires the remote dialog; a remote failure does not close the picker', async () => {
  const h = harness({ answers: [() => Promise.reject(new Error('rejected'))] });
  const pending = h.run();
  await tick();
  assert.equal(h.closed(), false);
  h.picker().handleInput('\x1b');
  await pending;
  assert.equal(h.text(), 'draft');
  assert.equal(h.signals[0].aborted, true);
  assert.equal(h.signals[0].reason, 'terminal');
});

test('the Ctrl+R gesture publishes nothing to clients', async () => {
  const h = harness({ answers: [], draft: '' });
  h.key('\x12');
  await tick();
  assert.equal(h.dialogs.length, 0);
  h.picker().handleInput('\x1b');
});
