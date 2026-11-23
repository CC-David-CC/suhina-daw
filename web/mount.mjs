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
    const result = await context.files.read(path, {signal});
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
          await context.files.mkdir(folder, {signal});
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
      await writes;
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
      await writes;
      return (!dirty && !failed.size) || host.ui.confirm('Discard unsaved changes to this session?', {confirmLabel: 'Discard', signal});
    },
    dispose() {
      controller.abort();
      unregister?.();
    },
  };
}
