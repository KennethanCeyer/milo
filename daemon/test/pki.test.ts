import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  generateCA,
  generateClientCert,
  generateMobileConfig,
  generateServerCert,
  pemToDerBase64
} from '../src/crypto/pki.js';
import { getCertFingerprintFromPem } from '../src/crypto/vault.js';

describe('PKI & iOS mobileconfig generation', () => {
  it('generates CA, server cert, client cert with PKCS12, and valid mobileconfig XML', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pki-test-'));
    try {
      const ca = generateCA(path.join(tmp, 'ca'));
      expect(fs.existsSync(ca.certPath)).toBe(true);
      expect(fs.existsSync(ca.keyPath)).toBe(true);
      expect(ca.fingerprint).toHaveLength(64);

      const server = generateServerCert(path.join(tmp, 'server'), ca.certPath, ca.keyPath, [
        '127.0.0.1',
        'localhost',
        'agent.example.internal'
      ]);
      expect(getCertFingerprintFromPem(fs.readFileSync(server.certPath))).toBe(server.fingerprint);

      const iphone = generateClientCert(path.join(tmp, 'clients'), ca.certPath, ca.keyPath, 'iphone-13', true);
      expect(iphone.p12Path && fs.existsSync(iphone.p12Path)).toBe(true);
      expect(iphone.p12Password).toBeTruthy();

      const xml = generateMobileConfig({
        caCertDerBase64: pemToDerBase64(fs.readFileSync(ca.certPath, 'utf8')),
        clientP12Base64: fs.readFileSync(iphone.p12Path!).toString('base64'),
        p12Password: iphone.p12Password!,
        serverUrl: 'https://34.10.20.30:8443/',
        unlockKey: 'test-unlock-key-value',
        appName: 'Milo',
        iconPngBase64: Buffer.from('fake-png').toString('base64')
      });

      expect(xml).toContain('com.apple.security.root');
      expect(xml).toContain('com.apple.security.pkcs12');
      expect(xml).toContain('com.apple.webClip.managed');
      expect(xml).toContain('<key>FullScreen</key>');
      expect(xml).toContain('https://34.10.20.30:8443/#pair=test-unlock-key-value');
      expect(xml).toContain('<key>Icon</key>');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
