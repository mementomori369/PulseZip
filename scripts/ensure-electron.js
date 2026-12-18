const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const electronDir = path.join(projectRoot, 'node_modules', 'electron');
const pathTxt = path.join(electronDir, 'path.txt');
const distDir = path.join(electronDir, 'dist');

function getExpectedPlatformPath() {
  if (process.platform === 'darwin') return 'Electron.app/Contents/MacOS/Electron';
  if (process.platform === 'win32') return 'electron.exe';
  return 'electron';
}

function isElectronReady() {
  try {
    if (!fs.existsSync(pathTxt)) return false;
    const rel = fs.readFileSync(pathTxt, 'utf8').trim();
    if (!rel) return false;
    const binPath = path.join(distDir, rel);
    return fs.existsSync(binPath);
  } catch (_) {
    return false;
  }
}

function runCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  return res.status === 0;
}

async function downloadWithFetch(url, destFile) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} (${url})`);
  }
  const arrayBuf = await res.arrayBuffer();
  fs.writeFileSync(destFile, Buffer.from(arrayBuf));
}

async function main() {
  if (!fs.existsSync(electronDir)) {
    console.error('[PulseZip] node_modules/electron が見つかりません。先に npm install を実行してください。');
    process.exit(1);
  }

  if (isElectronReady()) {
    console.log('[PulseZip] Electron binary verified.');
    process.exit(0);
  }

  console.log(`[PulseZip] Electron バイナリが未配置のため自動セットアップを開始します (Node ${process.version}, ${process.platform}/${process.arch})...`);

  if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) {
    console.log('[PulseZip] 注意: 環境変数 ELECTRON_SKIP_BINARY_DOWNLOAD が検出されたため一時解除して続行します。');
  }

  // Step 1: 公式 install.js をクリーン環境で試行
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_SKIP_BINARY_DOWNLOAD;
  delete cleanEnv.ELECTRON_OVERRIDE_DIST_PATH;

  const installJs = path.join(electronDir, 'install.js');
  if (fs.existsSync(installJs)) {
    console.log('[PulseZip] Step 1: electron/install.js を実行中...');
    runCommand(process.execPath, [installJs], { cwd: electronDir, env: cleanEnv });
  }

  if (isElectronReady()) {
    console.log('[PulseZip] Step 1 で Electron バイナリの配置が完了しました！');
    process.exit(0);
  }

  // Step 2: Node v26 等で install.js が無言終了/失敗した場合の直接取得フォールバック
  const pkg = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8'));
  const version = pkg.version;
  const platform = process.platform;
  const arch = process.arch;
  const zipName = `electron-v${version}-${platform}-${arch}.zip`;
  const downloadUrl = `https://github.com/electron/electron/releases/download/v${version}/${zipName}`;
  const tmpZip = path.join(os.tmpdir(), `pulsezip-${zipName}`);

  console.log(`[PulseZip] Step 2: 公式リリースから直接取得します -> ${downloadUrl}`);

  try {
    if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);

    let downloaded = false;
    if (platform === 'darwin' || platform === 'linux') {
      downloaded = runCommand('curl', ['-fL', '--progress-bar', '-o', tmpZip, downloadUrl]);
    }
    if (!downloaded) {
      console.log('[PulseZip] Node fetch でダウンロード中...');
      await downloadWithFetch(downloadUrl, tmpZip);
    }

    if (!fs.existsSync(tmpZip) || fs.statSync(tmpZip).size < 1000000) {
      throw new Error('ダウンロードした Electron ZIP が不完全です。ネットワーク接続を確認してください。');
    }

    fs.rmSync(distDir, { recursive: true, force: true });
    fs.mkdirSync(distDir, { recursive: true });

    console.log('[PulseZip] Electron バイナリを展開中...');
    let extracted = false;
    if (platform === 'darwin' || platform === 'linux') {
      extracted = runCommand('unzip', ['-q', '-o', tmpZip, '-d', distDir]);
    } else if (platform === 'win32') {
      extracted = runCommand('tar', ['-xf', tmpZip, '-C', distDir]);
      if (!extracted) {
        extracted = runCommand('powershell', [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path '${tmpZip}' -DestinationPath '${distDir}' -Force`
        ]);
      }
    }

    if (!extracted) {
      throw new Error('Electron ZIP の展開に失敗しました。');
    }

    const platformPath = getExpectedPlatformPath();
    fs.writeFileSync(pathTxt, platformPath, 'utf8');
    fs.writeFileSync(path.join(distDir, 'version'), `v${version}`, 'utf8');

    const fullBinPath = path.join(distDir, platformPath);
    if (platform !== 'win32' && fs.existsSync(fullBinPath)) {
      fs.chmodSync(fullBinPath, 0o755);
    }

    if (!isElectronReady()) {
      throw new Error(`バイナリ展開後も実行ファイルが見つかりません: ${fullBinPath}`);
    }

    console.log('[PulseZip] ⚡ Electron バイナリのセットアップが完了しました！');
  } catch (err) {
    console.error('[PulseZip] Electron セットアップ失敗:', err.message || err);
    process.exit(1);
  } finally {
    try {
      if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
    } catch (_) {}
  }
}

main();
