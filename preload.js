const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  windowAction: (action) => ipcRenderer.send('window-action', action),
  syncLang: (lang) => ipcRenderer.send('sync-lang', lang),
  notifyTaskComplete: (payload) => ipcRenderer.send('task-complete', payload),
  openPath: (targetPath) => ipcRenderer.invoke('open-path', targetPath),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  selectAutoFiles: () => ipcRenderer.invoke('select-auto-files'),
  selectExtractFiles: () => ipcRenderer.invoke('select-extract-files'),
  selectCompressTargets: () => ipcRenderer.invoke('select-compress-targets'),
  selectCompressFolder: () => ipcRenderer.invoke('select-compress-folder'),
  inspectPaths: (paths) => ipcRenderer.invoke('inspect-paths', paths),
  extractArchive: (data) => ipcRenderer.invoke('extract-archive', data),
  compressFiles: (data) => ipcRenderer.invoke('compress-files', data),
  getPathForFile: (file) => {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file);
    }
    return file.path || '';
  },
  onProgress: (callback) => ipcRenderer.on('progress', (_event, data) => callback(data)),
  onExternalDrop: (callback) => ipcRenderer.on('external-drop', (_event, payload) => callback(payload))
});
