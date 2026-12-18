const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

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
        labelJa: 'macOS (Apple Silicon)',
        labelEn: 'macOS (Apple Silicon)',
        ext: '.dmg'
      };
    }
    return {
      key: 'macX64',
      altKeys: ['mac_x64', 'darwinX64', 'darwin_x64', 'macIntel', 'mac'],
      labelJa: 'macOS (Intel)',
      labelEn: 'macOS (Intel)',
      ext: '.dmg'
    };
  }
  return {
    key: 'winZip',
    altKeys: ['win_zip', 'winX64', 'win_x64', 'windows', 'win'],
    labelJa: 'Windows (ZIP)',
    labelEn: 'Windows (ZIP)',
    ext: '.zip'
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
    } catch (e) {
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
        'User-Agent': 'PulseZip-Updater/1.1.1',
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
        winZip: findAsset(/win-x64\.zip$/i) || findAsset(/\.zip$/i) || findAsset(/Portable\.exe$/i)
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
          'User-Agent': 'PulseZip-Updater/1.1.1',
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

module.exports = {
  CONOHA_BASE_URL,
  checkForUpdates,
  downloadUpdateFile,
  cancelActiveDownload
};
