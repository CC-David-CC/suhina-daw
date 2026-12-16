// SPDX-License-Identifier: GPL-3.0-or-later

const files = window.frameElement?.suhinaFiles;
if (files) {
  async function call(method, args) {
    try {
      return await files[method](...args);
    } catch (error) {
      files.status(error.message);
      throw error;
    }
  }
  // Async methods need to produce Promises in the same realm as wasm-bindgen.
  globalThis.playgroundFiles = {
    ...files,
    workspace: true,
    open: (...args) => call('open', args),
    read: (...args) => call('read', args),
    recovery: (...args) => call('recovery', args),
    pickFolder: (...args) => call('pickFolder', args),
  };
}

try {
  const bindings = await import('./suhina-web.js');
  await bindings.default();
} catch (error) {
  const message = 'Suhina could not start. ' + (error?.message || String(error));
  const loading = document.getElementById('suhina_loading');
  if (loading) loading.textContent = message;
  files?.failed(message);
}
