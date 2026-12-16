// SPDX-License-Identifier: GPL-3.0-or-later

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mount} from './mount.mjs';

function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('Suhina uses a revision per project and preserves a competing save', async () => {
  const project = 'first.suhina';
  const copy = 'copy.suhina';
  const original = Buffer.from('first revision');
  const competing = Buffer.from('competing revision');
  const edit = Buffer.from('edited project');
  const files = new Map([[project, original]]);
  const bindings = [];
  const expectedRevisions = [];
  const owner = 'test-owner';
  let selected = project;
  let closed = false;

  globalThis.document = {
    createElement(tag) {
      return {
        tag,
        children: [],
        setAttribute() {},
        append(...elements) { this.children.push(...elements); },
      };
    },
  };

  const app = mount({
    storage: {
      workspaceOwner: () => owner,
      pickWorkspaceFile: async () => selected,
      workspaceFileContext: async () => ({
        owner,
        valid: () => true,
        files: {
          async read(path) {
            const data = files.get(path);
            return {data, sha256: checksum(data)};
          },
          async write(path, blob, expected) {
            const existing = files.get(path);
            expectedRevisions.push(expected);
            if ((existing ? checksum(existing) : null) !== expected) {
              throw Object.assign(Error('Conflict'), {status: 409});
            }
            const bytes = Buffer.from(await blob.arrayBuffer());
            files.set(path, bytes);
            return {sha256: checksum(bytes)};
          },
        },
      }),
    },
    session() { return owner; },
    desktop: {updateAccountFileBinding(window, binding) { bindings.push(binding); }},
    w: {},
    ui: {confirm() { closed = true; return false; }},
  });

  try {
    const api = app.element.children.find(child => child.tag === 'iframe').suhinaFiles;
    api.ready();
    await app.ready;
    await api.open({types: ['suhina']});
    api.projects(1, [[1, 'browser:/' + project]]);
    assert.equal(bindings.at(-1).sha256, checksum(original));
    assert.equal(await api.open({types: ['suhina']}), null);

    files.set(project, competing);
    api.commit([['browser:/' + project, edit]], 1, 'browser:/' + project);
    assert.equal(await app.requestClose(), false);
    assert.equal(closed, true);
    assert.deepEqual(files.get(project), competing);
    assert.deepEqual(expectedRevisions, [checksum(original)]);

    api.commit([['browser:/' + copy, edit]], 1, 'browser:/' + copy);
    api.projects(1, [[1, 'browser:/' + copy]]);
    assert.equal(await app.requestClose(), true);
    assert.deepEqual(files.get(copy), edit);
    assert.deepEqual(expectedRevisions, [checksum(original), null]);

    api.projects(2, [[1, 'browser:/' + copy], [2, null]]);
    assert.deepEqual(bindings.at(-1), {owner, path: null, sha256: null});
    selected = '../outside.suhina';
    await assert.rejects(api.open({types: ['suhina']}), /Choose a file/);
  } finally {
    app.dispose();
    delete globalThis.document;
  }
});

