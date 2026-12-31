'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sbok', {
  snapshot: () => ipcRenderer.invoke('sbok:snapshot'),
  recheck: () => ipcRenderer.invoke('sbok:recheck'),
  changeDataDir: () => ipcRenderer.invoke('sbok:change-data-dir'),
  tts: {
    get: () => ipcRenderer.invoke('tts:get'),
    voices: (model) => ipcRenderer.invoke('tts:voices', model),
    save: (input) => ipcRenderer.invoke('tts:save', input),
    preview: (input) => ipcRenderer.invoke('tts:preview', input),
  },
  split: {
    get: () => ipcRenderer.invoke('split:get'),
    save: (input) => ipcRenderer.invoke('split:save', input),
  },
  books: {
    list: () => ipcRenderer.invoke('books:list'),
    resume: (taskId) => ipcRenderer.invoke('books:resume', taskId),
    pause: (taskId) => ipcRenderer.invoke('books:pause', taskId),
  },
  env: {
    get: () => ipcRenderer.invoke('env:get'),
    save: (input) => ipcRenderer.invoke('env:save', input),
  },
  restart: () => ipcRenderer.invoke('app:restart'),
  autostart: {
    get: () => ipcRenderer.invoke('autostart:get'),
    set: (on) => ipcRenderer.invoke('autostart:set', on),
  },
  update: {
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
  },
  onState: (cb) => ipcRenderer.on('sbok:state', (_e, s) => cb(s)),
  onLog: (cb) => ipcRenderer.on('sbok:log', (_e, line) => cb(line)),
});
