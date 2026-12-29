import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outPath = path.join(root, 'src', 'extension-key.json');

export function computeExtensionId(publicKeyDer) {
  const hash = crypto.createHash('sha256').update(publicKeyDer).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    const byte = hash[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });

if (fs.existsSync(outPath)) {
  const existing = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  const expectedId = computeExtensionId(Buffer.from(existing.key, 'base64'));
  if (existing.extensionId !== expectedId) {
    existing.extensionId = expectedId;
    fs.writeFileSync(outPath, JSON.stringify(existing, null, 2) + '\n');
  }
  console.log(`Using existing extension ID: ${existing.extensionId}`);
} else {
  const { publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  // Private key is discarded immediately; only public SPKI DER is stored for deterministic Chrome ID.
  const key = publicKey.toString('base64');
  const extensionId = computeExtensionId(publicKey);
  fs.writeFileSync(outPath, JSON.stringify({ key, extensionId }, null, 2) + '\n');
  console.log(`Generated deterministic extension ID: ${extensionId}`);
}