async function setupRecovery(t) {
  const state = {
    owner: 'test-owner', session: {}, valid: true, files: new Map(), folders: new Set(['']),
    bindings: [], writes: [], confirmed: false,
  };
  const originalDocument = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      return {tag, children: [], setAttribute() {}, append(...items) { this.children.push(...items); }};
    },
  };
  const files = {
    async read(path) {
      const data = state.files.get(path);
      return {data, sha256: checksum(data)};
    },
    async list(path) {
      assert.ok(state.folders.has(path));
      return {entries: [...state.folders].filter(name => name && name.slice(0, name.lastIndexOf('/') + 1) ===
        (path ? path + '/' : '')).map(name => ({name: name.split('/').at(-1), directory: true}))};
    },
    async mkdir(path) {
      assert.ok(!state.folders.has(path));
      state.folders.add(path);
    },
    async write(path, blob, expected, {signal}) {
      assert.ok(state.folders.has(path.substring(0, path.lastIndexOf('/'))));
      assert.equal(blob.type, 'application/json');
      state.writes.push({path, expected});
      await state.beforeWrite?.(signal);
      const data = Buffer.from(await blob.arrayBuffer());
      signal.throwIfAborted();
      const old = state.files.get(path);
      if (expected !== (old ? checksum(old) : null)) {
        throw Object.assign(Error('Changed'), {status: 409});
      }
      state.files.set(path, data);
      return {sha256: state.invalidRevision ? 'bad' : checksum(data)};
    },
  };
  const app = mount({
    storage: {
      workspaceOwner: () => state.owner,
      pickWorkspaceFile: async () => state.selected,
      workspaceFileContext: async () => ({
        files, owner: state.owner, valid: () => state.valid,
        registerFileWriter(fn) { state.pause = fn; return () => { state.pause = null; }; },
      }),
    },
    session: () => state.session,
    desktop: {updateAccountFileBinding(_, binding) { state.bindings.push(binding); }},
    w: {},
    ui: {confirm() { state.confirmed = true; return false; }},
  });
  t.after(() => {
    app.dispose();
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  const api = app.element.children.find(child => child.tag === 'iframe').suhinaFiles;
  const status = app.element.children.find(child => child.tag === 'p');
  api.ready();
  await app.ready;
  return Object.assign(state, {app, api, status});
}

const relative = path => path.slice('browser:/'.length);

test('Recovery stays beside linked audio and never changes the manual save revision or dirty flag', async t => {
  const s = await setupRecovery(t);
  const {runInNewContext} = await import('node:vm');
  const snapshot = runInNewContext('new Uint8Array([1, 2, 3])');
  const source = 'browser:/Audio/Beacon.suhina';
  const original = Buffer.from('original');
  s.folders.add('Audio');
  s.selected = relative(source);
  s.files.set(s.selected, original);
  await s.api.open({types: ['suhina']});
  s.api.projects(1, [[1, source]]);
  s.api.setUnsaved(true);
  const pending = s.api.recovery(1, source, snapshot, true);
  snapshot[0] = 9;
  const path = await pending;
  assert.match(path, /^browser:\/Audio\/Beacon Recovery [a-f0-9]{8}-1\.suhina$/);
  assert.deepEqual(s.files.get(relative(path)), Buffer.from([1, 2, 3]));
  assert.equal(await s.api.recovery(1, source, snapshot, true), path);
  assert.deepEqual(s.writes.map(w => w.expected), [null, checksum(Buffer.from([1, 2, 3]))]);
  assert.deepEqual(s.files.get(relative(path)), Buffer.from(snapshot));
  assert.deepEqual(s.files.get(s.selected), original);
  assert.deepEqual(s.app.inspect(), {path: s.selected, dirty: true});
  assert.equal(s.bindings.length, 1);
  assert.equal(s.bindings[0].sha256, checksum(original));
  assert.equal(await s.app.requestClose(), false);
  assert.ok(s.confirmed);
  s.api.commit([[source, snapshot]], 1, source);
  s.api.setUnsaved(false);
  assert.equal(await s.app.requestClose(), true);
  assert.equal(s.writes.at(-1).expected, checksum(original));
  assert.equal(s.bindings.at(-1).path, s.selected);
});

test('Recovery handles unbound projects, source changes, ALS imports and retained copies', async t => {
  const s = await setupRecovery(t);
  const data = Buffer.from('project');
  const save = (id, src, clean = true) => s.api.recovery(id, src, data, clean);
  const unsaved = await save(0, null);
  assert.match(unsaved, /^browser:\/Suhina\/Projects\/Untitled Recovery .*\.suhina$/);
  assert.equal(await save(0, null), unsaved);
  assert.notEqual(await save(1, null), unsaved);
  const source = 'browser:/Imported.als';
  const imported = await save(0, source);
  assert.match(imported, /^browser:\/Imported Recovery .*\.suhina$/);
  const renamed = await save(0, 'browser:/Imported.suhina');
  const other = await save(1, 'browser:/Imported.suhina');
  const first = await save(0, source, false);
  const second = await save(0, source, false);
  assert.equal(new Set([imported, renamed, other, first, second]).size, 5);
  assert.deepEqual(s.app.inspect(), {path: null, dirty: false});
  assert.equal(s.bindings.length, 0);
  assert.equal(s.files.size, 7);
});

test('A competing recovery edit survives a conflict and an opened copy is never reused', async t => {
  const s = await setupRecovery(t);
  const src = 'browser:/Song.suhina';
  const save = () => s.api.recovery(7, src, Buffer.from('edit'), true);
  const recovery = await save();
  const competing = Buffer.from('another session');
  s.files.set(relative(recovery), competing);
  await assert.rejects(save(), /recovery file changed/);
  assert.match(s.status.textContent, /Save As/);
  assert.deepEqual(s.files.get(relative(recovery)), competing);
  const fresh = await save();
  assert.notEqual(fresh, recovery);
  s.selected = relative(fresh);
  await s.api.open({types: ['suhina']});
  const next = await save();
  assert.notEqual(next, fresh);
  s.api.projects(7, [[7, src], [8, fresh], [9, next]]);
  assert.notEqual(await save(), next);
  assert.equal(s.writes.at(-1).expected, null);
  assert.equal(await s.app.requestClose(), true);
});

test('Recovery validates paths, input, platform errors and Files confirmation', async t => {
  const s = await setupRecovery(t);
  for (const path of ['browser:/../x.suhina', 'browser:/.app/x.suhina', 'browser:/x.wav', '/x.suhina']) {
    await assert.rejects(s.api.recovery(1, path, Buffer.from('x'), true), /recovery copy/);
  }
  await assert.rejects(s.api.recovery(1, null, new Uint8Array(), true), /nonempty/);
  await assert.rejects(s.api.recovery(null, null, Buffer.from('x'), true), /Invalid/);
  assert.equal(s.writes.length, 0);
  s.beforeWrite = () => { throw Error('Storage full'); };
  await assert.rejects(s.api.recovery(1, null, Buffer.from('x'), true), /Storage full/);
  assert.match(s.status.textContent, /Storage full/);
  s.beforeWrite = null;
  s.invalidRevision = true;
  await assert.rejects(s.api.recovery(1, null, Buffer.from('x'), true), /did not confirm/);
  assert.match(s.status.textContent, /did not confirm/);
  assert.equal(await s.app.requestClose(), true);
});

test('Close and transfer await all serialized recovery and manual writes', async t => {
  const s = await setupRecovery(t);
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  s.beforeWrite = () => { started(); return blocked; };
  const source = 'browser:/Song.suhina';
  const one = s.api.recovery(2, source, Buffer.from('1'), true);
  await entered;
  const close = s.app.requestClose().then(result => {
    assert.equal(s.files.get('Song.suhina').toString(), '3');
    return result;
  });
  const two = s.api.recovery(2, source, Buffer.from('2'), true);
  s.api.commit([[source, Buffer.from('3')]], 2, source);
  const pause = s.pause();
  assert.equal(s.writes.length, 1);
  release();
  assert.equal(await one, await two);
  assert.ok(await close);
  const resume = await pause;
  assert.deepEqual(s.writes.map(w => w.expected), [null, checksum(Buffer.from('1')), null]);
  await assert.rejects(s.api.recovery(2, source, Buffer.from('4'), true), /transferred/);
  resume();
  assert.equal(s.files.size, 2);
});

test('Owner, session and context changes deny queued recovery without updating stale status', async t => {
  const s = await setupRecovery(t);
  const initial = s.status.textContent;
  for (const key of ['owner', 'session', 'valid']) {
    const original = s[key];
    const write = s.api.recovery(1, null, Buffer.from('edit'), true);
    s[key] = null;
    await assert.rejects(write, {name: 'AbortError'});
    s[key] = original;
  }
  assert.equal(s.writes.length, 0);
  assert.equal(s.status.textContent, initial);
});

test('Disposing cancels an outstanding recovery and unregisters the transfer hook', async t => {
  const s = await setupRecovery(t);
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  s.beforeWrite = signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(), {once: true});
    started();
  });
  const pending = s.api.recovery(1, null, Buffer.from('edit'), true);
  await entered;
  s.app.dispose();
  await assert.rejects(pending, {name: 'AbortError'});
  assert.equal(s.pause, null);
  assert.equal(s.files.size, 0);
});
