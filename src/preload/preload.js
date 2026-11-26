'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * The renderer has no Node access; this is the whole surface it can reach.
 */
contextBridge.exposeInMainWorld('dooext', {
  info: () => ipcRenderer.invoke('app:info'),
  // undefined = show the folder picker, null = reset to auto-detect. Coercing
  // undefined to null here made the picker unreachable (it silently reset).
  chooseAppsRoot: (dir) => ipcRenderer.invoke('app:setAppsRoot', dir),
  openRoot: () => ipcRenderer.invoke('app:openRoot'),
  runningContainers: () => ipcRenderer.invoke('projects:running'),
  dockerInfo: () => ipcRenderer.invoke('docker:info'),

  listProjects: () => ipcRenderer.invoke('projects:list'),
  createProject: (payload) => ipcRenderer.invoke('projects:create', payload),
  removeProject: (name, keepFiles = false) => ipcRenderer.invoke('projects:remove', { name, keepFiles }),
  repairProject: (name) => ipcRenderer.invoke('projects:repair', name),
  exportProject: (name) => ipcRenderer.invoke('projects:export', { name }),

  startProject: (name) => ipcRenderer.invoke('projects:start', name),
  stopProject: (name) => ipcRenderer.invoke('projects:stop', name),
  restartProject: (name) => ipcRenderer.invoke('projects:restart', name),
  projectStatus: (name) => ipcRenderer.invoke('projects:status', name),
  projectLogs: (name, which, tail) => ipcRenderer.invoke('projects:logs', { name, which, tail }),
  projectSite: (name) => ipcRenderer.invoke('projects:site', name),
  openSite: (name) => ipcRenderer.invoke('projects:openSite', name),
  createDatabase: (payload) => ipcRenderer.invoke('odoo:createDatabase', payload),
  addHostsEntry: (name) => ipcRenderer.invoke('hosts:add', name),

  openPath: (name, kind) => ipcRenderer.invoke('projects:openPath', { name, kind }),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  copy: (text) => ipcRenderer.invoke('clipboard:write', text),

  onMenu: (handler) => ipcRenderer.on('menu:focus', (_event, payload) => handler(payload)),
  onProgress: (handler) => ipcRenderer.on('projects:progress', (_event, payload) => handler(payload)),
});
