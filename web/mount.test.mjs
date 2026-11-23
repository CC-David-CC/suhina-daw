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
