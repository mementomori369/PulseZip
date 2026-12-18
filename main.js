const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const AdmZip = require('adm-zip');
const sevenBin = require('7zip-bin');
const { createCleanZip } = require('./lib/clean-zip');
const { checkForUpdates, downloadUpdateFile, cancelActiveDownload, applyDownloadedUpdate } = require('./lib/updater');

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
const cp932Decoder = new TextDecoder('shift_jis');

function isValidUtf8(buf) {
  try {
    utf8FatalDecoder.decode(buf);
    return true;
  } catch (_) {
    return false;
  }
}

let mainWindow = null;
let tray = null;
let isQuitting = false;
let isBusy = false;
let trayTitleResetTimer = null;
const pendingExternalDrops = [];

const ARCHIVE_EXT_RE = /\.(zip|7z|tar\.gz|tar\.bz2|tar\.xz|tar|gz|tgz|bz2|xz|cab|iso|lzma)$/i;

const JUNK_PATTERNS = [
  /(^|[\\/])__MACOSX([\\/]|$)/i,
  /(^|[\\/])\.DS_Store$/i,
  /(^|[\\/])\._[^\\/]+$/,
  /(^|[\\/])Thumbs\.db$/i,
  /(^|[\\/])desktop\.ini$/i
];

let appSettings = {
  lang: 'ja',
  showWindowOnTrayDrop: true,
  closeToTray: true
};

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'pulsezip-settings.json');
}

function loadSettings() {
  try {
    const p = getSettingsPath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      appSettings = { ...appSettings, ...parsed };
    }
  } catch (_) {}
}

function saveSettings() {
  try {
    fs.writeFileSync(getSettingsPath(), JSON.stringify(appSettings, null, 2), 'utf8');
  } catch (_) {}
}

function isJunkEntry(entryPath) {
  return JUNK_PATTERNS.some((re) => re.test(entryPath));
}

function yieldTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setTrayTitleSafe(text, clearAfterMs = 0) {
  if (!tray || tray.isDestroyed() || process.platform !== 'darwin') return;
  if (trayTitleResetTimer) {
    clearTimeout(trayTitleResetTimer);
    trayTitleResetTimer = null;
  }
  try {
    tray.setTitle(text || '');
  } catch (_) {}
  if (clearAfterMs > 0) {
    trayTitleResetTimer = setTimeout(() => {
      if (tray && !tray.isDestroyed() && !isBusy) {
        try { tray.setTitle(''); } catch (_) {}
      }
      trayTitleResetTimer = null;
    }, clearAfterMs);
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    showMainWindow();
  }
}

function buildTrayContextMenu() {
  const isEn = appSettings.lang === 'en';
  const isVisible = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible();

  const template = [
    {
      label: isVisible
        ? (isEn ? 'Hide PulseZip' : 'PulseZip を隠す')
        : (isEn ? 'Show PulseZip' : 'PulseZip を表示'),
      click: () => {
        if (isVisible) mainWindow.hide();
        else showMainWindow();
      }
    },
    { type: 'separator' },
    {
      label: isEn ? 'Menu Bar Direct Drop: Ready (Auto)' : 'メニューバー直接ドロップ対応（自動判別）',
      enabled: false
    },
    {
      label: isEn ? 'Show Window on Menu Bar Drop' : 'メニューバーへドロップ時にウィンドウを表示',
      type: 'checkbox',
      checked: appSettings.showWindowOnTrayDrop,
      click: (item) => {
        appSettings.showWindowOnTrayDrop = item.checked;
        saveSettings();
      }
    },
    {
      label: isEn ? 'Keep Running in Menu Bar on Close' : '✕ ボタンでメニューバーに常駐',
      type: 'checkbox',
      checked: appSettings.closeToTray,
      click: (item) => {
        appSettings.closeToTray = item.checked;
        saveSettings();
      }
    },
    { type: 'separator' },
    {
      label: isEn ? 'Check for Updates...' : 'アップデートを確認...',
      click: () => {
        showMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('open-update-modal');
        }
      }
    },
    { type: 'separator' },
    {
      label: isEn ? 'Quit PulseZip' : 'PulseZip を終了',
      accelerator: process.platform === 'darwin' ? 'Command+Q' : 'Ctrl+Q',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ];

  return Menu.buildFromTemplate(template);
}

