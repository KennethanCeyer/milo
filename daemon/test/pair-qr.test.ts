import { describe, expect, it } from 'vitest';
import {
  decryptPairingPayload,
  detectLanAddress,
  encryptPairingPayload,
  startQrPairingServer
} from '../src/cli/pair-qr.js';

const SAMPLE_MOBILECONFIG = Buffer.from(
  `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>PayloadContent</key><array>
  <dict><key>PayloadType</key><string>com.apple.security.root</string></dict>
  <dict><key>PayloadType</key><string>com.apple.security.pkcs12</string></dict>
</array></dict></plist>`,
  'utf8'
);

describe('QR pairing CLI server & AES-256-GCM payload', () => {
  it('encrypts and decrypts payloads using CryptoKit-compatible combined layout', () => {
    const { key, combined } = encryptPairingPayload(SAMPLE_MOBILECONFIG);
    expect(key.length).toBe(32);
    expect(combined.length).toBe(12 + SAMPLE_MOBILECONFIG.length + 16);
    const decrypted = decryptPairingPayload(combined, key);
    expect(decrypted.equals(SAMPLE_MOBILECONFIG)).toBe(true);
  });

  it('serves encrypted profile exactly once (burn-after-read) and rejects invalid tokens', async () => {
    let paired = false;
    const handle = await startQrPairingServer({
      profileData: SAMPLE_MOBILECONFIG,
      host: '127.0.0.1',
      ttlMs: 30_000,
      onPaired: () => {
        paired = true;
      }
    });

    try {
      expect(handle.pairingUrl.startsWith('milo://pair?u=')).toBe(true);
      expect(detectLanAddress()).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

      // Wrong token -> 404
      const wrong = await fetch(`http://127.0.0.1:${handle.port}/pair/wrong`);
      expect(wrong.status).toBe(404);

      // First valid fetch -> 200 encrypted bytes
      const ok = await fetch(handle.endpointUrl);
      expect(ok.status).toBe(200);
      const blob = Buffer.from(await ok.arrayBuffer());
      const key = Buffer.from(handle.keyBase64Url, 'base64url');
      expect(decryptPairingPayload(blob, key).equals(SAMPLE_MOBILECONFIG)).toBe(true);
      expect(paired).toBe(true);

      // Second fetch -> 410 Gone (burn-after-read)
      const second = await fetch(handle.endpointUrl);
      expect(second.status).toBe(410);
    } finally {
      await handle.close();
    }
  });
});
