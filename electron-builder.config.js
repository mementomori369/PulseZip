const hasFormalMacCert = Boolean(process.env.CSC_LINK && process.env.CSC_KEY_PASSWORD);
const hasAppleNotarizeCreds =
  Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID) ||
  Boolean(process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER);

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
    // Formal cert mode -> hardenedRuntime + entitlements + Apple notarization
    // Free ad-hoc mode -> identity: null + hardenedRuntime: false (bottom-up ad-hoc signed in afterPack)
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
    target: [
      {
        target: 'nsis',
        arch: ['x64']
      },
      {
        target: 'portable',
        arch: ['x64']
      }
    ]
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    artifactName: '${productName}-${version}-win-${arch}-Setup.${ext}'
  },
  portable: {
    artifactName: '${productName}-${version}-win-${arch}-Portable.${ext}'
  }
};
