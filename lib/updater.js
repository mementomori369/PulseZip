const https = require('https');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');
const { spawn } = require('child_process');

const CONOHA_BASE_URL = 'https://arayashiki.link/apps/paluszip/';
const CONOHA_MANIFEST_URLS = [
  `${CONOHA_BASE_URL}version.json`,
  `${CONOHA_BASE_URL}latest.json`
];
const GITHUB_LATEST_API = 'https://api.github.com/repos/mementomori369/PulseZip/releases/latest';
const TRUSTED_SSL_FALLBACK_HOSTS = new Set(['arayashiki.link', 'www.arayashiki.link']);

let activeDownloadReq = null;
let activeDownloadCancelled = false;

function isTlsError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  const tlsCodes = [
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'HOSTNAME_MISMATCH',
    'CERT_NOT_YET_VALID'
  ];
  return (
    tlsCodes.includes(code) ||
    msg.includes('certificate') ||
    msg.includes('altnames') ||
    msg.includes('conohawing') ||
    msg.includes('tls') ||
    msg.includes('ssl')
  );
}

function canUseSslFallback(hostname) {
  const host = String(hostname || '').toLowerCase();
  return TRUSTED_SSL_FALLBACK_HOSTS.has(host) || host.endsWith('.conohawing.com');
}

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function getPlatformTargetInfo() {
  if (process.platform === 'darwin') {
    if (process.arch === 'arm64') {
      return {
        key: 'macArm64',
        altKeys: ['mac_arm64', 'darwinArm64', 'darwin_arm64', 'macSilicon', 'mac'],
        labelJa: 'macOS (Apple Silicon · 自動更新対応)',
        labelEn: 'macOS (Apple Silicon · Auto-Update)',
        ext: '.dmg'
      };
    }
    return {
      key: 'macX64',
      altKeys: ['mac_x64', 'darwinX64', 'darwin_x64', 'macIntel', 'mac'],
      labelJa: 'macOS (Intel · 自動更新対応)',
      labelEn: 'macOS (Intel · Auto-Update)',
      ext: '.dmg'
    };
  }
  return {
    key: 'winExe',
    altKeys: ['win_exe', 'winSetup', 'win_setup', 'winInstaller', 'win_installer', 'windowsExe', 'windows', 'win', 'winZip', 'win_zip'],
    labelJa: 'Windows (NSIS インストーラー · 自動更新対応)',
    labelEn: 'Windows (NSIS Installer · Auto-Update)',
    ext: '.exe'
  };
}

function requestText(rawUrl, { allowInsecure = false, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) {
      reject(new Error('リダイレクト回数が上限を超えました'));
      return;
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_) {
      reject(new Error(`URL形式が不正です: ${rawUrl}`));
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const options = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      timeout: 12000,
      headers: {
        'User-Agent': 'PulseZip-Updater/1.1.2',
        'Accept': 'application/json, text/plain, */*',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache'
      }
    };

    if (isHttps) {
      options.servername = parsed.hostname;
      options.rejectUnauthorized = !allowInsecure;
    }

    const req = mod.request(options, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, rawUrl).toString();
        requestText(nextUrl, { allowInsecure, redirects: redirects + 1 })
          .then(resolve)
          .catch(reject);
        return;
      }

      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (status >= 200 && status < 300) {
          resolve({ status, body, url: rawUrl, usedSslFallback: allowInsecure });
        } else {
          const err = new Error(`HTTP ${status}`);
          err.statusCode = status;
          reject(err);
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('サーバーへの接続がタイムアウトしました'));
    });

    req.on('error', (err) => {
      if (isHttps && !allowInsecure && isTlsError(err) && canUseSslFallback(parsed.hostname)) {
        requestText(rawUrl, { allowInsecure: true, redirects })
          .then(resolve)
          .catch(reject);
        return;
      }
      reject(err);
    });

    req.end();
  });
}

function resolveDownloadUrl(manifest, baseUrl, targetInfo) {
  const downloads = manifest.downloads || manifest.files || manifest.assets || {};
  const candidates = [targetInfo.key, ...targetInfo.altKeys];

  let picked = null;
  for (const k of candidates) {
    if (typeof downloads[k] === 'string' && downloads[k].trim()) {
      picked = downloads[k].trim();
      break;
    }
  }

  if (!picked && typeof manifest.downloadUrl === 'string' && manifest.downloadUrl.trim()) {
    picked = manifest.downloadUrl.trim();
  }
  if (!picked && typeof manifest.url === 'string' && manifest.url.trim()) {
    picked = manifest.url.trim();
  }

  if (!picked) return null;
  try {
    return new URL(picked, baseUrl).toString();
  } catch (_) {
    return picked;
  }
}

