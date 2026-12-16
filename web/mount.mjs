// SPDX-License-Identifier: GPL-3.0-or-later

const revision = /^[a-f0-9]{64}$/;
const invalidName = /[/\\:\u0000-\u001f]/;

function element(tag, properties) {
  return Object.assign(document.createElement(tag), properties);
}

function nameOf(path) {
  return path.split('/').at(-1);
}

function workspacePath(path, root = false) {
  if (typeof path !== 'string') throw Error('Choose a file in My files.');
  const relative = path.replace(/^(?:browser:)?\//, '');
  if (root && !relative) return '';
  if (relative.split('/').some(part => !part || part === '.' || part === '..' || invalidName.test(part))) {
    throw Error('Choose a file in My files.');
  }
  if (relative === '.app' || relative.startsWith('.app/')) throw Error('Choose a folder outside Suhina settings.');
  return relative;
}

function virtual(path) {
  return 'browser:/' + path;
}

function isSession(path) {
  return path.toLowerCase().endsWith('.suhina');
}

export function mount(host) {
  const owner = host.storage.workspaceOwner();
  const session = host.session();
  const controller = new AbortController();
  const {signal} = controller;
  const root = element('section', {className: 'window-content suhina-workspace'});
  const view = element('iframe', {title: 'Suhina', allow: 'autoplay'});
  const status = element('p', {textContent: 'Starting Suhina…'});
  status.setAttribute('role', 'status');
  root.append(element('link', {rel: 'stylesheet', href: new URL('./workspace.css', import.meta.url).href}), view, status);

  const revisions = new Map();
  const folders = new Set(['']);
  let context, openFile, unregister, binding;
  const openProjects = new Map();
  const confirmedProjects = new Map();
  const observed = new Map();
  const failed = new Map();
  // A recovery revision never authorizes a normal Save (or vice versa).
  const recoveries = new Map();
  const opening = new Set();
  const run = crypto.randomUUID().slice(0, 8);
  let sequence = 0;
  let active;
  let dirty = false;
  let transferring = false;
  let writes = Promise.resolve();
  let startResolve, startReject;
  const start = new Promise((resolve, reject) => {
    startResolve = resolve;
    startReject = reject;
  });
  const timer = setTimeout(() => startReject(Error('Suhina took too long to start.')), 90000);
  signal.addEventListener('abort', () => startReject(signal.reason), {once: true});
  start.catch(() => {});

  function check() {
    if (signal.aborted || host.session() !== session || host.storage.workspaceOwner() !== owner || !context?.valid()) {
      throw new DOMException('This Files session ended.', 'AbortError');
    }
    if (transferring) throw Error('Files are being transferred.');
  }

  async function list(path) {
    check();
    const result = await context.files.list(path, {signal});
    check();
    return result.entries.filter(entry => !entry.deleted);
  }

  async function read(path, project = false) {
    check();
    if (project) opening.add(path);
    let result;
    try {
      // Wait for any already-started write before reading its revision.
      if (project) await writes;
      check();
      result = await context.files.read(path, {signal});
    } finally {
      if (project) opening.delete(path);
    }
    check();
    if (!revision.test(result.sha256)) throw Error('Files returned an invalid revision.');
    if (project) observed.set(path, result.sha256);
    return {name: nameOf(path), path: virtual(path), bytes: result.data, sha256: result.sha256};
  }

  async function ensureFolders(path) {
    let folder = '';
    for (const part of path.split('/').slice(0, -1)) {
      const parent = folder;
      folder = folder ? folder + '/' + part : part;
      if (folders.has(folder)) continue;
      const found = async () => (await list(parent)).some(entry => entry.directory && entry.name === part);
      if (!await found()) {
        try {
          check();
          await context.files.mkdir(folder, {signal});
          check();
        } catch (error) {
          if (error?.status !== 409 || !await found()) throw error;
        }
      }
      folders.add(folder);
    }
  }

  function showBinding() {
    const confirmed = confirmedProjects.get(active);
    const next = confirmed?.path === openProjects.get(active) ? confirmed : undefined;
    if (next?.path !== binding?.path || next?.sha256 !== binding?.sha256) {
      binding = next;
      host.desktop.updateAccountFileBinding(host.w, {
        owner, path: binding?.path ?? null, sha256: binding?.sha256 ?? null,
      });
    }
  }

  function commit(changes, project, saved) {
    const receipt = writes.then(async () => {
      const savedPath = saved && workspacePath(saved);
      const files = changes.map(([path, bytes]) => ({path: workspacePath(path), bytes}));
      files.sort((a, b) => Number(isSession(a.path)) - Number(isSession(b.path)));
      for (const {path, bytes} of files) {
        check();
        await ensureFolders(path);
        check();
        const confirmed = confirmedProjects.get(project);
        const expected = isSession(path)
          ? (confirmed?.path === path ? confirmed.sha256 : null)
          : revisions.get(path) ?? null;
        const type = isSession(path) ? 'application/json' : 'application/octet-stream';
        let result;
        try {
          result = await context.files.write(path, new Blob([bytes], {type}), expected, {signal});
        } catch (error) {
          if (error?.status === 409) {
            throw Error('This file already exists or changed. Save As under a new name to keep both copies.');
          }
          throw error;
        }
        check();
        if (!revision.test(result.sha256)) throw Error('Files did not confirm the save.');
        revisions.set(path, result.sha256);
        if (path === savedPath) confirmedProjects.set(project, {path, sha256: result.sha256});
      }
      if (saved) {
        failed.delete(project);
        showBinding();
        status.textContent = 'Saved ' + nameOf(savedPath);
      }
    });
    writes = receipt.catch(error => {
      if (signal.aborted) return;
      if (saved) failed.set(project, error.message);
      status.textContent = error.message;
    });
  }

  function recoveryPath(source) {
    const folder = source ? source.slice(0, source.lastIndexOf('/') + 1) : 'Suhina/Projects/';
    const stem = source ? nameOf(source).replace(/\.(suhina|als)$/i, '') : 'Untitled';
    // Leave room for the suffix even when the original name uses multibyte characters.
    return folder + Array.from(stem).slice(0, 48).join('') + ' Recovery ' + run + '-' + (++sequence) + '.suhina';
  }

  function inUse(path) {
    return opening.has(path) || observed.has(path) || [...openProjects.values()].includes(path);
  }

  async function recovery(project, source, bytes, cleanUp) {
    try {
      check();
      if (!Number.isInteger(project) || project < 0 || project > 0xffffffff || typeof cleanUp !== 'boolean') {
        throw Error('Invalid Suhina recovery request.');
      }
      const original = source === null ? null : workspacePath(source);
      if (original !== null && (source !== virtual(original) || !/\.(suhina|als)$/i.test(original))) {
        throw Error('Choose a Suhina or ALS project in My files.');
      }
      // The typed array comes from a different window. Snapshot it before queueing.
      if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]' ||
          !bytes.byteLength || bytes.byteLength > 128 * 1024 * 1024) {
        throw Error('Recovery data must be nonempty and at most 128 MiB.');
      }
      const data = new Blob([bytes], {type: 'application/json'});
      const receipt = writes.then(async () => {
        check();
        const prior = recoveries.get(project);
        const reuse = cleanUp && prior?.source === original && !inUse(prior.path);
        const path = reuse ? prior.path : recoveryPath(original);
        await ensureFolders(path);
        check();
        if (path === original || inUse(path)) throw Error('The recovery file is open. Save a separate copy.');
        // Retire the previous slot before writing. If confirmation fails, the next
        // attempt must create a fresh copy rather than retry a stale revision.
        recoveries.delete(project);
        const result = await context.files.write(path, data, reuse ? prior.sha256 : null, {signal});
        check();
        if (!revision.test(result?.sha256)) throw Error('Files did not confirm the recovery copy.');
        if (cleanUp) recoveries.set(project, {source: original, path, sha256: result.sha256});
        return virtual(path);
      });
      // Keep close, transfer and manual saves ordered even if the caller sees a rejection.
      writes = receipt.catch(() => {});
      return await receipt;
    } catch (error) {
      if (error?.name === 'AbortError' || signal.aborted) throw error;
      check();
      const reason = error?.status === 409
        ? 'The recovery file changed. Use Save As to keep your edits.'
        : error?.message || 'Save your work in Files.';
      const message = 'Suhina could not save a recovery copy. ' + reason;
      status.textContent = message;
      throw Error(message, {cause: error});
    }
  }

  async function finishWrites() {
    let pending;
    do {
      pending = writes;
      await pending;
    } while (pending !== writes);
  }

  view.suhinaFiles = {
    scope: owner,
    onOpen(callback) { openFile = callback; },
    ready() { startResolve(); },
    failed(message) { startReject(Error(message)); },
    status(message) { if (!signal.aborted) status.textContent = message; },
    setUnsaved(value) { dirty = value; },
    async read(path) {
      try {
        return (await read(workspacePath(path))).bytes;
      } catch (error) {
        if (error?.status === 404) return undefined;
        throw error;
      }
    },
    async open({types}) {
      check();
      const extensions = types.map(type => '.' + type);
      const selected = await host.storage.pickWorkspaceFile({extensions, signal});
      if (!selected) return null;
      const path = workspacePath(selected);
      if ([...openProjects.values()].includes(path)) {
        status.textContent = 'That project is already open in Suhina.';
        return null;
      }
      return [await read(path, true)];
    },
    async pickFolder() {
      check();
      const selected = await host.storage.pickWorkspaceFile({foldersOnly: true, signal});
      return selected == null ? undefined : '/' + workspacePath(selected, true);
    },
    commit,
    recovery,
    projects(id, paths) {
      check();
      active = id;
      openProjects.clear();
      for (const [project, source] of paths) {
        if (!source) continue;
        const path = workspacePath(source);
        if (observed.has(path)) {
          confirmedProjects.set(project, {path, sha256: observed.get(path)});
          observed.delete(path);
          status.textContent = 'Opened ' + nameOf(path);
        }
        openProjects.set(project, path);
      }
      showBinding();
      if (failed.has(id)) status.textContent = failed.get(id);
    },
  };

  const ready = (async () => {
    context = await host.storage.workspaceFileContext();
    check();
    if (context.owner !== owner) throw Error('This editor belongs to another Files workspace.');
    view.src = new URL('./native/index.html', import.meta.url).href;
    await start;
    check();
    unregister = context.registerFileWriter?.(async () => {
      await finishWrites();
      if (dirty || failed.size) throw Error('Save the Suhina session before transferring Files.');
      transferring = true;
      view.inert = true;
      return () => {
        transferring = false;
        view.inert = false;
      };
    });
    status.textContent = 'Suhina is ready';
    const launch = host.w.launchContext;
    if (launch) {
      if (launch.storage !== 'account' || launch.owner !== owner) throw Error('Open the session from My files.');
      const loaded = await read(workspacePath(launch.path), true);
      if (!launch.restore && launch.sha256 && launch.sha256 !== loaded.sha256) throw Error('The session changed in Files. Open its current revision.');
      openFile(loaded);
    }
  })().finally(() => clearTimeout(timer));
  ready.catch(error => { if (!signal.aborted) status.textContent = error.message; });

  return {
    element: root,
    ready,
    focus: () => view.focus(),
    inspect: () => ({path: binding?.path ?? null, dirty: dirty || failed.size > 0}),
    async requestClose() {
      await finishWrites();
      return (!dirty && !failed.size) || host.ui.confirm('Discard unsaved changes to this session?', {confirmLabel: 'Discard', signal});
    },
    dispose() {
      controller.abort();
      unregister?.();
    },
  };
}
