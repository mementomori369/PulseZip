// Empty env strings (e.g., unset GitHub Secrets) cause electron-builder to resolve "" as a directory path.
for (const key of [
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER'
]) {
  if (typeof process.env[key] === 'string' && process.env[key].trim() === '') {
    delete process.env[key];
  }
}

const hasFormalMacCert = Boolean(process.env.CSC_LINK && process.env.CSC_KEY_PASSWORD);
const hasAppleNotarizeCreds =
  Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID) ||
  Boolean(process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER);

if (!hasFormalMacCert) {
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
}

module.exports = {
  appId: 'com.keisuke.pulsezip',
  productName: 'PulseZip',
  afterPack: 'scripts/after-pack-mac-sign.js',
  files: [
    'main.js',
    'preload.js',
    'index.html',
    'lib/**/*',
    'assets/**/*',
    'package.json',
    'node_modules/adm-zip/**/*',
    'node_modules/7zip-bin/**/*'
  ],
  asarUnpack: [
    'node_modules/7zip-bin/**/*'
  ],
  directories: {
    buildResources: 'build',
    output: 'dist'
  },
  mac: {
    icon: 'build/icon.png',
    category: 'public.app-category.utilities',
    artifactName: '${productName}-${version}-mac-${arch}.${ext}',
    hardenedRuntime: hasFormalMacCert,
    gatekeeperAssess: false,
    entitlements: hasFormalMacCert ? 'build/entitlements.mac.plist' : undefined,
    entitlementsInherit: hasFormalMacCert ? 'build/entitlements.mac.plist' : undefined,
    identity: hasFormalMacCert ? undefined : null,
    notarize: hasFormalMacCert && hasAppleNotarizeCreds,
    target: [
      {
        target: 'dmg',
        arch: ['arm64', 'x64']
      }
    ]
  },
  win: {
    icon: 'build/icon.ico',
    verifyUpdateCodeSignature: false,
    artifactName: '${productName}-${version}-win-${arch}.${ext}',
    target: [
      {
        target: 'nsis',
        arch: ['x64']
      },
      {
        target: 'zip',
        arch: ['x64']
      }
    ]
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: true,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'PulseZip',
    runAfterFinish: true,
    deleteAppDataOnUninstall: false,
    differentialPackage: false,
    unicode: true,
    artifactName: '${productName}-Setup-${version}-win-${arch}.${ext}'
  }
};