async function fetchManifestFromConoHa() {
  let lastErr = null;
  for (const baseManifestUrl of CONOHA_MANIFEST_URLS) {
    const bustUrl = `${baseManifestUrl}?_t=${Date.now()}`;
    try {
      const res = await requestText(bustUrl);
      const clean = res.body.replace(/^\uFEFF/, '').trim();
      const parsed = JSON.parse(clean);
      if (parsed && parsed.version) {
        return {
          manifest: parsed,
          source: 'ConoHa',
          manifestUrl: baseManifestUrl,
          usedSslFallback: res.usedSslFallback
        };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('ConoHa サーバーから更新情報を取得できませんでした');
}

async function fetchManifestFromGitHubFallback() {
  const res = await requestText(GITHUB_LATEST_API);
  const rel = JSON.parse(res.body);
  const ver = String(rel.tag_name || '').replace(/^v/i, '');
  if (!ver) throw new Error('GitHub リリース情報にバージョンが含まれていません');

  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const findAsset = (re) => {
    const hit = assets.find((a) => re.test(a.name || ''));
    return hit ? hit.browser_download_url : null;
  };

  return {
    manifest: {
      appName: 'PulseZip',
      version: ver,
      releaseDate: rel.published_at ? String(rel.published_at).slice(0, 10) : '',
      notes: rel.body ? [String(rel.body).split('\n')[0]] : [],
      notesEn: rel.body ? [String(rel.body).split('\n')[0]] : [],
      downloads: {
        macArm64: findAsset(/mac-arm64\.dmg$/i) || findAsset(/arm64\.dmg$/i),
        macX64: findAsset(/mac-x64\.dmg$/i) || findAsset(/x64\.dmg$/i),
        winExe: findAsset(/Setup.*\.exe$/i) || findAsset(/\.exe$/i),
        winZip: findAsset(/win-x64\.zip$/i) || findAsset(/\.zip$/i)
      }
    },
    source: 'GitHub Releases (Fallback)',
    manifestUrl: GITHUB_LATEST_API,
    usedSslFallback: false
  };
}

async function checkForUpdates(currentVersion) {
  const targetInfo = getPlatformTargetInfo();
  let fetched;
  let conohaError = null;

  try {
    fetched = await fetchManifestFromConoHa();
  } catch (err) {
    conohaError = err;
    try {
      fetched = await fetchManifestFromGitHubFallback();
    } catch (_) {
      const code = conohaError && conohaError.statusCode;
      if (code === 404) {
        throw new Error(
          `ConoHa サーバーに version.json が見つかりません (${CONOHA_BASE_URL}version.json)。サーバーへアップロード後に再確認してください。`
        );
      }
      throw new Error(
        `更新サーバーへ接続できませんでした: ${(conohaError && conohaError.message) || 'Unknown error'}`
      );
    }
  }

  const { manifest, source, manifestUrl, usedSslFallback } = fetched;
  const latestVersion = String(manifest.version || '').replace(/^v/i, '').trim();
  const cmp = compareSemver(latestVersion, currentVersion);
  const downloadUrl = resolveDownloadUrl(manifest, CONOHA_BASE_URL, targetInfo);

  const notesJa = Array.isArray(manifest.notes)
    ? manifest.notes
    : (typeof manifest.notes === 'string' && manifest.notes ? [manifest.notes] : []);
  const notesEn = Array.isArray(manifest.notesEn)
    ? manifest.notesEn
    : notesJa;

  return {
    currentVersion,
    latestVersion,
    hasUpdate: cmp > 0,
    isUpToDate: cmp <= 0,
    releaseDate: manifest.releaseDate || '',
    notesJa,
    notesEn,
    downloadUrl,
    canAutoInstall: Boolean(
      downloadUrl && (
        (process.platform === 'win32' && /\.exe(\?|$)/i.test(downloadUrl)) ||
        (process.platform === 'darwin' && /\.dmg(\?|$)/i.test(downloadUrl))
      )
    ),
    platformLabelJa: targetInfo.labelJa,
    platformLabelEn: targetInfo.labelEn,
    source,
    manifestUrl,
    usedSslFallback,
    checkedAt: new Date().toISOString()
  };
}

function getUniqueDownloadPath(dir, filename) {
  const safeName = path.basename(filename || 'PulseZip-update').replace(/[<>:"/\\|?*]/g, '_');
  const full = path.join(dir, safeName);
  if (!fs.existsSync(full)) return full;
  try {
    fs.unlinkSync(full);
    return full;
  } catch (_) {}
  const ext = path.extname(safeName);
  const base = path.basename(safeName, ext);
  let i = 1;
  while (true) {
    const candidate = path.join(dir, `${base}_${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
    i++;
  }
}

function cancelActiveDownload() {
  activeDownloadCancelled = true;
  if (activeDownloadReq) {
    try {
      activeDownloadReq.destroy(new Error('USER_CANCELLED'));
    } catch (_) {}
    activeDownloadReq = null;
  }
}

function downloadUpdateFile(downloadUrl, destDir, onProgress) {
  activeDownloadCancelled = false;

  const attempt = (rawUrl, allowInsecure, redirects) => {
    return new Promise((resolve, reject) => {
      if (activeDownloadCancelled) {
        reject(new Error('USER_CANCELLED'));
        return;
      }
      if (redirects > 8) {
        reject(new Error('リダイレクト回数が上限を超えました'));
        return;
      }

      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch (_) {
        reject(new Error(`ダウンロードURLが不正です: ${rawUrl}`));
        return;
      }

      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const options = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        timeout: 30000,
        headers: {
          'User-Agent': 'PulseZip-Updater/1.1.2',
          'Accept': '*/*'
        }
      };

      if (isHttps) {
        options.servername = parsed.hostname;
        options.rejectUnauthorized = !allowInsecure;
      }

      const req = mod.request(options, (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, rawUrl).toString();
          attempt(nextUrl, allowInsecure, redirects + 1).then(resolve).catch(reject);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`ダウンロードに失敗しました (HTTP ${status})`));
          return;
        }

        const totalBytes = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let fileName = decodeURIComponent(path.basename(parsed.pathname) || 'PulseZip-update');
        const disp = res.headers['content-disposition'];
        if (disp) {
          const m = disp.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
          if (m && m[1]) fileName = decodeURIComponent(m[1].trim());
        }

        fs.mkdirSync(destDir, { recursive: true });
        const finalPath = getUniqueDownloadPath(destDir, fileName);
        const partPath = `${finalPath}.part`;
        const fileStream = fs.createWriteStream(partPath);

        let downloadedBytes = 0;
        let lastEmit = 0;
        const startTime = Date.now();

        const cleanupPart = () => {
          try { fileStream.destroy(); } catch (_) {}
          try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch (_) {}
        };

        res.on('data', (chunk) => {
          if (activeDownloadCancelled) {
            cleanupPart();
            res.destroy();
            return;
          }
          downloadedBytes += chunk.length;
          const now = Date.now();
          if (onProgress && (now - lastEmit >= 50 || (totalBytes > 0 && downloadedBytes >= totalBytes))) {
            lastEmit = now;
            const elapsedSec = Math.max(0.1, (now - startTime) / 1000);
            const speedBps = Math.round(downloadedBytes / elapsedSec);
            const percentage = totalBytes > 0
              ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
              : 0;
            onProgress({
              percentage,
              downloadedBytes,
              totalBytes,
              speedBps,
              fileName: path.basename(finalPath)
            });
          }
        });

        res.on('error', (err) => {
          cleanupPart();
          reject(err);
        });

        fileStream.on('error', (err) => {
          cleanupPart();
          reject(err);
        });

        fileStream.on('finish', () => {
          fileStream.close(() => {
            if (activeDownloadCancelled) {
              cleanupPart();
              reject(new Error('USER_CANCELLED'));
              return;
            }
            try {
              fs.renameSync(partPath, finalPath);
              if (onProgress) {
                onProgress({
                  percentage: 100,
                  downloadedBytes,
                  totalBytes: totalBytes || downloadedBytes,
                  speedBps: 0,
                  fileName: path.basename(finalPath)
                });
              }
              activeDownloadReq = null;
              resolve({
                success: true,
                filePath: finalPath,
                fileName: path.basename(finalPath),
                size: downloadedBytes
              });
            } catch (renameErr) {
              cleanupPart();
              reject(renameErr);
            }
          });
        });

        res.pipe(fileStream);
      });

      activeDownloadReq = req;

      req.on('timeout', () => {
        req.destroy(new Error('ダウンロードがタイムアウトしました'));
      });

      req.on('error', (err) => {
        activeDownloadReq = null;
        if (activeDownloadCancelled || String(err.message) === 'USER_CANCELLED') {
          reject(new Error('USER_CANCELLED'));
          return;
        }
        if (isHttps && !allowInsecure && isTlsError(err) && canUseSslFallback(parsed.hostname)) {
          attempt(rawUrl, true, redirects).then(resolve).catch(reject);
          return;
        }
        reject(err);
      });

      req.end();
    });
  };

  return attempt(downloadUrl, false, 0);
}

function getCurrentMacAppBundlePath() {
  const execPath = process.execPath || '';
  const marker = '.app/Contents/MacOS/';
  const idx = execPath.indexOf(marker);
  if (idx === -1) return null;
  return execPath.slice(0, idx + 4);
}

function isDirWritable(dirPath) {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Self-update applier:
 * - Windows (.exe): runs NSIS installer silently (/S) via detached UTF-8 PowerShell helper,
 *   falls back to GUI installer if elevation is required, then relaunches updated PulseZip.exe automatically.
 * - macOS (.dmg): mounts DMG silently via detached bash helper, swaps .app safely with ditto + backup rollback,
 *   strips quarantine xattr, unmounts DMG, and relaunches updated PulseZip.app automatically.
 * - Dev mode (!app.isPackaged): opens the installer file directly so node_modules/electron is never overwritten.
 */
async function applyDownloadedUpdate({ filePath, app, shell, onBeforeQuit }) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('更新ファイルが見つかりません。もう一度ダウンロードしてください。');
  }

  const lower = filePath.toLowerCase();

  // Development mode: open file directly instead of overwriting node_modules/electron
  if (!app.isPackaged) {
    await shell.openPath(filePath);
    return { mode: 'dev-opened', filePath };
  }

  // Windows NSIS Installer (.exe) seamless auto-update & relaunch
  if (process.platform === 'win32' && lower.endsWith('.exe')) {
    const workDir = path.join(os.tmpdir(), 'PulseZip-Update');
    fs.mkdirSync(workDir, { recursive: true });
    const ps1Path = path.join(workDir, 'apply-pulsezip-update.ps1');

    // Pure single-quoted string lines — zero JS template literal interpolation conflicts
    const psLines = [
      'param(',
      '  [int]$OldPid,',
      '  [string]$InstallerPath,',
      '  [string]$CurrentExe',
      ')',
      '$ErrorActionPreference = "SilentlyContinue"',
      'try {',
      '  Wait-Process -Id $OldPid -Timeout 15 -ErrorAction SilentlyContinue',
      '} catch {}',
      'Start-Sleep -Milliseconds 800',
      '',
      'if (-not (Test-Path -LiteralPath $InstallerPath)) { exit 1 }',
      '',
      '$proc = Start-Process -FilePath $InstallerPath -ArgumentList "/S" -Wait -PassThru',
      'if ($null -eq $proc -or $proc.ExitCode -ne 0) {',
      '  Start-Process -FilePath $InstallerPath',
      '  exit 0',
      '}',
      '',
      'Start-Sleep -Milliseconds 900',
      '',
      '$launchExe = $null',
      '$regPaths = @(',
      '  "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",',
      '  "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*"',
      ')',
      'foreach ($rp in $regPaths) {',
      '  $items = Get-ItemProperty $rp -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like "PulseZip*" }',
      '  foreach ($it in $items) {',
      '    if ($it.InstallLocation) {',
      '      $cand = Join-Path $it.InstallLocation "PulseZip.exe"',
      '      if (Test-Path -LiteralPath $cand) { $launchExe = $cand; break }',
      '    }',
      '  }',
      '  if ($launchExe) { break }',
      '}',
      '',
      'if (-not $launchExe) {',
      '  $defaultExe = Join-Path $env:LOCALAPPDATA "Programs\\PulseZip\\PulseZip.exe"',
      '  if (Test-Path -LiteralPath $defaultExe) { $launchExe = $defaultExe }',
      '}',
      'if (-not $launchExe -and $CurrentExe -and (Test-Path -LiteralPath $CurrentExe)) {',
      '  $launchExe = $CurrentExe',
      '}',
      'if ($launchExe) {',
      '  Start-Process -FilePath $launchExe',
      '}',
      '',
      'Start-Sleep -Seconds 2',
      'Remove-Item -LiteralPath $InstallerPath -Force -ErrorAction SilentlyContinue',
      'Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue'
    ];

    // Write UTF-8 with BOM so Windows PowerShell 5.1 parses Japanese paths reliably
    fs.writeFileSync(ps1Path, '\uFEFF' + psLines.join('\r\n'), 'utf8');

    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden',
        '-File', ps1Path,
        '-OldPid', String(process.pid),
        '-InstallerPath', filePath,
        '-CurrentExe', process.execPath
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }
    );
    child.unref();

    if (typeof onBeforeQuit === 'function') {
      onBeforeQuit();
    }
    return { mode: 'auto-restarting', platform: 'win32', filePath };
  }

  // macOS (.dmg) seamless mount -> ditto swap -> quarantine clear -> relaunch
  if (process.platform === 'darwin' && lower.endsWith('.dmg')) {
    const targetApp = getCurrentMacAppBundlePath();
    if (!targetApp || !isDirWritable(path.dirname(targetApp))) {
      await shell.openPath(filePath);
      return { mode: 'manual-opened', platform: 'darwin', filePath };
    }

    const workDir = path.join(os.tmpdir(), 'PulseZip-Update');
    fs.mkdirSync(workDir, { recursive: true });
    const shPath = path.join(workDir, 'apply-pulsezip-update.sh');

    // Pure single-quoted string lines — zero JS template literal interpolation conflicts
    const shLines = [
      '#!/bin/bash',
      'OLD_PID="$1"',
      'DMG_PATH="$2"',
      'TARGET_APP="$3"',
      'SCRIPT_PATH="$0"',
      'MNT_DIR="/tmp/pulsezip-mnt-$$"',
      'BACKUP_APP="${TARGET_APP}.backup-$$"',
      '',
      'for i in $(seq 1 30); do',
      '  if ! kill -0 "$OLD_PID" 2>/dev/null; then',
      '    break',
      '  fi',
      '  sleep 0.5',
      'done',
      'sleep 0.5',
      '',
      'mkdir -p "$MNT_DIR"',
      'if ! hdiutil attach -nobrowse -readonly -mountpoint "$MNT_DIR" "$DMG_PATH" >/dev/null 2>&1; then',
      '  rmdir "$MNT_DIR" 2>/dev/null || true',
      '  open "$DMG_PATH"',
      '  exit 1',
      'fi',
      '',
      'SRC_APP=$(find "$MNT_DIR" -maxdepth 2 -name "*.app" -print -quit)',
      'if [ -z "$SRC_APP" ] || [ ! -d "$SRC_APP" ]; then',
      '  hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true',
      '  rmdir "$MNT_DIR" 2>/dev/null || true',
      '  open "$DMG_PATH"',
      '  exit 1',
      'fi',
      '',
      'rm -rf "$BACKUP_APP" 2>/dev/null || true',
      'if [ -d "$TARGET_APP" ]; then',
      '  mv "$TARGET_APP" "$BACKUP_APP"',
      'fi',
      '',
      'if ditto "$SRC_APP" "$TARGET_APP"; then',
      '  rm -rf "$BACKUP_APP" 2>/dev/null || true',
      '  xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true',
      'else',
      '  rm -rf "$TARGET_APP" 2>/dev/null || true',
      '  if [ -d "$BACKUP_APP" ]; then',
      '    mv "$BACKUP_APP" "$TARGET_APP"',
      '  fi',
      '  hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true',
      '  rmdir "$MNT_DIR" 2>/dev/null || true',
      '  open "$DMG_PATH"',
      '  exit 1',
      'fi',
      '',
      'hdiutil detach "$MNT_DIR" -force >/dev/null 2>&1 || true',
      'rmdir "$MNT_DIR" 2>/dev/null || true',
      'sleep 0.4',
      'open -n "$TARGET_APP"',
      'rm -f "$DMG_PATH" "$SCRIPT_PATH" 2>/dev/null || true'
    ];

    fs.writeFileSync(shPath, shLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o755 });

    const child = spawn('/bin/bash', [shPath, String(process.pid), filePath, targetApp], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();

    if (typeof onBeforeQuit === 'function') {
      onBeforeQuit();
    }
    return { mode: 'auto-restarting', platform: 'darwin', filePath };
  }

  // Fallback for any other archive format (e.g. winZip)
  await shell.openPath(filePath);
  return { mode: 'manual-opened', platform: process.platform, filePath };
}

module.exports = {
  CONOHA_BASE_URL,
  checkForUpdates,
  downloadUpdateFile,
  cancelActiveDownload,
  applyDownloadedUpdate
};