function createTray() {
  if (tray && !tray.isDestroyed()) return;

  let trayImg;
  if (process.platform === 'darwin') {
    const tplPath = path.join(__dirname, 'assets', 'trayIconTemplate.png');
    trayImg = nativeImage.createFromPath(tplPath);
    trayImg.setTemplateImage(true);
  } else {
    const winIconPath = path.join(__dirname, 'assets', 'trayIconWin.png');
    trayImg = nativeImage.createFromPath(winIconPath);
  }

  tray = new Tray(trayImg);
  tray.setToolTip(
    process.platform === 'darwin'
      ? 'PulseZip — ここにファイル/フォルダをドロップで自動解凍・自動圧縮'
      : 'PulseZip — クリックでウィンドウを表示'
  );

  // 左クリック: ウィンドウの表示 / 非表示トグル
  tray.on('click', () => {
    toggleMainWindow();
  });

  // 右クリック: 設定・終了メニュー表示
  tray.on('right-click', () => {
    tray.popUpContextMenu(buildTrayContextMenu());
  });

  // macOS 専用: メニューバーアイコンへの直接ドラッグ＆ドロップ対応
  if (process.platform === 'darwin') {
    tray.on('drag-enter', () => {
      if (!isBusy) {
        setTrayTitleSafe(' DROP');
      }
    });

    tray.on('drag-leave', () => {
      if (!isBusy) {
        setTrayTitleSafe('');
      }
    });

    tray.on('drag-end', () => {
      if (!isBusy) {
        setTrayTitleSafe('');
      }
    });

    tray.on('drop-files', (_event, files) => {
      if (!files || files.length === 0) {
        setTrayTitleSafe('');
        return;
      }
      if (isBusy) {
        setTrayTitleSafe(' BUSY', 1800);
        return;
      }

      const silent = !appSettings.showWindowOnTrayDrop;
      if (!silent) {
        showMainWindow();
      }

      setTrayTitleSafe(' 0%');
      dispatchExternalDrop(files, silent, 'tray');
    });
  }
}

function dispatchExternalDrop(paths, silent = false, source = 'external') {
  if (!paths || paths.length === 0) return;
  const payload = { paths, silent, source };
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('external-drop', payload);
  } else {
    pendingExternalDrops.push(payload);
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow(!silent);
    }
  }
}

function get7zaPath() {
  let binPath = sevenBin.path7za;
  if (binPath.includes('app.asar')) {
    binPath = binPath.replace('app.asar', 'app.asar.unpacked');
  }
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(binPath, 0o755);
    } catch (_) {}
  }
  return binPath;
}

