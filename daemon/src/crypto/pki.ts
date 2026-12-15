import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getCertFingerprintFromPem } from './vault.js';

export interface CertBundle {
  certPath: string;
  keyPath: string;
  fingerprint: string;
  p12Path?: string;
  p12Password?: string;
}

function runOpenssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

export function generateCA(outDir: string, commonName = 'Milo Private Root CA'): CertBundle {
  fs.mkdirSync(outDir, { recursive: true });
  const keyPath = path.join(outDir, 'ca.key');
  const certPath = path.join(outDir, 'ca.crt');

  runOpenssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath]);
  fs.chmodSync(keyPath, 0o600);

  runOpenssl([
    'req', '-x509', '-new', '-nodes',
    '-key', keyPath,
    '-sha256',
    '-days', '3650',
    '-subj', `/CN=${commonName}/O=Milo`,
    '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-out', certPath
  ]);

  const fingerprint = getCertFingerprintFromPem(fs.readFileSync(certPath));
  return { certPath, keyPath, fingerprint };
}

export function generateServerCert(
  outDir: string,
  caCertPath: string,
  caKeyPath: string,
  sanEntries: string[]
): CertBundle {
  fs.mkdirSync(outDir, { recursive: true });
  const keyPath = path.join(outDir, 'server.key');
  const csrPath = path.join(outDir, 'server.csr');
  const certPath = path.join(outDir, 'server.crt');
  const extPath = path.join(outDir, 'server.ext');

  const sanValue = sanEntries
    .map((entry) => (/^\d+\.\d+\.\d+\.\d+$/.test(entry) ? `IP:${entry}` : `DNS:${entry}`))
    .join(',');

  fs.writeFileSync(
    extPath,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=${sanValue}`
    ].join('\n'),
    'utf8'
  );

  runOpenssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath]);
  fs.chmodSync(keyPath, 0o600);
  runOpenssl(['req', '-new', '-key', keyPath, '-subj', '/CN=milo-daemon/O=Milo', '-out', csrPath]);
  runOpenssl([
    'x509', '-req', '-in', csrPath,
    '-CA', caCertPath, '-CAkey', caKeyPath, '-CAcreateserial',
    '-out', certPath, '-days', '825', '-sha256', '-extfile', extPath
  ]);

  fs.rmSync(csrPath, { force: true });
  fs.rmSync(extPath, { force: true });

  const fingerprint = getCertFingerprintFromPem(fs.readFileSync(certPath));
  return { certPath, keyPath, fingerprint };
}

export function generateClientCert(
  outDir: string,
  caCertPath: string,
  caKeyPath: string,
  clientName: string,
  includeP12 = false
): CertBundle {
  fs.mkdirSync(outDir, { recursive: true });
  const safeName = clientName.replace(/[^a-zA-Z0-9_-]/g, '');
  const keyPath = path.join(outDir, `${safeName}.key`);
  const csrPath = path.join(outDir, `${safeName}.csr`);
  const certPath = path.join(outDir, `${safeName}.crt`);
  const extPath = path.join(outDir, `${safeName}.ext`);

  fs.writeFileSync(
    extPath,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=clientAuth'
    ].join('\n'),
    'utf8'
  );

  runOpenssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath]);
  fs.chmodSync(keyPath, 0o600);
  runOpenssl(['req', '-new', '-key', keyPath, '-subj', `/CN=${safeName}/O=Milo`, '-out', csrPath]);
  runOpenssl([
    'x509', '-req', '-in', csrPath,
    '-CA', caCertPath, '-CAkey', caKeyPath, '-CAcreateserial',
    '-out', certPath, '-days', '825', '-sha256', '-extfile', extPath
  ]);

  fs.rmSync(csrPath, { force: true });
  fs.rmSync(extPath, { force: true });

  const fingerprint = getCertFingerprintFromPem(fs.readFileSync(certPath));
  const result: CertBundle = { certPath, keyPath, fingerprint };

  if (includeP12) {
    const p12Path = path.join(outDir, `${safeName}.p12`);
    const p12Password = crypto.randomBytes(12).toString('base64url');
    // Use legacy/iOS-compatible PKCS#12 algorithms for broad iOS compatibility
    runOpenssl([
      'pkcs12', '-export',
      '-inkey', keyPath,
      '-in', certPath,
      '-certfile', caCertPath,
      '-out', p12Path,
      '-passout', `pass:${p12Password}`,
      '-name', `Milo ${safeName}`
    ]);
    fs.chmodSync(p12Path, 0o600);
    result.p12Path = p12Path;
    result.p12Password = p12Password;
  }

  return result;
}

export interface MobileConfigOptions {
  caCertDerBase64: string;
  clientP12Base64: string;
  p12Password: string;
  serverUrl: string;
  unlockKey: string;
  appName?: string;
  iconPngBase64?: string;
}

function xmlEscape(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function pemToDerBase64(pem: string): string {
  return pem
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
}

/**
 * Generates an iOS Configuration Profile (.mobileconfig) bundling:
 * 1. Private Root CA certificate
 * 2. iPhone mTLS Client Identity (.p12)
 * 3. Full-Screen Home Screen App Web Clip with fragment-only pairing key (#pair=...)
 *    (URL fragments are never transmitted over HTTP; parsed strictly on-device.)
 */
export function generateMobileConfig(opts: MobileConfigOptions): string {
  const appName = opts.appName ?? 'Milo';
  const rootUuid = crypto.randomUUID().toUpperCase();
  const caUuid = crypto.randomUUID().toUpperCase();
  const p12Uuid = crypto.randomUUID().toUpperCase();
  const webClipUuid = crypto.randomUUID().toUpperCase();
  const cleanUrl = opts.serverUrl.replace(/\/+$/, '');
  const pairUrl = `${cleanUrl}/#pair=${encodeURIComponent(opts.unlockKey)}`;

  const iconSection = opts.iconPngBase64
    ? `        <key>Icon</key>\n        <data>${opts.iconPngBase64}</data>\n`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key>
      <string>milo-ca.cer</string>
      <key>PayloadContent</key>
      <data>${opts.caCertDerBase64}</data>
      <key>PayloadDescription</key>
      <string>Milo Private Root CA</string>
      <key>PayloadDisplayName</key>
      <string>Milo Root CA</string>
      <key>PayloadIdentifier</key>
      <string>dev.milo.remote.ca.${caUuid}</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>${caUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
    <dict>
      <key>Password</key>
      <string>${xmlEscape(opts.p12Password)}</string>
      <key>PayloadCertificateFileName</key>
      <string>milo-iphone.p12</string>
      <key>PayloadContent</key>
      <data>${opts.clientP12Base64}</data>
      <key>PayloadDescription</key>
      <string>iPhone mTLS Client Identity</string>
      <key>PayloadDisplayName</key>
      <string>Milo Client Identity</string>
      <key>PayloadIdentifier</key>
      <string>dev.milo.remote.client.${p12Uuid}</string>
      <key>PayloadType</key>
      <string>com.apple.security.pkcs12</string>
      <key>PayloadUUID</key>
      <string>${p12Uuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
    <dict>
      <key>FullScreen</key>
      <true/>
      <key>IgnoreManifestScope</key>
      <true/>
      <key>IsRemovable</key>
      <true/>
      <key>Label</key>
      <string>${xmlEscape(appName)}</string>
      <key>Precomposed</key>
      <true/>
      <key>URL</key>
      <string>${xmlEscape(pairUrl)}</string>
${iconSection}      <key>PayloadDescription</key>
      <string>Milo Mobile App</string>
      <key>PayloadDisplayName</key>
      <string>${xmlEscape(appName)}</string>
      <key>PayloadIdentifier</key>
      <string>dev.milo.remote.webclip.${webClipUuid}</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>${webClipUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Installs Milo Root CA, mTLS Client Certificate, and Home Screen App.</string>
  <key>PayloadDisplayName</key>
  <string>${xmlEscape(appName)} Remote Access</string>
  <key>PayloadIdentifier</key>
  <string>dev.milo.remote.profile.${rootUuid}</string>
  <key>PayloadOrganization</key>
  <string>Milo</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${rootUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
}
