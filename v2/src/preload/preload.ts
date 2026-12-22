// Exposes a small, typed API to the renderer. The renderer has no Node access.
import { contextBridge, ipcRenderer } from 'electron';
import type { Api } from '../shared/types';

const api: Api & { locales(): Promise<string[]> } = {
  getState: () => ipcRenderer.invoke('get-state'),
  setItems: (items) => ipcRenderer.invoke('set-items', items),
  lookup: (q) => ipcRenderer.invoke('lookup', q),
  lookupChoose: (token, key) => ipcRenderer.invoke('lookup-choose', token, key),
  render: (items) => ipcRenderer.invoke('render', items),
  copyBibliography: () => ipcRenderer.invoke('copy-bibliography'),
  copyCitation: (ids) => ipcRenderer.invoke('copy-citation', ids),
  listStyles: () => ipcRenderer.invoke('list-styles'),
  setStyle: (id) => ipcRenderer.invoke('set-style', id),
  setSettings: (patch) => ipcRenderer.invoke('set-settings', patch),
  testTranslationServer: (which, url) => ipcRenderer.invoke('test-server', which, url),
  startDocker: () => ipcRenderer.invoke('start-docker'),
  verifyAll: () => ipcRenderer.invoke('verify-all'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  onVerifyProgress: (cb) => void ipcRenderer.on('verify-progress', (_e, p) => cb(p)),
  newCitationKey: (item, existing) => ipcRenderer.invoke('new-citation-key', item, existing),
  locales: () => ipcRenderer.invoke('locales'),
  onDocument: (cb) => void ipcRenderer.on('document', (_e, d) => cb(d)),
  onStatus: (cb) => void ipcRenderer.on('status', (_e, s) => cb(s)),
  onMenu: (cb) => void ipcRenderer.on('menu', (_e, c) => cb(c)),
  onSettings: (cb) => void ipcRenderer.on('settings', (_e, s) => cb(s)),
};

contextBridge.exposeInMainWorld('api', api);
