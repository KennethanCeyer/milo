import fs from 'node:fs';
import path from 'node:path';
import { createEncryptedVault, saveVaultFile } from '../crypto/vault.js';
import {
  generateCA,
  generateClientCert,
  generateMobileConfig,
  generateServerCert,
  pemToDerBase64
} from '../crypto/pki.js';

function getArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function main(): void {
  const outDir = path.resolve(getArg('--out', path.join(process.env.HOME ?? '.', '.agy-remote'))!);
  const serverHost = getArg('--host', '127.0.0.1')!;
  const serverPort = getArg('--port', '8443')!;
  const extraSans = (getArg('--sans', '') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const iconPath = getArg('--icon');

  const apiKey = process.env.GEMINI_API_KEY ?? process.env.GEMINI_KEY;
  if (!apiKey) {
    console.error('Error: GEMINI_API_KEY (or GEMINI_KEY) environment variable must be set when provisioning.');
    process.exit(1);
  }

  const caDir = path.join(outDir, 'ca');
  const serverDir = path.join(outDir, 'server');
  const clientsDir = path.join(outDir, 'clients');

  const ca = generateCA(caDir);
  const sans = Array.from(new Set([serverHost, 'localhost', '127.0.0.1', ...extraSans]));
  const serverCert = generateServerCert(serverDir, ca.certPath, ca.keyPath, sans);
  const pcClient = generateClientCert(clientsDir, ca.certPath, ca.keyPath, 'pc-mcp', false);
  const iphoneClient = generateClientCert(clientsDir, ca.certPath, ca.keyPath, 'iphone', true);

  const { vault, clientUnlockKeys } = createEncryptedVault(apiKey, [
    { label: 'pc-mcp', fingerprint: pcClient.fingerprint },
    { label: 'iphone', fingerprint: iphoneClient.fingerprint }
  ]);

  const vaultPath = path.join(serverDir, 'vault.json');
  saveVaultFile(vaultPath, vault);
  fs.copyFileSync(ca.certPath, path.join(serverDir, 'ca.crt'));

  // Save client unlock keys strictly in local client directory (NEVER uploaded to server!)
  const pcUnlockPath = path.join(clientsDir, 'pc-mcp.unlock');
  fs.writeFileSync(pcUnlockPath, clientUnlockKeys['pc-mcp'], { mode: 0o600 });

  const iphoneUnlockPath = path.join(clientsDir, 'iphone.unlock');
  fs.writeFileSync(iphoneUnlockPath, clientUnlockKeys['iphone'], { mode: 0o600 });

  // Generate iOS .mobileconfig containing CA + iPhone .p12 + Full-Screen App Web Clip
  const caCertDerBase64 = pemToDerBase64(fs.readFileSync(ca.certPath, 'utf8'));
  const clientP12Base64 = fs.readFileSync(iphoneClient.p12Path!).toString('base64');
  const iconPngBase64 = iconPath && fs.existsSync(iconPath) ? fs.readFileSync(iconPath).toString('base64') : undefined;

  const serverUrl = `https://${serverHost}:${serverPort}`;
  const mobileConfigXml = generateMobileConfig({
    caCertDerBase64,
    clientP12Base64,
    p12Password: iphoneClient.p12Password!,
    serverUrl,
    unlockKey: clientUnlockKeys['iphone'],
    appName: 'Milo',
    iconPngBase64
  });

  const mobileConfigPath = path.join(clientsDir, 'milo-iphone.mobileconfig');
  fs.writeFileSync(mobileConfigPath, mobileConfigXml, { mode: 0o600 });

  const manifest = {
    serverUrl,
    serverFilesToUpload: [
      path.join(serverDir, 'ca.crt'),
      serverCert.certPath,
      serverCert.keyPath,
      vaultPath
    ],
    localClientFiles: {
      caCert: ca.certPath,
      pcCert: pcClient.certPath,
      pcKey: pcClient.keyPath,
      pcUnlock: pcUnlockPath,
      pcFingerprint: pcClient.fingerprint,
      iphoneCert: iphoneClient.certPath,
      iphoneKey: iphoneClient.keyPath,
      iphoneP12: iphoneClient.p12Path,
      iphoneUnlock: iphoneUnlockPath,
      iphoneFingerprint: iphoneClient.fingerprint,
      mobileConfig: mobileConfigPath
    }
  };

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(manifest, null, 2));
}

main();
