/**
 * [INPUT]: Desktop IPC contract and Electron context bridge.
 * [OUTPUT]: Typed renderer API and owned progress subscriptions.
 * [POS]: Isolated boundary between the renderer and main process.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { contextBridge, ipcRenderer } from 'electron';

import type { DesktopApi } from './types';

const api: DesktopApi = {
  getVersion: () => ipcRenderer.invoke('desktop:get-version'),
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  runQuality: (command) => ipcRenderer.invoke('desktop:run-quality', command),
  setQualityLock: (input) => ipcRenderer.invoke('desktop:set-quality-lock', input),
  stopQuality: () => ipcRenderer.invoke('desktop:stop-quality'),
  onQualityProgress: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof listener>[0]) => listener(progress);
    ipcRenderer.on('desktop:quality-progress', handler);
    return () => ipcRenderer.removeListener('desktop:quality-progress', handler);
  },
  diagnoseNode: (input) => ipcRenderer.invoke('desktop:diagnose-node', input),
  inspectPolicyGroups: (input) => ipcRenderer.invoke('desktop:inspect-policy-groups', input),
  saveSources: (input) => ipcRenderer.invoke('desktop:save-sources', input),
  previewSourceFilters: (input) => ipcRenderer.invoke('desktop:preview-source-filters', input),
  saveSettings: (input) => ipcRenderer.invoke('desktop:save-settings', input),
  runAction: (action) => ipcRenderer.invoke('desktop:run-action', action),
  repairCheck: (check) => ipcRenderer.invoke('desktop:repair-check', check),
  installSingBox: (method) => ipcRenderer.invoke('desktop:install-sing-box', method),
  checkSingBoxUpdate: () => ipcRenderer.invoke('desktop:check-sing-box-update'),
  rollbackSingBox: () => ipcRenderer.invoke('desktop:rollback-sing-box'),
  installMihomo: (method) => ipcRenderer.invoke('desktop:install-mihomo', method),
  checkMihomoUpdate: () => ipcRenderer.invoke('desktop:check-mihomo-update'),
  rollbackMihomo: () => ipcRenderer.invoke('desktop:rollback-mihomo'),
  controlMihomo: (action) => ipcRenderer.invoke('desktop:control-mihomo', action),
  switchEngine: (targetMode) => ipcRenderer.invoke('desktop:switch-engine', targetMode),
  saveSchedule: (input) => ipcRenderer.invoke('desktop:save-schedule', input),
  disableSchedule: () => ipcRenderer.invoke('desktop:disable-schedule'),
  clearHistory: () => ipcRenderer.invoke('desktop:clear-history'),
  cleanOldBackups: () => ipcRenderer.invoke('desktop:clean-old-backups'),
  chooseFile: (kind) => ipcRenderer.invoke('desktop:choose-file', kind),
  confirm: (input) => ipcRenderer.invoke('desktop:confirm', input),
  revealPath: (path) => ipcRenderer.invoke('desktop:reveal-path', path),
  onInstallProgress: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof listener>[0]) => listener(progress);
    ipcRenderer.on('desktop:install-progress', handler);
    return () => ipcRenderer.removeListener('desktop:install-progress', handler);
  },
};

contextBridge.exposeInMainWorld('surgeBridge', api);
