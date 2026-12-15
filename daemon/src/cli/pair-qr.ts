import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import QRCode from 'qrcode';

export interface EncryptedPairingPayload {
  key: Buffer;
  combined: Buffer;
}

/**
 * Encrypts a .mobileconfig payload into Apple CryptoKit AES.GCM.SealedBox(combined:) format:
 * [12-byte nonce][ciphertext][16-byte authentication tag]
 */
export function encryptPairingPayload(plaintext: Buffer, key = crypto.randomBytes(32)): EncryptedPairingPayload {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM key must be exactly 32 bytes.');
  }
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    key,
    combined: Buffer.concat([nonce, ciphertext, tag])
  };
}

export function decryptPairingPayload(combined: Buffer, key: Buffer): Buffer {
  if (combined.length <= 28) {
    throw new Error('Encrypted payload is too short.');
  }
  const nonce = combined.subarray(0, 12);
  const tag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(12, combined.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function detectLanAddress(): string {
  const ifaces = os.networkInterfaces();
  const candidates: { addr: string; score: number }[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      let score = 1;
      if (info.address.startsWith('192.168.')) score = 4;
      else if (info.address.startsWith('10.')) score = 3;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(info.address)) score = 2;
      if (/^(en0|wlan|wi-?fi)/i.test(name)) score += 2;
      candidates.push({ addr: info.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.addr ?? '127.0.0.1';
}

export function findDefaultProfilePath(homeDir = os.homedir()): string | null {
  const candidates = [
    path.join(homeDir, '.agy-remote', 'clients', 'milo-iphone.mobileconfig'),
    path.join(homeDir, '.agy-remote', 'clients', 'antigravity-iphone.mobileconfig')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export interface QrPairingServerHandle {
  pairingUrl: string;
  endpointUrl: string;
  host: string;
  port: number;
  token: string;
  keyBase64Url: string;
  close: () => Promise<void>;
}

export async function startQrPairingServer(opts: {
  profileData: Buffer;
  host?: string;
  port?: number;
  ttlMs?: number;
  onPaired?: () => void;
}): Promise<QrPairingServerHandle> {
  const text = opts.profileData.toString('utf8');
  if (!text.includes('com.apple.security.pkcs12') || !text.includes('com.apple.security.root')) {
    throw new Error('Invalid Milo .mobileconfig profile: missing Root CA or client PKCS#12 payload.');
  }

  const { key, combined } = encryptPairingPayload(opts.profileData);
  const keyBase64Url = key.toString('base64url');
  const token = crypto.randomBytes(16).toString('hex');
  const host = opts.host?.trim() || detectLanAddress();

  let blob: Buffer | null = combined;
  let consumed = false;

  const server = http.createServer((req, res) => {
    const reqPath = (req.url ?? '').split('?')[0];
    if (req.method !== 'GET' || reqPath !== `/pair/${token}`) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (consumed || !blob) {
      res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Pairing token already used or expired');
      return;
    }
    consumed = true;
    const payload = blob;
    blob = null;

    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
      'Cache-Control': 'no-store'
    });
    res.end(payload, () => {
      opts.onPaired?.();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 0);
  const endpointUrl = `http://${host}:${port}/pair/${token}`;
  const pairingUrl = `milo://pair?u=${encodeURIComponent(endpointUrl)}&k=${keyBase64Url}`;

  const close = () =>
    new Promise<void>((resolve) => {
      blob = null;
      consumed = true;
      clearTimeout(expiryTimer);
      server.close(() => resolve());
    });

  const ttlMs = opts.ttlMs ?? 180_000;
  const expiryTimer = setTimeout(() => {
    void close();
  }, ttlMs);
  expiryTimer.unref();

  return { pairingUrl, endpointUrl, host, port, token, keyBase64Url, close };
}

async function runCli(argv: string[]): Promise<void> {
  let profilePath = '';
  let host: string | undefined;
  let port: number | undefined;
  let ttlSec = 180;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      host = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg === '--ttl' && argv[i + 1]) {
      ttlSec = Math.max(15, Number(argv[++i]) || 180);
    } else if (!arg.startsWith('-') && !profilePath) {
      profilePath = arg;
    }
  }

  const resolved = profilePath || findDefaultProfilePath() || '';
  if (!resolved || !fs.existsSync(resolved)) {
    console.error('Error: milo-iphone.mobileconfig 파일을 찾을 수 없습니다.');
    console.error('사용법: npm run pair:iphone -- <경로/milo-iphone.mobileconfig> [--host <LAN_IP>]');
    console.error('기본 경로: ~/.agy-remote/clients/milo-iphone.mobileconfig');
    process.exit(1);
  }

  const profileData = fs.readFileSync(resolved);
  let handle: QrPairingServerHandle | null = null;
  handle = await startQrPairingServer({
    profileData,
    host,
    port,
    ttlMs: ttlSec * 1000,
    onPaired: () => {
      console.log('\n✓ 아이폰에서 암호화된 Milo 프로필을 성공적으로 받았습니다! (1회용 서버 종료)');
      setTimeout(() => {
        void handle?.close().then(() => process.exit(0));
      }, 300);
    }
  });

  const qrText = await QRCode.toString(handle.pairingUrl, { type: 'terminal', small: true });
  console.log('\n=== Milo 아이폰 1초 QR 연결 ===');
  console.log(qrText);
  console.log('1) 아이폰과 PC가 같은 Wi-Fi에 연결되어 있는지 확인하세요.');
  console.log('2) 아이폰 기본 카메라 또는 Milo 앱 [QR 코드로 1초 연결]로 위 QR을 비추세요.');
  console.log(`   - LAN 주소: ${handle.host}:${handle.port} (AES-256-GCM 1회용 암호화 · ${ttlSec}초 후 자동 만료)`);
  console.log('   - 취소하려면 Ctrl+C를 누르세요.\n');

  const cleanup = () => {
    void handle?.close().then(() => process.exit(0));
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCli(process.argv.slice(2)).catch((err) => {
    console.error('QR pairing failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