function getUniquePath(targetPath) {
  if (!fs.existsSync(targetPath)) return targetPath;
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  let idx = 1;
  while (true) {
    const candidate = path.join(dir, `${base}_${idx}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
    idx++;
  }
}

function getArchiveBaseName(filePath) {
  let name = path.basename(filePath);
  const lower = name.toLowerCase();
  const compoundExts = ['.tar.gz', '.tar.bz2', '.tar.xz'];
  for (const cext of compoundExts) {
    if (lower.endsWith(cext)) {
      return name.slice(0, -cext.length);
    }
  }
  return path.basename(name, path.extname(name));
}

async function collectSourceEntries(sourcePaths) {
  const files = [];
  const emptyDirs = [];
  let totalBytes = 0;

  async function walk(absPath, relPath) {
    if (!fs.existsSync(absPath)) return;
    let stat;
    try {
      stat = fs.lstatSync(absPath);
    } catch (_) {
      return;
    }
    if (stat.isSymbolicLink()) return;

    const normalizedRel = relPath.normalize('NFC').replace(/\\/g, '/');
    if (isJunkEntry(normalizedRel)) return;

    if (stat.isDirectory()) {
      const children = fs.readdirSync(absPath);
      const validChildren = children.filter((c) => !isJunkEntry(c));
      if (validChildren.length === 0) {
        emptyDirs.push(normalizedRel);
      } else {
        let count = 0;
        for (const child of validChildren) {
          await walk(path.join(absPath, child), `${normalizedRel}/${child}`);
          count++;
          if (count % 40 === 0) await yieldTick();
        }
      }
    } else if (stat.isFile()) {
      files.push({
        absPath,
        arcName: normalizedRel,
        size: stat.size,
        stats: stat
      });
      totalBytes += stat.size;
    }
  }

  for (const src of sourcePaths) {
    const base = path.basename(src).normalize('NFC');
    if (isJunkEntry(base)) continue;
    await walk(src, base);
  }

  return { files, emptyDirs, totalBytes };
}

function normalizeTreeNFC(rootDir) {
  if (!fs.existsSync(rootDir)) return;
  const items = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const item of items) {
    const oldPath = path.join(rootDir, item.name);
    if (isJunkEntry(oldPath)) {
      try {
        fs.rmSync(oldPath, { recursive: true, force: true });
      } catch (_) {}
      continue;
    }
    const nfcName = item.name.normalize('NFC');
    let currentPath = oldPath;
    if (nfcName !== item.name) {
      const newPath = path.join(rootDir, nfcName);
      try {
        fs.renameSync(oldPath, newPath);
        currentPath = newPath;
      } catch (_) {}
    }
    if (item.isDirectory()) {
      normalizeTreeNFC(currentPath);
    }
  }
}

function sendProgress(payload) {
  if (typeof payload.percentage === 'number' && !Number.isNaN(payload.percentage)) {
    const pct = Math.max(0, Math.min(100, Math.round(payload.percentage)));
    if (isBusy) {
      setTrayTitleSafe(` ${pct}%`);
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('progress', payload);
  }
}

function run7za(args, onProgress) {
  return new Promise((resolve, reject) => {
    const bin = get7zaPath();
    const proc = spawn(bin, args, {
      env: { ...process.env, LANG: 'ja_JP.UTF-8', LC_ALL: 'ja_JP.UTF-8' },
      windowsHide: true
    });

    let stderr = '';
    let stdout = '';
    let lastPct = 0;
    let lastFile = '';

    const handleChunk = (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;

      const segments = text.split(/[\r\n]+/);
      for (const seg of segments) {
        const pctMatch = seg.match(/\b(\d{1,3})%/);
        if (pctMatch) {
          const parsed = Math.min(100, Math.max(0, parseInt(pctMatch[1], 10)));
          if (!Number.isNaN(parsed) && parsed >= lastPct) {
            lastPct = parsed;
          }
          const fileMatch = seg.match(/\d+%\s+(?:\d+\s+)?[+\-U=.]\s+(.+)$/);
          if (fileMatch && fileMatch[1]) {
            lastFile = fileMatch[1].trim();
          }
          if (onProgress) {
            onProgress(lastPct, lastFile);
          }
        }
      }
    };

    proc.stdout.on('data', handleChunk);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      handleChunk(chunk);
    });

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) {
        if (onProgress) onProgress(100, lastFile);
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || `7za exited with code ${code}`));
      }
    });
  });
}

function decodeZipEntryName(entry) {
  const rawBuf = entry.rawEntryName;
  const hasUtf8Flag = entry.header && ((entry.header.flags & 0x0800) !== 0);
  let decoded;

  if (hasUtf8Flag || isValidUtf8(rawBuf)) {
    decoded = rawBuf.toString('utf8');
  } else {
    decoded = cp932Decoder.decode(rawBuf);
  }

  return decoded.normalize('NFC').replace(/\\/g, '/');
}

function createWindow(showInitially = true) {
  mainWindow = new BrowserWindow({
    width: 820,
    height: 630,
    minWidth: 750,
    minHeight: 560,
    show: showInitially,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  mainWindow.loadFile('index.html');

  // ✕ ボタンで閉じる時、常駐ONならメニューバーへ隠す
  mainWindow.on('close', (event) => {
    if (!isQuitting && appSettings.closeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingExternalDrops.length > 0) {
      const items = pendingExternalDrops.splice(0, pendingExternalDrops.length);
      for (const item of items) {
        mainWindow.webContents.send('external-drop', item);
      }
    }
  });
}

// macOS Dock アイコンへ直接ドロップされた場合も自動判別
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  dispatchExternalDrop([filePath], false, 'dock');
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.whenReady().then(() => {
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.keisuke.pulsezip');
  }
  loadSettings();

  if (process.platform === 'darwin' && app.dock) {
    try {
      app.dock.setIcon(path.join(__dirname, 'assets', 'icon.png'));
    } catch (_) {}
  }

  createTray();
  createWindow(true);

  app.on('activate', () => {
    showMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !appSettings.closeToTray) {
    app.quit();
  }
});

ipcMain.on('sync-lang', (_event, lang) => {
  appSettings.lang = lang === 'en' ? 'en' : 'ja';
  saveSettings();
});

ipcMain.on('task-complete', (_event, { success, action, outputPath, error, silent }) => {
  isBusy = false;
  if (success) {
    setTrayTitleSafe(' OK', 2600);
  } else {
    setTrayTitleSafe(' ERR', 3000);
  }

  // ウィンドウ非表示（サイレント処理）または非フォーカス時はOS通知でお知らせ
  const shouldNotify = silent || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible();
  if (shouldNotify && Notification.isSupported()) {
    const isEn = appSettings.lang === 'en';
    const title = success
      ? (action === 'extract'
          ? (isEn ? 'PulseZip — Extracted' : 'PulseZip — 解凍完了')
          : (isEn ? 'PulseZip — Compressed' : 'PulseZip — 圧縮完了'))
      : (isEn ? 'PulseZip — Error' : 'PulseZip — エラー');
    const body = success
      ? (outputPath ? path.basename(outputPath) : (isEn ? 'Completed successfully.' : '処理が完了しました。'))
      : String(error || 'Unknown error');

    const notif = new Notification({
      title,
      body,
      silent: false
    });
    if (success && outputPath) {
      notif.on('click', () => {
        if (fs.existsSync(outputPath)) {
          const stat = fs.statSync(outputPath);
          if (stat.isDirectory()) shell.openPath(outputPath);
          else shell.showItemInFolder(outputPath);
        }
      });
    }
    notif.show();
  }
});

ipcMain.on('window-action', (_event, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === 'close') {
    if (appSettings.closeToTray) {
      mainWindow.hide();
    } else {
      isQuitting = true;
      mainWindow.close();
    }
  }
  if (action === 'minimize') mainWindow.minimize();
  if (action === 'maximize') {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});

ipcMain.handle('open-path', async (_event, targetPath) => {
  if (!targetPath) return;
  if (fs.existsSync(targetPath)) {
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      await shell.openPath(targetPath);
    } else {
      shell.showItemInFolder(targetPath);
    }
  }
});

ipcMain.handle('open-external-file', async (_event, targetPath) => {
  if (!targetPath || !fs.existsSync(targetPath)) return false;
  const errStr = await shell.openPath(targetPath);
  return !errStr;
});

ipcMain.handle('reveal-in-folder', async (_event, targetPath) => {
  if (!targetPath || !fs.existsSync(targetPath)) return false;
  shell.showItemInFolder(targetPath);
  return true;
});

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

ipcMain.handle('check-for-updates', async () => {
  return await checkForUpdates(app.getVersion());
});

ipcMain.handle('download-update', async (_event, downloadUrl) => {
  const destDir = path.join(app.getPath('temp'), 'PulseZip-Update');
  return await downloadUpdateFile(downloadUrl, destDir, (progressData) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-progress', progressData);
    }
  });
});

ipcMain.handle('apply-update', async (_event, filePath) => {
  return await applyDownloadedUpdate({
    filePath,
    app,
    shell,
    onBeforeQuit: () => {
      isQuitting = true;
      if (tray && !tray.isDestroyed()) {
        try { tray.destroy(); } catch (_) {}
      }
      setTimeout(() => {
        app.exit(0);
      }, 450);
    }
  });
});

ipcMain.handle('cancel-update-download', () => {
  cancelActiveDownload();
  return true;
});

ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory']
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('select-auto-files', async () => {
  const props = process.platform === 'darwin'
    ? ['openFile', 'openDirectory', 'multiSelections']
    : ['openFile', 'multiSelections'];
  const result = await dialog.showOpenDialog(mainWindow, { properties: props });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('select-extract-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: 'Archives',
        extensions: ['zip', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'cab', 'iso', 'lzma']
      },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('select-compress-targets', async () => {
  const props = process.platform === 'darwin'
    ? ['openFile', 'openDirectory', 'multiSelections']
    : ['openFile', 'multiSelections'];
  const result = await dialog.showOpenDialog(mainWindow, { properties: props });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('select-compress-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'multiSelections']
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('inspect-paths', async (_event, paths) => {
  const valid = [];
  for (const p of (paths || [])) {
    if (!p || !fs.existsSync(p)) continue;
    try {
      const stat = fs.statSync(p);
      const isDir = stat.isDirectory();
      const isArchive = !isDir && ARCHIVE_EXT_RE.test(p);
      valid.push({ path: p, isDir, isArchive });
    } catch (_) {}
  }

  if (valid.length === 0) {
    return { action: 'none', paths: [], archives: [], nonArchives: [] };
  }

  const allArchives = valid.every((item) => item.isArchive);
  return {
    action: allArchives ? 'extract' : 'compress',
    paths: valid.map((v) => v.path),
    archives: valid.filter((v) => v.isArchive).map((v) => v.path),
    nonArchives: valid.filter((v) => !v.isArchive).map((v) => v.path)
  };
});

// 解凍処理
ipcMain.handle('extract-archive', async (_event, { archivePath, destBaseDir, password, lang }) => {
  const isEn = lang === 'en';
  if (!fs.existsSync(archivePath)) {
    throw new Error(isEn ? 'Archive file not found.' : '指定されたアーカイブが存在しません。');
  }

  isBusy = true;
  try {
    const baseName = getArchiveBaseName(archivePath).normalize('NFC');
    const parentDir = destBaseDir || path.dirname(archivePath);
    const outDir = getUniquePath(path.join(parentDir, baseName));
    fs.mkdirSync(outDir, { recursive: true });

    const lower = archivePath.toLowerCase();
    const isZip = lower.endsWith('.zip');

    if (isZip && !password) {
      try {
        sendProgress({
          percentage: 1,
          processedBytes: 0,
          totalBytes: 0,
          file: isEn ? 'Analyzing ZIP structure...' : 'ZIP構造を解析中...'
        });
        await yieldTick();

        const zip = new AdmZip(archivePath);
        const entries = zip.getEntries();
        const validEntries = [];
        let totalBytes = 0;

        for (const entry of entries) {
          const decodedName = decodeZipEntryName(entry);
          if (!decodedName || isJunkEntry(decodedName)) continue;
          const size = entry.isDirectory ? 0 : (entry.header ? (entry.header.size || 0) : 0);
          validEntries.push({ entry, decodedName, size });
          totalBytes += size;
        }

        const resolvedRoot = path.resolve(outDir);
        const totalCount = validEntries.length || 1;
        let processedBytes = 0;
        let processedCount = 0;
        let extractedCount = 0;
        let lastEmitTime = 0;

        for (const item of validEntries) {
          const { entry, decodedName, size } = item;
          const safeTarget = path.resolve(outDir, decodedName);
          if (!safeTarget.startsWith(resolvedRoot + path.sep) && safeTarget !== resolvedRoot) {
            processedCount++;
            continue;
          }

          if (entry.isDirectory) {
            fs.mkdirSync(safeTarget, { recursive: true });
          } else {
            fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
            const data = entry.getData();
            fs.writeFileSync(safeTarget, data);
            extractedCount++;
            processedBytes += size || data.length;
          }

          processedCount++;
          const now = Date.now();
          const isLast = processedCount === totalCount;
          if (isLast || now - lastEmitTime >= 35) {
            lastEmitTime = now;
            const pct = totalBytes > 0
              ? Math.min(100, Math.round((processedBytes / totalBytes) * 100))
              : Math.min(100, Math.round((processedCount / totalCount) * 100));
            sendProgress({
              percentage: isLast ? 100 : Math.min(99, pct),
              processedBytes,
              totalBytes,
              file: decodedName
            });
            await yieldTick();
          }
        }

        sendProgress({
          percentage: 100,
          processedBytes: totalBytes,
          totalBytes,
          file: isEn ? 'Extraction complete' : '解凍完了'
        });

        return { success: true, outputPath: outDir, count: extractedCount, engine: 'PulseZip UTF-8/CP932 Engine' };
      } catch (err) {
        if (!String(err.message || '').toLowerCase().includes('encrypt')) {
          throw err;
        }
      }
    }

    const archiveSize = fs.statSync(archivePath).size;
    const isCompoundTar = /\.(tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(lower);

    const args = ['x', archivePath, `-o${outDir}`, '-y', '-bsp1', '-scsUTF-8'];
    if (password) {
      args.push(`-p${password}`);
    } else {
      args.push('-p');
    }

    sendProgress({ percentage: 2, processedBytes: 0, totalBytes: archiveSize, file: path.basename(archivePath) });
    await run7za(args, (pct, curFile) => {
      const scaled = isCompoundTar ? Math.round(pct * 0.5) : Math.min(98, pct);
      sendProgress({
        percentage: scaled,
        processedBytes: Math.round((scaled / 100) * archiveSize),
        totalBytes: archiveSize,
        file: curFile || path.basename(archivePath)
      });
    });

    if (isCompoundTar) {
      const innerItems = fs.readdirSync(outDir);
      if (innerItems.length === 1 && innerItems[0].toLowerCase().endsWith('.tar')) {
        const tarPath = path.join(outDir, innerItems[0]);
        await run7za(['x', tarPath, `-o${outDir}`, '-y', '-bsp1', '-scsUTF-8'], (pct, curFile) => {
          const scaled = 50 + Math.round(pct * 0.48);
          sendProgress({
            percentage: scaled,
            processedBytes: Math.round((scaled / 100) * archiveSize),
            totalBytes: archiveSize,
            file: curFile || innerItems[0]
          });
        });
        try {
          fs.unlinkSync(tarPath);
        } catch (_) {}
      }
    }

    normalizeTreeNFC(outDir);
    sendProgress({
      percentage: 100,
      processedBytes: archiveSize,
      totalBytes: archiveSize,
      file: isEn ? 'NFC Normalization Complete' : 'NFC正規化完了'
    });

    return { success: true, outputPath: outDir, engine: '7za + NFC Normalizer' };
  } finally {
    isBusy = false;
  }
});

// 圧縮処理
ipcMain.handle('compress-files', async (_event, { sourcePaths, destDir, format, level, password, archiveName, lang }) => {
  const isEn = lang === 'en';
  if (!sourcePaths || sourcePaths.length === 0) {
    throw new Error(isEn ? 'No files or folders selected.' : '圧縮対象のファイルまたはフォルダが指定されていません。');
  }

  isBusy = true;
  try {
    const fmt = format || 'zip';
    const targetDir = destDir || path.dirname(sourcePaths[0]);
    const defaultBase = sourcePaths.length === 1
      ? path.basename(sourcePaths[0]).normalize('NFC')
      : `PulseZip_${new Date().toISOString().slice(0, 10)}`;
    const cleanBase = (archiveName && archiveName.trim() ? archiveName.trim() : defaultBase).normalize('NFC');
    const ext = fmt === 'tar.gz' ? '.tar.gz' : `.${fmt}`;
    const outPath = getUniquePath(path.join(targetDir, `${cleanBase}${ext}`));

    const zlibLevel = level === 'fast' ? 1 : level === 'ultra' ? 9 : 6;
    const sevenLevel = level === 'fast' ? 1 : level === 'ultra' ? 9 : 5;

    sendProgress({
      percentage: 0,
      processedBytes: 0,
      totalBytes: 0,
      file: isEn ? 'Scanning files...' : 'ファイルをスキャン中...'
    });

    const { files, emptyDirs, totalBytes } = await collectSourceEntries(sourcePaths);

    if (fmt === 'zip' && !password) {
      let readBytes = 0;
      let lastEmit = 0;

      sendProgress({
        percentage: 1,
        processedBytes: 0,
        totalBytes,
        file: files[0] ? files[0].arcName : path.basename(outPath)
      });

      const finalSize = await createCleanZip({
        files,
        emptyDirs,
        outPath,
        zlibLevel,
        onProgress: (chunkBytes, curName) => {
          readBytes += chunkBytes;
          const now = Date.now();
          if (now - lastEmit < 32) return;
          lastEmit = now;

          const pct = totalBytes > 0
            ? Math.min(98, Math.max(1, Math.round((readBytes / totalBytes) * 98)))
            : 50;

          sendProgress({
            percentage: pct,
            processedBytes: Math.min(readBytes, totalBytes),
            totalBytes,
            file: curName || path.basename(outPath)
          });
        }
      });

      sendProgress({
        percentage: 100,
        processedBytes: totalBytes,
        totalBytes,
        file: path.basename(outPath)
      });

      return { success: true, outputPath: outPath, size: finalSize, engine: 'PulseZip UTF-8 Clean ZIP' };
    }

    const excludeFlags = ['-xr!.DS_Store', '-xr!__MACOSX', '-xr!._*', '-xr!Thumbs.db', '-xr!desktop.ini'];

    if (fmt === 'tar.gz') {
      const tempTar = getUniquePath(path.join(targetDir, `.${cleanBase}_tmp.tar`));
      try {
        await run7za(['a', '-ttar', '-bsp1', '-scsUTF-8', ...excludeFlags, tempTar, ...sourcePaths], (pct, curFile) => {
          const scaled = Math.round(pct * 0.45);
          sendProgress({
            percentage: scaled,
            processedBytes: Math.round((scaled / 100) * totalBytes),
            totalBytes,
            file: curFile || (isEn ? 'Building TAR archive...' : 'TAR アーカイブ生成中...')
          });
        });
        await run7za(['a', '-tgzip', `-mx=${sevenLevel}`, '-bsp1', outPath, tempTar], (pct, curFile) => {
          const scaled = 45 + Math.round(pct * 0.55);
          sendProgress({
            percentage: scaled,
            processedBytes: Math.round((scaled / 100) * totalBytes),
            totalBytes,
            file: curFile || (isEn ? 'Compressing GZIP...' : 'GZIP 圧縮中...')
          });
        });
      } finally {
        if (fs.existsSync(tempTar)) {
          try { fs.unlinkSync(tempTar); } catch (_) {}
        }
      }
      const size = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
      return { success: true, outputPath: outPath, size, engine: '7za TAR.GZ' };
    }

    const typeFlag = fmt === '7z' ? '-t7z' : '-tzip';
    const args = ['a', typeFlag, `-mx=${sevenLevel}`, '-bsp1', '-scsUTF-8', ...excludeFlags];
    if (fmt === 'zip') {
      args.push('-mcu=on');
    }
    if (password) {
      args.push(`-p${password}`);
      if (fmt === '7z') args.push('-mhe=on');
    }
    args.push(outPath, ...sourcePaths);

    await run7za(args, (pct, curFile) => {
      const clamped = Math.min(99, pct);
      sendProgress({
        percentage: clamped,
        processedBytes: Math.round((clamped / 100) * totalBytes),
        totalBytes,
        file: curFile || path.basename(outPath)
      });
    });

    sendProgress({
      percentage: 100,
      processedBytes: totalBytes,
      totalBytes,
      file: path.basename(outPath)
    });

    const size = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
    return { success: true, outputPath: outPath, size, engine: `7za ${fmt.toUpperCase()}` };
  } finally {
    isBusy = false;
  }
});
