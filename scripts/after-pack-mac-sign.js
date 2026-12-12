const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MACHO_MAGICS = [
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]), // MH_MAGIC (32-bit BE)
  Buffer.from([0xce, 0xfa, 0xed, 0xfe]), // MH_CIGAM (32-bit LE)
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), // MH_MAGIC_64 (64-bit BE)
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), // MH_CIGAM_64 (64-bit LE)
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // FAT_MAGIC (Universal BE)
  Buffer.from([0xbe, 0xba, 0xfe, 0xca]), // FAT_CIGAM (Universal LE)
  Buffer.from([0xca, 0xfe, 0xba, 0xbf]), // FAT_MAGIC_64
  Buffer.from([0xbf, 0xba, 0xfe, 0xca]), // FAT_CIGAM_64
];

function isMachO(filePath) {
  let fd;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 4) return false;
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead < 4) return false;
    return MACHO_MAGICS.some((magic) => header.equals(magic));
  } catch (_) {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function walkTargets(dir, machos, bundles) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      walkTargets(fullPath, machos, bundles);
      if (/\.(framework|app|xpc|plugin|qlgenerator)$/i.test(entry.name)) {
        bundles.push(fullPath);
      }
    } else if (entry.isFile()) {
      if (isMachO(fullPath)) {
        machos.push(fullPath);
      }
    }
  }
}

function depthOf(p) {
  return p.split(path.sep).length;
}

function runCmd(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit' });
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' && context.electronPlatformName !== 'mas') {
    return;
  }

  // Formal Developer ID signing configured -> skip ad-hoc hook and let electron-builder sign & notarize
  const hasFormalCert = Boolean(process.env.CSC_LINK && process.env.CSC_KEY_PASSWORD);
  if (hasFormalCert) {
    console.log('[PulseZip Sign] Apple Developer certificate detected; deferring to formal signing & notarization.');
    return;
  }

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  if (!fs.existsSync(appPath)) {
    throw new Error(`[PulseZip Sign] App bundle not found: ${appPath}`);
  }

  console.log(`[PulseZip Sign] Starting clean bottom-up ad-hoc signing for ${appPath}...`);

  // Remove any stale extended attributes / FinderInfo before sealing resources
  runCmd('xattr', ['-cr', appPath]);

  const machos = [];
  const bundles = [];
  walkTargets(appPath, machos, bundles);

  // Sort deepest-first so nested libraries/helpers are signed before enclosing frameworks/apps
  machos.sort((a, b) => depthOf(b) - depthOf(a));
  bundles.sort((a, b) => depthOf(b) - depthOf(a));

  if (machos.length === 0) {
    throw new Error('[PulseZip Sign] Zero Mach-O binaries found inside app bundle; aborting to prevent broken signature.');
  }

  console.log(`[PulseZip Sign] Signing ${machos.length} Mach-O binaries and ${bundles.length} nested bundles...`);

  for (const bin of machos) {
    runCmd('codesign', ['--force', '--sign', '-', bin]);
  }

  for (const bundle of bundles) {
    runCmd('codesign', ['--force', '--sign', '-', bundle]);
  }

  // Seal top-level .app bundle last
  runCmd('codesign', ['--force', '--sign', '-', appPath]);

  // Strict verification before DMG creation so a damaged signature can never ship
  console.log('[PulseZip Sign] Verifying bundle integrity with codesign --verify --deep --strict...');
  runCmd('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  console.log('[PulseZip Sign] Ad-hoc signature verified valid on disk!');
};
