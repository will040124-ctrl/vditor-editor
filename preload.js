// preload.js — secure bridge between main and renderer
// Replaces nodeIntegration: true + contextIsolation: false with whitelisted API surface.
const { contextBridge, ipcRenderer } = require('electron');
const nodePath = require('path');

const INVOKE_CHANNELS = new Set([
  'open-external',
  'editor-context-menu',
  'export-docx',
  'export-pdf',
  'save-file-dialog',
  'save-current-file',
  'get-current-file-path',
  'set-current-file-path',
  'read-directory',
  'read-file',
  'read-file-binary',
  'batch-read-files',
  'save-image',
  'select-vault',
  'get-vault',
  'set-vault',
  'move-file',
  'open-pdf',
  'create-file',
  'create-folder',
  'rename-file',
  'delete-file',
  'reveal-in-folder',
  'get-pending-file',
  'import-word-dialog',
  'window-minimize',
  'window-maximize',
  'window-close',
  'window-toggle-maximize',
  'window-toggle-fullscreen',
  'resize-start',
  'resize-end',
]);

const ON_CHANNELS = new Set([
  'new-file',
  'file-opened',
  'open-folder',
  'save-file',
  'save-file-as',
  'show-find',
  'show-replace',
  'toggle-theme',
  'toggle-sidebar',
  'switch-panel',
  'export-word',
  'export-pdf',
  'vault-changed',
  'open-pdf-viewer',
  'import-word',
  'save-all-before-close',
  'ai-from-selection',
  'open-global-search',
  'open-command-palette',
]);

const SEND_CHANNELS = new Set([
  'set-titlebar-colors',
  'all-tabs-saved',
]);

const listenerMap = new WeakMap();

contextBridge.exposeInMainWorld('api', {
  invoke(channel, ...args) {
    if (!INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error('Unauthorized invoke channel: ' + channel));
    }
    return ipcRenderer.invoke(channel, ...args);
  },

  on(channel, listener) {
    if (!ON_CHANNELS.has(channel)) {
      console.warn('Unauthorized on channel:', channel);
      return () => {};
    }
    const wrapped = (_event, ...args) => listener(...args);
    listenerMap.set(listener, wrapped);
    ipcRenderer.on(channel, wrapped);
    return () => {
      const fn = listenerMap.get(listener);
      if (fn) ipcRenderer.removeListener(channel, fn);
    };
  },

  off(channel, listener) {
    if (!ON_CHANNELS.has(channel)) return;
    const fn = listenerMap.get(listener);
    if (fn) ipcRenderer.removeListener(channel, fn);
  },

  send(channel, ...args) {
    if (!SEND_CHANNELS.has(channel)) {
      console.warn('Unauthorized send channel:', channel);
      return;
    }
    ipcRenderer.send(channel, ...args);
  },

  path: {
    basename: (p, ext) => nodePath.basename(p, ext),
    dirname: (p) => nodePath.dirname(p),
    extname: (p) => nodePath.extname(p),
    join: (...parts) => nodePath.join(...parts),
    sep: nodePath.sep,
  },

  bufferToBase64: (arrayBuffer) => Buffer.from(arrayBuffer).toString('base64'),
});
