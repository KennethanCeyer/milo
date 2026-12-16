import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEncryptedVault, loadVaultFile, RuntimeKeyVault, saveVaultFile } from '../src/crypto/vault.js';
import {
  buildSessionCookie,
  decodeCborFirst,
  deriveDefaultRpId,
  hasScope,
  isAllowedOrigin,
  isValidCsrfForCookieSession,
  parseCookies,
  parseDeviceToken,
  verifyWebAuthnAuthentication,
  verifyWebAuthnRegistration
} from '../src/crypto/webauthn.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { AgentRunner } from '../src/agent/runner.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';
import { SecurityMonitor } from '../src/securityMonitor.js';
import { parseTtlSeconds, runCreateAuthInvite } from '../src/cli/auth-invite.js';

// Minimal CBOR encoder for test WebAuthn attestationObjects & COSE keys
function encodeCborUint(major: number, val: number): Buffer {
  const m = major << 5;
  if (val < 24) return Buffer.from([m | val]);
  if (val < 256) return Buffer.from([m | 24, val]);
  if (val < 65536) {
    const b = Buffer.alloc(3);
    b[0] = m | 25;
    b.writeUInt16BE(val, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = m | 26;
  b.writeUInt32BE(val, 1);
  return b;
}

function encodeCborInt(val: number): Buffer {
  if (val >= 0) return encodeCborUint(0, val);
  return encodeCborUint(1, -1 - val);
}

function encodeCborBytes(buf: Buffer): Buffer {
  return Buffer.concat([encodeCborUint(2, buf.length), buf]);
}

function encodeCborText(str: string): Buffer {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([encodeCborUint(3, b.length), b]);
}

function encodeCborMap(entries: Array<[Buffer, Buffer]>): Buffer {
  return Buffer.concat([encodeCborUint(5, entries.length), ...entries.flat()]);
}

function createTestEs256Passkey(rpId: string, origin: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const xBuf = Buffer.from(jwk.x, 'base64url');
  const yBuf = Buffer.from(jwk.y, 'base64url');
  const credIdBuf = crypto.randomBytes(32);
  const credentialId = credIdBuf.toString('base64url');

  const coseKey = encodeCborMap([
    [encodeCborInt(1), encodeCborInt(2)],
    [encodeCborInt(3), encodeCborInt(-7)],
    [encodeCborInt(-1), encodeCborInt(1)],
    [encodeCborInt(-2), encodeCborBytes(xBuf)],
    [encodeCborInt(-3), encodeCborBytes(yBuf)]
  ]);

  const buildRegistration = (challenge: string, signCount = 0) => {
    const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
    const flags = Buffer.from([0x01 | 0x04 | 0x40]); // UP | UV | AT
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount, 0);
    const aaguid = Buffer.alloc(16);
    const credLen = Buffer.alloc(2);
    credLen.writeUInt16BE(credIdBuf.length, 0);
    const authData = Buffer.concat([rpIdHash, flags, counter, aaguid, credLen, credIdBuf, coseKey]);
    const attObj = encodeCborMap([
      [encodeCborText('fmt'), encodeCborText('none')],
      [encodeCborText('attStmt'), encodeCborMap([])],
      [encodeCborText('authData'), encodeCborBytes(authData)]
    ]);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge, origin })
    ).toString('base64url');
    return {
      credentialId,
      clientDataJSON,
      attestationObject: attObj.toString('base64url')
    };
  };

  const buildAssertion = (challenge: string, signCount: number, overrideOrigin?: string) => {
    const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
    const flags = Buffer.from([0x01 | 0x04]); // UP | UV
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount, 0);
    const authData = Buffer.concat([rpIdHash, flags, counter]);
    const clientDataBuf = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin: overrideOrigin ?? origin })
    );
    const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
    const sig = crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);
    return {
      credentialId,
      clientDataJSON: clientDataBuf.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: sig.toString('base64url')
    };
  };

  return { credentialId, buildRegistration, buildAssertion };
}

function httpRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: unknown
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown>; text: string }> {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* non-json */ }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Zero-.p12 Auth, RAM-Only Vault v2, WebAuthn Passkeys & Fail-Closed Tunnel', () => {
  const dirs: string[] = [];
  const prevScryptN = process.env.MILO_VAULT_SCRYPT_N;

  afterEach(() => {
    if (prevScryptN === undefined) delete process.env.MILO_VAULT_SCRYPT_N;
    else process.env.MILO_VAULT_SCRYPT_N = prevScryptN;
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('supports Vault v1 -> v2 lazy upgrade, PRF/passphrase/device-token unlock, revocation, and zeroization', () => {
    process.env.MILO_VAULT_SCRYPT_N = '1024';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-vault-v2-'));
    dirs.push(tmp);
    const vaultPath = path.join(tmp, 'vault.json');

    const legacyFp = crypto.randomBytes(32).toString('hex');
    const { vault: v1, clientUnlockKeys } = createEncryptedVault('AIzaSyTestGeminiKey123456', [
      { label: 'legacy-iphone', fingerprint: legacyFp }
    ]);
    saveVaultFile(vaultPath, v1);
    expect(loadVaultFile(vaultPath).version).toBe(1);

    const runtime = RuntimeKeyVault.fromFile(vaultPath);
    runtime.unlock(legacyFp, clientUnlockKeys['legacy-iphone']);
    expect(runtime.getDecryptedKey()).toBe('AIzaSyTestGeminiKey123456');

    const prfKey = crypto.randomBytes(32).toString('base64url');
    runtime.enrollV2Principal({
      id: 'passkey:cred-1',
      kind: 'passkey_prf',
      label: 'iPhone 16 Pro',
      secretMaterial: prfKey
    });
    runtime.enrollV2Principal({
      id: 'recovery:primary',
      kind: 'passphrase',
      label: 'Vault Passphrase',
      secretMaterial: 'correct-horse-battery-staple-42'
    });
    const tokKey = crypto.randomBytes(32).toString('base64url');
    runtime.enrollV2Principal({
      id: 'token:abc123def456',
      kind: 'device_token',
      label: 'pc-mcp',
      secretMaterial: tokKey
    });

    // Reload from disk and verify v2 schema + legacy mTLS compatibility + 0600 permissions
    const diskVault = loadVaultFile(vaultPath);
    expect(diskVault.version).toBe(2);
    expect(diskVault.wrappedDeks[legacyFp]).toBeDefined();
    expect(diskVault.wrappedDeksV2?.['passkey:cred-1']).toBeDefined();
    expect(fs.statSync(vaultPath).mode & 0o777).toBe(0o600);

    const reloaded = RuntimeKeyVault.fromFile(vaultPath);
    reloaded.unlockWithV2('passkey:cred-1', prfKey);
    expect(reloaded.getDecryptedKey()).toBe('AIzaSyTestGeminiKey123456');
    expect(reloaded.getStatus().unlockedBy).toBe('iPhone 16 Pro');

    reloaded.lock();
    expect(reloaded.isUnlocked()).toBe(false);
    expect(() => reloaded.getDecryptedKey()).toThrow(/Vault is locked/);

    reloaded.unlockWithPassphrase('correct-horse-battery-staple-42');
    expect(reloaded.getDecryptedKey()).toBe('AIzaSyTestGeminiKey123456');
    expect(() => reloaded.unlockWithPassphrase('wrong-passphrase-value')).toThrow(/decryption failed/);

    reloaded.lock();
    reloaded.unlockWithV2('token:abc123def456', tokKey);
    expect(reloaded.getDecryptedKey()).toBe('AIzaSyTestGeminiKey123456');

    // Revoking a v2 principal deletes its wrapped DEK and locks if currently active
    expect(reloaded.listV2Principals().length).toBe(3);
    expect(() =>
      reloaded.enrollV2Principal({ id: 'recovery:bad', kind: 'passphrase', label: 'bad', secretMaterial: 'short' })
    ).toThrow(/at least 12/);
    expect(() =>
      reloaded.enrollV2Principal({ id: 'token:bad', kind: 'device_token', label: 'bad', secretMaterial: 'short' })
    ).toThrow(/32 bytes/);
    expect(reloaded.revokeV2Principal('token:abc123def456')).toBe(true);
    expect(reloaded.revokeV2Principal('token:nonexistent')).toBe(false);
    expect(reloaded.isUnlocked()).toBe(false);
    expect(() =>
      reloaded.enrollV2Principal({ id: 'token:locked', kind: 'device_token', label: 'locked', secretMaterial: tokKey })
    ).toThrow(/must be unlocked/);
    expect(() => reloaded.unlockWithV2('passkey:cred-1', 'bad')).toThrow(/Invalid unlock key/);
    expect(() => reloaded.unlockWithPassphrase('short')).toThrow(/Invalid vault passphrase/);
    expect(reloaded.hasV2Principal('token:abc123def456')).toBe(false);
    expect(() => reloaded.unlockWithV2('token:abc123def456', tokKey)).toThrow(/not authorized/);

    // Legacy mTLS unlock still works verbatim
    reloaded.unlock(legacyFp, clientUnlockKeys['legacy-iphone']);
    expect(reloaded.getDecryptedKey()).toBe('AIzaSyTestGeminiKey123456');
  });

  it('verifies WebAuthn ES256 registration, authentication, signCount replay protection, rpId & CSRF', () => {
    expect(deriveDefaultRpId('next.milo.example.com')).toBe('milo.example.com');
    expect(deriveDefaultRpId('milo.example.com')).toBe('milo.example.com');
    expect(deriveDefaultRpId('localhost:8443')).toBe('localhost');

    expect(isAllowedOrigin('https://next.milo.example.com', [], 'milo.example.com')).toBe(true);
    expect(isAllowedOrigin('https://milo.example.com', [], 'milo.example.com')).toBe(true);
    expect(isAllowedOrigin('https://evil.example.net', [], 'milo.example.com')).toBe(false);
    expect(isAllowedOrigin('http://next.milo.example.com', [], 'milo.example.com')).toBe(false);

    expect(isValidCsrfForCookieSession('GET', {}, [], 'milo.example.com')).toBe(true);
    expect(isValidCsrfForCookieSession('POST', {}, [], 'milo.example.com')).toBe(false);
    expect(
      isValidCsrfForCookieSession('POST', { origin: 'https://evil.com' }, [], 'milo.example.com')
    ).toBe(false);
    expect(
      isValidCsrfForCookieSession('POST', { origin: 'https://next.milo.example.com' }, [], 'milo.example.com')
    ).toBe(true);
    expect(
      isValidCsrfForCookieSession('POST', { 'sec-fetch-site': 'same-origin' }, [], 'milo.example.com')
    ).toBe(true);

    expect(parseDeviceToken('invalid')).toBeNull();
    expect(parseTtlSeconds('15m')).toBe(900);
    expect(parseTtlSeconds('2h')).toBe(7200);

    const passkey = createTestEs256Passkey('milo.example.com', 'https://next.milo.example.com');
    const regChallenge = crypto.randomBytes(32).toString('base64url');
    const regPayload = passkey.buildRegistration(regChallenge, 1);

    const reg = verifyWebAuthnRegistration({
      clientDataJSON: regPayload.clientDataJSON,
      attestationObject: regPayload.attestationObject,
      expectedChallenge: regChallenge,
      expectedRpId: 'milo.example.com',
      allowedOrigins: ['https://next.milo.example.com', 'https://milo.example.com']
    });
    expect(reg.credentialId).toBe(passkey.credentialId);
    expect(reg.algorithm).toBe(-7);
    expect(reg.signCount).toBe(1);

    // Valid assertion with incremented signCount=2
    const authChallenge = crypto.randomBytes(32).toString('base64url');
    const assertOk = passkey.buildAssertion(authChallenge, 2);
    const verified = verifyWebAuthnAuthentication({
      ...assertOk,
      expectedChallenge: authChallenge,
      expectedRpId: 'milo.example.com',
      allowedOrigins: ['https://next.milo.example.com', 'https://milo.example.com'],
      publicKeyPem: reg.publicKeyPem,
      algorithm: reg.algorithm,
      storedSignCount: 1
    });
    expect(verified.newSignCount).toBe(2);

    // Replay with stale signCount=2 (<= stored 2) MUST be rejected
    expect(() =>
      verifyWebAuthnAuthentication({
        ...assertOk,
        expectedChallenge: authChallenge,
        expectedRpId: 'milo.example.com',
        allowedOrigins: ['https://next.milo.example.com', 'https://milo.example.com'],
        publicKeyPem: reg.publicKeyPem,
        algorithm: reg.algorithm,
        storedSignCount: 2
      })
    ).toThrow(/signCount replay/);

    // Origin mismatch MUST be rejected
    const badOriginAssert = passkey.buildAssertion(authChallenge, 3, 'https://phishing.example.com');
    expect(() =>
      verifyWebAuthnAuthentication({
        ...badOriginAssert,
        expectedChallenge: authChallenge,
        expectedRpId: 'milo.example.com',
        allowedOrigins: ['https://next.milo.example.com', 'https://milo.example.com'],
        publicKeyPem: reg.publicKeyPem,
        algorithm: reg.algorithm,
        storedSignCount: 2
      })
    ).toThrow(/origin not allowed/);
  });

  it('enforces fail-closed tunnel 401, invite enrollment, Passkey cookie+CSRF, Scoped Device Tokens, and recovery', async () => {
    process.env.MILO_VAULT_SCRYPT_N = '1024';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-tunnel-e2e-'));
    dirs.push(tmp);
    const vaultPath = path.join(tmp, 'vault.json');
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsDir = path.join(tmp, 'workspace');
    const staticDir = path.join(tmp, 'static');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(staticDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>Milo</body></html>');

    const legacyFp = crypto.randomBytes(32).toString('hex');
    const { vault: v1, clientUnlockKeys } = createEncryptedVault('AIzaSyTunnelTestKey999999', [
      { label: 'legacy-mac', fingerprint: legacyFp }
    ]);
    saveVaultFile(vaultPath, v1);

    const vault = RuntimeKeyVault.fromFile(vaultPath);
    const db = new DaemonDatabase(dbPath);
    const workspace = new WorkspaceManager(wsDir);
    const runner = new AgentRunner({ workspace });
    const queue = new QueueManager({ db, vault, runner, defaultModel: 'gemini-4-neon', autoLockOnDrain: false });

    const proxySecret = 'test-proxy-secret-xyz';
    const server = new DaemonServer({
      db,
      vault,
      workspace,
      queue,
      trustedProxySecret: proxySecret,
      staticDir,
      webAuthnRpId: 'milo.example.com',
      webAuthnAllowedOrigins: ['https://next.milo.example.com', 'https://milo.example.com']
    });
    const bound = await server.listen(0, '127.0.0.1');

    const tunnelHeaders = {
      'x-proxy-secret': proxySecret,
      'x-milo-tunnel': 'cloudflare',
      'x-forwarded-host': 'next.milo.example.com',
      'x-forwarded-proto': 'https'
    };

    try {
      // 1. Fail-Closed Tunnel Invariant: forged X-Client-Cert-Verify: SUCCESS MUST still return 401!
      const forged = await httpRequest(bound.port, 'GET', '/api/status', {
        ...tunnelHeaders,
        'x-client-cert-verify': 'SUCCESS',
        'x-client-cert-fingerprint': legacyFp
      });
      expect(forged.status).toBe(401);

      const unauthMcp = await httpRequest(bound.port, 'POST', '/mcp', tunnelHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list'
      });
      expect(unauthMcp.status).toBe(401);

      // Static SPA login shell IS served on tunnel so browser can render Passkey Sign-In UI
      const spaRes = await httpRequest(bound.port, 'GET', '/', tunnelHeaders);
      expect(spaRes.status).toBe(200);
      expect(spaRes.text).toContain('Milo');

      // /api/auth/session reports unauthenticated + rpId without leaking secrets
      const sess0 = await httpRequest(bound.port, 'GET', '/api/auth/session', tunnelHeaders);
      expect(sess0.status).toBe(200);
      expect(sess0.json.authenticated).toBe(false);
      expect((sess0.json.webAuthn as { rpId: string }).rpId).toBe('milo.example.com');

      // 2. Legacy mTLS Mode 2 (non-tunnel) still works 100% unchanged and unlocks vault
      const mtlsHeaders = {
        'x-proxy-secret': proxySecret,
        'x-client-cert-verify': 'SUCCESS',
        'x-client-cert-fingerprint': legacyFp,
        'x-client-cert-cn': 'legacy-mac',
        'x-client-unlock-key': clientUnlockKeys['legacy-mac']
      };
      const mtlsUnlock = await httpRequest(bound.port, 'POST', '/api/vault/unlock', mtlsHeaders, {});
      expect(mtlsUnlock.status).toBe(200);
      expect(vault.isUnlocked()).toBe(true);

      // Set Vault Passphrase while unlocked
      const setPp = await httpRequest(bound.port, 'POST', '/api/vault/passphrase', mtlsHeaders, {
        passphrase: 'super-secret-recovery-passphrase-2026'
      });
      expect(setPp.status).toBe(200);
      expect(vault.hasPassphrase()).toBe(true);

      // 3. Bootstrap CLI invite creation + single-use Passkey registration with PRF
      const cliInvite = runCreateAuthInvite(['--db', dbPath, '--label', 'iPhone 16 Pro', '--ttl', '10m', '--url', 'https://next.milo.example.com']);
      expect(cliInvite.ok).toBe(true);

      const regOpt = await httpRequest(bound.port, 'POST', '/api/auth/passkey/register/options', tunnelHeaders, {
        inviteCode: cliInvite.code,
        label: 'iPhone 16 Pro'
      });
      expect(regOpt.status).toBe(200);
      const regChallenge = (regOpt.json.options as { challenge: string }).challenge;
      const passkey = createTestEs256Passkey('milo.example.com', 'https://next.milo.example.com');
      const regPayload = passkey.buildRegistration(regChallenge, 1);
      const prfKey = crypto.randomBytes(32).toString('base64url');

      const regVer = await httpRequest(bound.port, 'POST', '/api/auth/passkey/register/verify', tunnelHeaders, {
        challengeId: regOpt.json.challengeId,
        label: 'iPhone 16 Pro',
        clientDataJSON: regPayload.clientDataJSON,
        attestationObject: regPayload.attestationObject,
        prfKey,
        prfSupported: true
      });
      expect(regVer.status).toBe(201);
      expect((regVer.json.credential as { vaultBound: boolean }).vaultBound).toBe(true);

      // Second use of the same single-use invite MUST fail
      const reuseInv = await httpRequest(bound.port, 'POST', '/api/auth/passkey/register/options', tunnelHeaders, {
        inviteCode: cliInvite.code
      });
      expect(reuseInv.status).toBe(401);

      // 4. Lock vault, then sign in via Passkey + PRF -> verifies cookie flags & automatic RAM vault unlock!
      vault.lock();
      expect(vault.isUnlocked()).toBe(false);

      const loginOpt = await httpRequest(bound.port, 'POST', '/api/auth/passkey/login/options', tunnelHeaders, {});
      expect(loginOpt.status).toBe(200);
      const loginChallenge = (loginOpt.json.options as { challenge: string }).challenge;
      const assertion = passkey.buildAssertion(loginChallenge, 2);

      const loginVer = await httpRequest(bound.port, 'POST', '/api/auth/passkey/login/verify', tunnelHeaders, {
        challengeId: loginOpt.json.challengeId,
        ...assertion,
        prfKey
      });
      expect(loginVer.status).toBe(200);
      expect(loginVer.json.authenticated).toBe(true);
      expect(loginVer.json.vaultUnlocked).toBe(true);
      expect(vault.isUnlocked()).toBe(true);

      const setCookie = String(loginVer.headers['set-cookie']?.[0] ?? loginVer.headers['set-cookie'] ?? '');
      expect(setCookie).toContain('__Host-milo_session=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('Secure');
      expect(setCookie).toContain('SameSite=Strict');
      const cookiePair = setCookie.split(';')[0];

      // 5. CSRF enforcement on cookie-authenticated POST
      const badCsrf = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/tokens',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://attacker.evil' },
        { label: 'bad', scopes: ['mcp:read'] }
      );
      expect(badCsrf.status).toBe(403);

      // Valid Origin passes CSRF and mints Scoped Device Tokens
      const readOnlyTokRes = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/tokens',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' },
        { label: 'ci-reader', scopes: ['mcp:read'], ttlDays: 30 }
      );
      expect(readOnlyTokRes.status).toBe(201);
      const readOnlyToken = String(readOnlyTokRes.json.token);
      expect(readOnlyToken.startsWith('milo_tok_')).toBe(true);
      expect(readOnlyTokRes.json.unlockKey).toBeNull();

      // Read-only token can call tools/list, but is denied mcp:write, queue:manage, host_actions:write, admin:devices
      const mcpList = await httpRequest(
        bound.port,
        'POST',
        '/mcp',
        { ...tunnelHeaders, authorization: `Bearer ${readOnlyToken}` },
        { jsonrpc: '2.0', id: 1, method: 'tools/list' }
      );
      expect(mcpList.status).toBe(200);

      const mcpWriteDenied = await httpRequest(
        bound.port,
        'POST',
        '/mcp',
        { ...tunnelHeaders, authorization: `Bearer ${readOnlyToken}` },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_enqueue_task', arguments: { prompt: 'hi' } } }
      );
      expect(mcpWriteDenied.status).toBe(403);

      const devicesDenied = await httpRequest(
        bound.port,
        'GET',
        '/api/auth/devices',
        { ...tunnelHeaders, authorization: `Bearer ${readOnlyToken}` }
      );
      expect(devicesDenied.status).toBe(403);

      // Mint vault:unlock + mcp:write token
      const fullMcpTokRes = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/tokens',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' },
        { label: 'pc-mcp', scopes: ['mcp:read', 'mcp:write', 'vault:unlock'], ttlDays: 90 }
      );
      expect(fullMcpTokRes.status).toBe(201);
      const fullMcpToken = String(fullMcpTokRes.json.token);
      const fullMcpUnlock = String(fullMcpTokRes.json.unlockKey);
      const fullMcpId = String((fullMcpTokRes.json.deviceToken as { id: string }).id);
      expect(fullMcpUnlock.length).toBeGreaterThan(20);

      // Lock vault, then unlock via Device Token + X-Client-Unlock-Key
      vault.lock();
      const tokUnlock = await httpRequest(
        bound.port,
        'POST',
        '/api/vault/unlock',
        {
          ...tunnelHeaders,
          authorization: `Bearer ${fullMcpToken}`,
          'x-client-unlock-key': fullMcpUnlock
        },
        {}
      );
      expect(tokUnlock.status).toBe(200);
      expect(vault.isUnlocked()).toBe(true);

      // Instant revocation invalidates token AND deletes its wrapped DEK
      const revokeRes = await httpRequest(
        bound.port,
        'DELETE',
        `/api/auth/devices/token/${fullMcpId}`,
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' }
      );
      expect(revokeRes.status).toBe(200);
      expect(vault.hasV2Principal(`token:${fullMcpId}`)).toBe(false);

      const afterRevoke = await httpRequest(
        bound.port,
        'POST',
        '/mcp',
        { ...tunnelHeaders, authorization: `Bearer ${fullMcpToken}` },
        { jsonrpc: '2.0', id: 3, method: 'tools/list' }
      );
      expect(afterRevoke.status).toBe(401);

      // 6. Emergency Recovery Passphrase unlock
      vault.lock();
      const recRes = await httpRequest(bound.port, 'POST', '/api/auth/recovery/unlock', tunnelHeaders, {
        passphrase: 'super-secret-recovery-passphrase-2026'
      });
      expect(recRes.status).toBe(200);
      expect(recRes.json.authenticated).toBe(true);
      expect(vault.isUnlocked()).toBe(true);

      // 7. Logout revokes session cookie
      const devicesList = await httpRequest(
        bound.port,
        'GET',
        '/api/auth/devices',
        { ...tunnelHeaders, cookie: cookiePair }
      );
      expect(devicesList.status).toBe(200);
      expect((devicesList.json.passkeys as unknown[]).length).toBeGreaterThanOrEqual(1);
      expect((devicesList.json.sessions as unknown[]).length).toBeGreaterThanOrEqual(1);

      const apiInvite = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/invites',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' },
        { label: 'iPad', ttlSeconds: 300 }
      );
      expect(apiInvite.status).toBe(201);
      const apiInviteId = String((apiInvite.json.invite as { id: string }).id);
      const revInvite = await httpRequest(
        bound.port,
        'DELETE',
        `/api/auth/devices/invite/${apiInviteId}`,
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' }
      );
      expect(revInvite.status).toBe(200);

      const badKind = await httpRequest(
        bound.port,
        'DELETE',
        '/api/auth/devices/unknown/123',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' }
      );
      expect(badKind.status).toBe(400);

      const revMissing = await httpRequest(
        bound.port,
        'DELETE',
        '/api/auth/devices/token/nonexistent',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' }
      );
      expect(revMissing.status).toBe(404);

      const badTokLabel = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/tokens',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' },
        { label: '', scopes: ['mcp:read'] }
      );
      expect(badTokLabel.status).toBe(400);

      const badTokScopes = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/tokens',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' },
        { label: 'empty-scopes', scopes: [] }
      );
      expect(badTokScopes.status).toBe(400);

      const badTokTtl = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/tokens',
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' },
        { label: 'bad-ttl', scopes: ['mcp:read'], ttlDays: 99999 }
      );
      expect(badTokTtl.status).toBe(400);

      const revPasskey = await httpRequest(
        bound.port,
        'DELETE',
        `/api/auth/devices/passkey/${passkey.credentialId}`,
        { ...tunnelHeaders, cookie: cookiePair, origin: 'https://next.milo.example.com' }
      );
      expect(revPasskey.status).toBe(200);

      // After revoking passkey, its session cookie is immediately invalidated
      const afterPkRevoke = await httpRequest(bound.port, 'GET', '/api/status', {
        ...tunnelHeaders,
        cookie: cookiePair
      });
      expect(afterPkRevoke.status).toBe(401);

      // Re-authenticate via recovery and test explicit logout
      const recRes2 = await httpRequest(bound.port, 'POST', '/api/auth/recovery/unlock', tunnelHeaders, {
        passphrase: 'super-secret-recovery-passphrase-2026'
      });
      const recCookie = String(recRes2.headers['set-cookie']?.[0] ?? recRes2.headers['set-cookie'] ?? '').split(';')[0];
      const logoutRes = await httpRequest(
        bound.port,
        'POST',
        '/api/auth/logout',
        { ...tunnelHeaders, cookie: recCookie, origin: 'https://next.milo.example.com' },
        {}
      );
      expect(logoutRes.status).toBe(200);
      const afterLogout = await httpRequest(bound.port, 'GET', '/api/status', {
        ...tunnelHeaders,
        cookie: recCookie
      });
      expect(afterLogout.status).toBe(401);

      // Exercise CLI parseTtlSeconds & --flag=val syntax
      expect(parseTtlSeconds(undefined)).toBe(600);
      expect(parseTtlSeconds('bad')).toBe(600);
      expect(parseTtlSeconds('120s')).toBe(120);
      const eqInvite = runCreateAuthInvite([`--db=${dbPath}`, '--label=Workstation', '--ttl=5m', '--url=https://next.milo.example.com']);
      expect(eqInvite.ok).toBe(true);

      // Additional negative/validation branches on /api/auth/* and /api/vault/*
      expect((await httpRequest(bound.port, 'GET', '/api/auth/session', { 'x-proxy-secret': 'wrong' })).status).toBe(403);
      expect((await httpRequest(bound.port, 'POST', '/api/auth/passkey/login/verify', { 'x-proxy-secret': 'wrong' }, {})).status).toBe(403);
      expect((await httpRequest(bound.port, 'POST', '/api/auth/passkey/login/verify', tunnelHeaders, {})).status).toBe(400);
      expect((await httpRequest(bound.port, 'POST', '/api/auth/passkey/login/verify', tunnelHeaders, {
        challengeId: 'chg_missing',
        credentialId: 'c',
        clientDataJSON: 'd',
        authenticatorData: 'a',
        signature: 's'
      })).status).toBe(401);
      expect((await httpRequest(bound.port, 'POST', '/api/auth/passkey/register/options', tunnelHeaders, {})).status).toBe(401);
      expect((await httpRequest(bound.port, 'POST', '/api/auth/passkey/register/verify', tunnelHeaders, {})).status).toBe(400);
      expect((await httpRequest(bound.port, 'POST', '/api/auth/passkey/register/verify', tunnelHeaders, {
        challengeId: 'chg_missing',
        clientDataJSON: 'd',
        attestationObject: 'a'
      })).status).toBe(401);
      expect((await httpRequest(bound.port, 'POST', '/api/auth/recovery/unlock', tunnelHeaders, {})).status).toBe(400);
      expect((await httpRequest(bound.port, 'PUT', '/api/auth/recovery/unlock', tunnelHeaders, {})).status).toBe(405);

      vault.lock();
      expect((await httpRequest(bound.port, 'POST', '/api/vault/passphrase', mtlsHeaders, { passphrase: 'long-enough-passphrase' })).status).toBe(403);
      expect((await httpRequest(bound.port, 'POST', '/api/vault/unlock', {
        'x-proxy-secret': proxySecret,
        'x-client-cert-verify': 'SUCCESS',
        'x-client-cert-fingerprint': legacyFp
      }, {})).status).toBe(400);

      // Revoke session & legacy mTLS client via /api/auth/devices/:kind/:id
      const recRes3 = await httpRequest(bound.port, 'POST', '/api/auth/recovery/unlock', tunnelHeaders, {
        passphrase: 'super-secret-recovery-passphrase-2026'
      });
      const recCookie3 = String(recRes3.headers['set-cookie']?.[0] ?? recRes3.headers['set-cookie'] ?? '').split(';')[0];
      const dev3 = await httpRequest(bound.port, 'GET', '/api/auth/devices', { ...tunnelHeaders, cookie: recCookie3 });
      const activeSessHash = String((dev3.json.sessions as Array<{ idHash: string }>)[0].idHash);
      expect((await httpRequest(bound.port, 'DELETE', `/api/auth/devices/session/${activeSessHash}`, {
        ...tunnelHeaders,
        cookie: recCookie3,
        origin: 'https://next.milo.example.com'
      })).status).toBe(200);
      expect((await httpRequest(bound.port, 'DELETE', `/api/auth/devices/mtls/${legacyFp}`, mtlsHeaders)).status).toBe(200);

      // Verify MILO_AUTH_PASSKEY_ENABLED=0 rollback switch disables passkey routes cleanly (503)
      const disabledSrv = new DaemonServer({ db, vault, workspace, queue, passkeyEnabled: false });
      const disabledBound = await disabledSrv.listen(0, '127.0.0.1');
      try {
        const disRes = await httpRequest(disabledBound.port, 'POST', '/api/auth/passkey/login/options', {}, {});
        expect(disRes.status).toBe(503);
      } finally {
        await disabledSrv.close();
      }
    } finally {
      await server.close();
      db.close();
    }
  });

  it('exercises EdDSA/RS256 COSE keys, CBOR error paths, and WebAuthn negative validation', () => {
    // Ed25519 (-8) registration + authentication
    const ed = crypto.generateKeyPairSync('ed25519');
    const edJwk = ed.publicKey.export({ format: 'jwk' }) as { x: string };
    const edCose = encodeCborMap([
      [encodeCborInt(1), encodeCborInt(1)],
      [encodeCborInt(3), encodeCborInt(-8)],
      [encodeCborInt(-1), encodeCborInt(6)],
      [encodeCborInt(-2), encodeCborBytes(Buffer.from(edJwk.x, 'base64url'))]
    ]);
    const rpId = 'milo.example.com';
    const origin = 'https://milo.example.com';
    const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
    const credId = crypto.randomBytes(16);
    const credLen = Buffer.alloc(2);
    credLen.writeUInt16BE(credId.length, 0);
    const authData = Buffer.concat([rpIdHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), credLen, credId, edCose]);
    const attObj = encodeCborMap([[encodeCborText('authData'), encodeCborBytes(authData)]]);
    const ch = 'ed25519-challenge';
    const regClientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: ch, origin })).toString('base64url');

    const reg = verifyWebAuthnRegistration({
      clientDataJSON: regClientData,
      attestationObject: attObj.toString('base64url'),
      expectedChallenge: ch,
      expectedRpId: rpId,
      allowedOrigins: [origin]
    });
    expect(reg.algorithm).toBe(-8);

    // Valid Ed25519 assertion (signCount 0 -> 0 is permitted by WebAuthn spec when authenticator doesn't support counters)
    const assertAuthData = Buffer.concat([rpIdHash, Buffer.from([0x05]), Buffer.alloc(4)]);
    const assertClientDataBuf = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: ch, origin }));
    const assertSig = crypto.sign(null, Buffer.concat([assertAuthData, crypto.createHash('sha256').update(assertClientDataBuf).digest()]), ed.privateKey);
    const ver = verifyWebAuthnAuthentication({
      clientDataJSON: assertClientDataBuf.toString('base64url'),
      authenticatorData: assertAuthData.toString('base64url'),
      signature: assertSig.toString('base64url'),
      expectedChallenge: ch,
      expectedRpId: rpId,
      allowedOrigins: [origin],
      publicKeyPem: reg.publicKeyPem,
      algorithm: -8,
      storedSignCount: 0
    });
    expect(ver.newSignCount).toBe(0);

    // Negative cases: bad challenge, bad type, bad signature
    expect(() =>
      verifyWebAuthnRegistration({
        clientDataJSON: regClientData,
        attestationObject: attObj.toString('base64url'),
        expectedChallenge: 'wrong-challenge',
        expectedRpId: rpId,
        allowedOrigins: [origin]
      })
    ).toThrow(/challenge mismatch/);

    expect(() =>
      verifyWebAuthnAuthentication({
        clientDataJSON: assertClientDataBuf.toString('base64url'),
        authenticatorData: assertAuthData.toString('base64url'),
        signature: crypto.randomBytes(64).toString('base64url'),
        expectedChallenge: ch,
        expectedRpId: rpId,
        allowedOrigins: [origin],
        publicKeyPem: reg.publicKeyPem,
        algorithm: -8,
        storedSignCount: 0
      })
    ).toThrow(/signature verification failed/);

    // RS256 (-257) registration + authentication
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = rsa.publicKey.export({ format: 'jwk' }) as { n: string; e: string };
    const rsaCose = encodeCborMap([
      [encodeCborInt(1), encodeCborInt(3)],
      [encodeCborInt(3), encodeCborInt(-257)],
      [encodeCborInt(-1), encodeCborBytes(Buffer.from(rsaJwk.n, 'base64url'))],
      [encodeCborInt(-2), encodeCborBytes(Buffer.from(rsaJwk.e, 'base64url'))]
    ]);
    const rsaAuthData = Buffer.concat([rpIdHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), credLen, credId, rsaCose]);
    const rsaAttObj = encodeCborMap([[encodeCborText('authData'), encodeCborBytes(rsaAuthData)]]);
    const rsaReg = verifyWebAuthnRegistration({
      clientDataJSON: regClientData,
      attestationObject: rsaAttObj.toString('base64url'),
      expectedChallenge: ch,
      expectedRpId: rpId,
      allowedOrigins: [origin]
    });
    expect(rsaReg.algorithm).toBe(-257);

    const rsaSig = crypto.sign('sha256', Buffer.concat([assertAuthData, crypto.createHash('sha256').update(assertClientDataBuf).digest()]), rsa.privateKey);
    const rsaVer = verifyWebAuthnAuthentication({
      clientDataJSON: assertClientDataBuf.toString('base64url'),
      authenticatorData: assertAuthData.toString('base64url'),
      signature: rsaSig.toString('base64url'),
      expectedChallenge: ch,
      expectedRpId: rpId,
      allowedOrigins: [origin],
      publicKeyPem: rsaReg.publicKeyPem,
      algorithm: -257,
      storedSignCount: 0
    });
    expect(rsaVer.origin).toBe(origin);

    // CBOR primitives (array, bool, null, undefined, tag, uint32) & cookie/scope helpers
    const cborArr = Buffer.from([0x84, 0xf4, 0xf5, 0xf6, 0xf7]); // [false, true, null, undefined]
    expect(decodeCborFirst(cborArr).value).toEqual([false, true, null, undefined]);
    const cborTag = Buffer.from([0xc1, 0x1a, 0x00, 0x01, 0x00, 0x00]); // tag(1, 65536)
    expect(decodeCborFirst(cborTag).value).toBe(65536);
    expect(() => decodeCborFirst(Buffer.alloc(0))).toThrow(/CBOR/);

    expect(parseCookies('a=1; b=%20; =bad; empty')).toEqual({ a: '1', b: ' ' });
    expect(buildSessionCookie(null)).toContain('Max-Age=0');
    expect(hasScope(['mcp:write'], 'mcp:read')).toBe(true);
    expect(hasScope(['ui:full'], 'queue:manage')).toBe(true);
    expect(hasScope(['ui:full'], 'admin:devices')).toBe(false);
    expect(isAllowedOrigin('not-a-url', [], rpId)).toBe(false);

    // Additional WebAuthn error branches (invalid JSON, wrong type, wrong rpIdHash, missing UP/UV, unsupported alg)
    expect(() =>
      verifyWebAuthnRegistration({
        clientDataJSON: Buffer.from('{bad').toString('base64url'),
        attestationObject: attObj.toString('base64url'),
        expectedChallenge: ch,
        expectedRpId: rpId,
        allowedOrigins: [origin]
      })
    ).toThrow(/Invalid WebAuthn clientDataJSON/);

    expect(() =>
      verifyWebAuthnRegistration({
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: ch, origin })).toString('base64url'),
        attestationObject: attObj.toString('base64url'),
        expectedChallenge: ch,
        expectedRpId: rpId,
        allowedOrigins: [origin]
      })
    ).toThrow(/type mismatch/);

    expect(() =>
      verifyWebAuthnRegistration({
        clientDataJSON: regClientData,
        attestationObject: attObj.toString('base64url'),
        expectedChallenge: ch,
        expectedRpId: 'wrong.rp.example',
        allowedOrigins: [origin]
      })
    ).toThrow(/rpIdHash mismatch/);

    expect(() =>
      verifyWebAuthnAuthentication({
        clientDataJSON: Buffer.from('{bad').toString('base64url'),
        authenticatorData: assertAuthData.toString('base64url'),
        signature: assertSig.toString('base64url'),
        expectedChallenge: ch,
        expectedRpId: rpId,
        allowedOrigins: [origin],
        publicKeyPem: reg.publicKeyPem,
        algorithm: -8,
        storedSignCount: 0
      })
    ).toThrow(/Invalid WebAuthn clientDataJSON/);

    expect(() =>
      verifyWebAuthnAuthentication({
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: ch, origin })).toString('base64url'),
        authenticatorData: assertAuthData.toString('base64url'),
        signature: assertSig.toString('base64url'),
        expectedChallenge: ch,
        expectedRpId: rpId,
        allowedOrigins: [origin],
        publicKeyPem: reg.publicKeyPem,
        algorithm: -8,
        storedSignCount: 0
      })
    ).toThrow(/type mismatch/);

    expect(() =>
      verifyWebAuthnAuthentication({
        clientDataJSON: assertClientDataBuf.toString('base64url'),
        authenticatorData: assertAuthData.toString('base64url'),
        signature: assertSig.toString('base64url'),
        expectedChallenge: ch,
        expectedRpId: rpId,
        allowedOrigins: [origin],
        publicKeyPem: reg.publicKeyPem,
        algorithm: -999,
        storedSignCount: 0
      })
    ).toThrow(/Unsupported WebAuthn algorithm/);
  });

  it('exercises SecurityMonitor auth failure, rate limit burst, and federation inbox alerts', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-secmon-'));
    dirs.push(tmp);
    const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const inboxPath = path.join(tmp, 'inbox.jsonl');
    fs.writeFileSync(inboxPath, '');
    try {
      const mon = new SecurityMonitor({ db, dataDir: tmp, inboxPaths: [inboxPath], pollIntervalMs: 5000 });
      mon.start();
      mon.start(); // idempotent
      for (let i = 0; i < 5; i++) mon.recordAuthFailure('GET', '/api/status', 'tunnel_or_bearer_rejected', '127.0.0.1');
      for (let i = 0; i < 3; i++) mon.recordRateLimitHit('fp123', 'POST', '/api/queue');
      fs.appendFileSync(
        inboxPath,
        `${JSON.stringify({ from: 'mac', body: JSON.stringify({ type: 'security_rejected', peer: 'mac', from: 'bad', id: '1', reason: 'sensitive_file_or_pii' }) })}\n` +
          `${JSON.stringify({ from: 'mac', body: JSON.stringify({ type: 'security_rejected', peer: 'mac', from: 'bad', id: '2', reason: 'shell_injection' }) })}\n` +
          `${JSON.stringify({ from: 'mac', body: '{bad-inner-json' })}\n` +
          `not-json\n` +
          `${JSON.stringify({ from: 'mac', body: 'plain' })}\n`
      );
      mon.pollInboxFiles();
      for (let i = 0; i < 40; i++) mon.processFederationLine('{}');
      // Truncate inbox to exercise offset reset
      fs.writeFileSync(inboxPath, '');
      mon.pollInboxFiles();
      mon.stop();
      expect(db.listHostActions({ status: 'all' }).length).toBeGreaterThanOrEqual(3);
    } finally {
      db.close();
    }
  });
});
