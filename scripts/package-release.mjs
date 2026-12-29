import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const versionTag = `v${pkg.version}`;
const releaseDir = path.join(root, 'release', versionTag);

if (!fs.existsSync(path.join(distDir, 'manifest.json'))) {
  throw new Error('dist/manifest.json not found. Run `npm run build` first.');
}

const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.json'), 'utf8'));
if (!manifest.key) {
  throw new Error('manifest.json must contain the public "key" for a deterministic Extension ID.');
}

function computeExtensionIdFromPublicKeyB64(b64) {
  const der = Buffer.from(b64, 'base64');
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16))).join('');
}

const extensionId = computeExtensionIdFromPublicKeyB64(manifest.key);

fs.rmSync(releaseDir, { recursive: true, force: true });
fs.mkdirSync(releaseDir, { recursive: true });

// 1) All-in-one standalone alpha bundle for testers (Linux, Windows, macOS)
const bundleRootName = `AlasPDF-${versionTag}`;
const stagingBundleParent = path.join(releaseDir, '_stage_bundle');
const stagingBundleDir = path.join(stagingBundleParent, bundleRootName);
fs.mkdirSync(path.join(stagingBundleDir, 'extension'), { recursive: true });
fs.cpSync(distDir, path.join(stagingBundleDir, 'extension'), { recursive: true });

for (const scriptName of [
  'install-linux.sh',
  'update-linux.sh',
  'uninstall-linux.sh',
  'install-macos.sh',
  'update-macos.sh',
  'install-windows.ps1',
  'update-windows.ps1',
]) {
  const src = path.join(root, 'scripts', scriptName);
  const dest = path.join(stagingBundleDir, scriptName);
  fs.copyFileSync(src, dest);
  if (scriptName.endsWith('.sh')) fs.chmodSync(dest, 0o755);
}
fs.copyFileSync(path.join(root, 'INSTALL.md'), path.join(stagingBundleDir, 'INSTALL.md'));
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stagingBundleDir, 'LICENSE'));

const standaloneZipName = `AlasPDF-${versionTag}-chrome.zip`;
const standaloneZipPath = path.join(releaseDir, standaloneZipName);
execFileSync('zip', ['-qr', standaloneZipPath, bundleRootName], { cwd: stagingBundleParent });
fs.rmSync(stagingBundleParent, { recursive: true, force: true });

// 2) Clean Chrome Web Store upload zip (flat root without "key", ready for Unlisted/Private/Public CWS)
const stagingCwsDir = path.join(releaseDir, '_stage_cws');
fs.cpSync(distDir, stagingCwsDir, { recursive: true });
const cwsManifest = { ...manifest };
delete cwsManifest.key;
fs.writeFileSync(path.join(stagingCwsDir, 'manifest.json'), `${JSON.stringify(cwsManifest, null, 2)}\n`);

const webstoreZipName = `AlasPDF-${versionTag}-webstore.zip`;
const webstoreZipPath = path.join(releaseDir, webstoreZipName);
execFileSync('zip', ['-qr', webstoreZipPath, '.'], { cwd: stagingCwsDir });
fs.rmSync(stagingCwsDir, { recursive: true, force: true });

// 3) Signed CRX3 package (when signing key is present outside the repo)
const keyPath = process.env.ALASPDF_SIGNING_KEY || path.join(os.homedir(), '.config', 'alaspdf', 'alaspdf-signing.pem');
const crxName = `AlasPDF-${versionTag}.crx`;
const crxOutPath = path.join(releaseDir, crxName);
const artifacts = [standaloneZipName, webstoreZipName];

if (fs.existsSync(keyPath)) {
  // Verify private key matches manifest.json public key before signing
  const pem = fs.readFileSync(keyPath, 'utf8');
  const pubDer = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
  const pemId = computeExtensionIdFromPublicKeyB64(pubDer.toString('base64'));
  if (pemId !== extensionId) {
    throw new Error(`Signing key ID (${pemId}) does not match manifest.json key ID (${extensionId})!`);
  }

  const crxStageParent = path.join(releaseDir, '_stage_crx');
  const crxStageExt = path.join(crxStageParent, 'alaspdf');
  fs.cpSync(distDir, crxStageExt, { recursive: true });
  execFileSync('google-chrome', [
    `--pack-extension=${crxStageExt}`,
    `--pack-extension-key=${keyPath}`,
  ], { stdio: 'pipe' });

  const builtCrx = path.join(crxStageParent, 'alaspdf.crx');
  if (!fs.existsSync(builtCrx)) {
    throw new Error('google-chrome --pack-extension did not produce alaspdf.crx');
  }
  fs.renameSync(builtCrx, crxOutPath);
  fs.chmodSync(crxOutPath, 0o644);
  fs.rmSync(crxStageParent, { recursive: true, force: true });
  artifacts.push(crxName);
} else {
  console.warn(`Note: Signing key not found at ${keyPath}; skipping .crx generation.`);
}

// 4) SHA256SUMS.txt
const checksumLines = artifacts.map((name) => {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(releaseDir, name))).digest('hex');
  return `${hash}  ${name}`;
});
fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`);

console.log(`Packaged AlasPDF ${versionTag} (Extension ID: ${extensionId}) -> ${releaseDir}`);
for (const name of [...artifacts, 'SHA256SUMS.txt']) {
  const sz = (fs.statSync(path.join(releaseDir, name)).size / 1024).toFixed(1);
  console.log(`  - ${name} (${sz} KB)`);
}
