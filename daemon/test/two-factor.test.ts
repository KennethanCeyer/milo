import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { DaemonDatabase } from '../src/db/database.js';
import {
  base32Encode,
  base32Decode,
  buildOtpAuthUri,
  computeHotp,
  formatBase32Secret,
  generateRecoveryCodes,
  generateTotp,
  generateTotpQrSvg,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  normalizeTotpAlgorithm,
  TwoFactorManager,
  verifyRecoveryCodeHash,
  verifyTotpCode
} from '../src/crypto/totp.js';
import { runBreakGlassRecovery } from '../src/cli/recover-2fa.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { AgentRunner } from '../src/agent/runner.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-2fa-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('TOTP RFC 6238 / RFC 4226 primitives & recovery code hashing', () => {
  it('round-trips Base32 and rejects empty or invalid characters', () => {
    const raw = Buffer.from('12345678901234567890', 'ascii');
    const b32 = base32Encode(raw);
    expect(b32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(b32).equals(raw)).toBe(true);
    expect(base32Decode('gezd-gnbv gy3t qojq gezd gnbv gy3t qojq====').equals(raw)).toBe(true);
    expect(() => base32Decode('   ')).toThrow('Empty Base32 secret');
    expect(() => base32Decode('INVALID!CHAR')).toThrow('Invalid Base32 character');

    const secret = generateTotpSecret(20);
    expect(secret.length).toBeGreaterThanOrEqual(32);
    expect(formatBase32Secret(secret).includes(' ')).toBe(true);
  });

  it('matches official RFC 6238 test vectors for SHA1, SHA256, and SHA512', () => {
    const sha1Secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    expect(generateTotp(sha1Secret, 59_000, { digits: 8, period: 30, algorithm: 'SHA1' })).toBe('94287082');
    expect(generateTotp(sha1Secret, 1111111109_000, { digits: 8, period: 30, algorithm: 'SHA1' })).toBe('07081804');
    expect(generateTotp(sha1Secret, 1234567890_000, { digits: 8, period: 30, algorithm: 'SHA1' })).toBe('89005924');

    const sha256Secret = base32Encode(Buffer.from('12345678901234567890123456789012', 'ascii'));
    expect(generateTotp(sha256Secret, 59_000, { digits: 8, period: 30, algorithm: 'SHA256' })).toBe('46119246');

    const sha512Secret = base32Encode(
      Buffer.from('1234567890123456789012345678901234567890123456789012345678901234', 'ascii')
    );
    expect(generateTotp(sha512Secret, 59_000, { digits: 8, period: 30, algorithm: 'SHA512' })).toBe('90693936');

    expect(normalizeTotpAlgorithm('sha-256')).toBe('SHA256');
    expect(normalizeTotpAlgorithm('sha-512')).toBe('SHA512');
    expect(normalizeTotpAlgorithm('unknown')).toBe('SHA1');
  });

  it('enforces anti-replay step monotonic progression and window tolerance', () => {
    const secret = generateTotpSecret(20);
    const t0 = 1_700_000_010_000;
    const code = generateTotp(secret, t0);
    const step = Math.floor(t0 / 30_000);

    const first = verifyTotpCode(secret, code, t0, -1);
    expect(first.valid).toBe(true);
    expect(first.matchedStep).toBe(step);
    expect(first.replayed).toBe(false);

    // Replaying the same step must fail with replayed=true
    const replay = verifyTotpCode(secret, code, t0, step);
    expect(replay.valid).toBe(false);
    expect(replay.replayed).toBe(true);

    // Adjacent window (+1 step) succeeds
    const nextCode = computeHotp(secret, step + 1);
    const adjacent = verifyTotpCode(secret, nextCode, t0, step);
    expect(adjacent.valid).toBe(true);
    expect(adjacent.matchedStep).toBe(step + 1);

    // Malformed codes rejected
    expect(verifyTotpCode(secret, 'abc123', t0, -1).valid).toBe(false);
    expect(verifyTotpCode(secret, '12345', t0, -1).valid).toBe(false);
  });

  it('generates otpauth URI, local SVG QR code, and salted scrypt recovery codes', async () => {
    const secret = generateTotpSecret(20);
    const uri = buildOtpAuthUri({ issuer: 'Milo', account: 'iphone-15', secret });
    expect(uri).toContain('otpauth://totp/Milo:iphone-15?');
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('issuer=Milo');

    const svg = await generateTotpQrSvg(uri);
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');

    const codes = generateRecoveryCodes(10);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(normalizeRecoveryCode(codes[0])).toHaveLength(16);

    const hashed = hashRecoveryCode(codes[0]);
    expect(verifyRecoveryCodeHash(codes[0], hashed.saltHex, hashed.hashHex)).toBe(true);
    expect(verifyRecoveryCodeHash(codes[0].toLowerCase().replace(/-/g, ' '), hashed.saltHex, hashed.hashHex)).toBe(true);
    expect(verifyRecoveryCodeHash(codes[1], hashed.saltHex, hashed.hashHex)).toBe(false);
    expect(verifyRecoveryCodeHash('short', hashed.saltHex, hashed.hashHex)).toBe(false);
  });
});

describe('TwoFactorManager lifecycle, lockout, recovery, and break-glass CLI', () => {
  it('handles full enrollment, replay rejection, recovery code consumption, rotation, lockout, and break-glass reset', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'daemon.sqlite');
    const db = new DaemonDatabase(dbPath);
    let now = 1_700_000_000_000;
    const mgr = new TwoFactorManager(db, () => now);
    const fp = 'a'.repeat(64);
    const otherFp = 'b'.repeat(64);

    // Initially disabled
    expect(mgr.isEnabled()).toBe(false);
    expect(mgr.isSessionValid(fp, null)).toBe(true);
    expect(mgr.getStatus(fp, null).enabled).toBe(false);

    // Confirm without pending setup fails
    expect(() => mgr.confirmSetup({ code: '123456', fingerprint: fp })).toThrow(/No pending 2FA setup/);

    // Begin setup & verify expiration handling
    const expiredSetup = await mgr.beginSetup({ fingerprint: fp, label: 'KeePassXC', account: 'dev' });
    expect(expiredSetup.otpauthUri).toContain('otpauth://totp/Milo:dev?');
    expect(mgr.getStatus(fp, null).hasPendingSetup).toBe(true);
    now += 11 * 60_000;
    expect(() => mgr.confirmSetup({ code: generateTotp(expiredSetup.secret, now), fingerprint: fp })).toThrow(/expired/);

    // Fresh setup and confirm with live TOTP
    const setup = await mgr.beginSetup({ fingerprint: fp, label: 'Google Authenticator', account: 'iphone' });
    expect(() => mgr.confirmSetup({ code: '000000', fingerprint: fp })).toThrow(/Invalid 6-digit/);

    const liveCode = generateTotp(setup.secret, now);
    const confirmed = mgr.confirmSetup({ code: liveCode, fingerprint: fp, enforceOnMcp: true });
    expect(confirmed.enabled).toBe(true);
    expect(confirmed.recoveryCodes).toHaveLength(10);
    expect(confirmed.remainingRecoveryCodes).toBe(10);
    expect(mgr.isEnabled()).toBe(true);
    expect(mgr.isEnforcedOnMcp()).toBe(true);
    expect(mgr.isSessionValid(fp, confirmed.sessionToken)).toBe(true);
    // Token bound strictly to certificate fingerprint
    expect(mgr.isSessionValid(otherFp, confirmed.sessionToken)).toBe(false);
    expect(mgr.isSessionValid(fp, 'bad-token')).toBe(false);
    expect(mgr.isSessionValid(fp, 'm2fa_fake.nonce.mac')).toBe(false);

    // Replay of same 30s TOTP code fails
    expect(() => mgr.verifyChallenge({ code: liveCode, fingerprint: fp })).toThrow(/already used/);

    // Advance 30s -> next TOTP succeeds
    now += 30_000;
    const nextCode = generateTotp(setup.secret, now);
    const verified = mgr.verifyChallenge({ code: nextCode, fingerprint: fp });
    expect(verified.method).toBe('totp');
    expect(mgr.isSessionValid(fp, verified.sessionToken)).toBe(true);

    // Recovery code sign-in works once and cannot be reused
    const rc0 = confirmed.recoveryCodes[0];
    const recAuth = mgr.verifyChallenge({ code: rc0, fingerprint: fp });
    expect(recAuth.method).toBe('recovery');
    expect(recAuth.remainingRecoveryCodes).toBe(9);
    expect(() => mgr.verifyChallenge({ code: rc0, fingerprint: fp })).toThrow(/Invalid 2FA or recovery code/);

    // Regenerating recovery codes requires a live TOTP (not a recovery code!)
    expect(() => mgr.regenerateRecoveryCodes({ code: confirmed.recoveryCodes[1], fingerprint: fp })).toThrow(/Valid 6-digit TOTP/);
    now += 30_000;
    const regen = mgr.regenerateRecoveryCodes({ code: generateTotp(setup.secret, now), fingerprint: fp });
    expect(regen.recoveryCodes).toHaveLength(10);
    expect(regen.remainingRecoveryCodes).toBe(10);
    // Old unused recovery code is now invalidated!
    expect(() => mgr.verifyChallenge({ code: confirmed.recoveryCodes[1], fingerprint: fp })).toThrow(/Invalid 2FA or recovery code/);

    // Reconfiguring while enabled requires currentCode
    await expect(mgr.beginSetup({ fingerprint: fp, label: 'New' })).rejects.toThrow(/Current 2FA code/);

    // Exponential brute-force lockout after 5 failures on otherFp
    for (let i = 0; i < 4; i++) {
      expect(() => mgr.verifyChallenge({ code: '999999', fingerprint: otherFp })).toThrow(/Invalid 2FA/);
    }
    expect(() => mgr.verifyChallenge({ code: '999999', fingerprint: otherFp })).toThrow(/Locked for 60s/);
    expect(mgr.getStatus(otherFp, null).retryAfterSec).toBeGreaterThan(0);
    expect(() => mgr.verifyChallenge({ code: '123456', fingerprint: otherFp })).toThrow(/Too many failed 2FA attempts/);

    // Advance past lockout -> recovery reset disables 2FA safely
    now += 65_000;
    const resetRes = mgr.recoverReset({ recoveryCode: regen.recoveryCodes[0], fingerprint: otherFp });
    expect(resetRes.disabled).toBe(true);
    expect(mgr.isEnabled()).toBe(false);
    expect(mgr.isSessionValid(fp, verified.sessionToken)).toBe(true); // disabled -> always allowed

    // Re-enable and test disable + updateConfig + break-glass CLI
    const setup2 = await mgr.beginSetup({ fingerprint: fp, label: 'KeePass' });
    now += 30_000;
    mgr.confirmSetup({ code: generateTotp(setup2.secret, now), fingerprint: fp });
    mgr.updateConfig({ enforceOnMcp: false });
    expect(mgr.isEnforcedOnMcp()).toBe(false);
    mgr.revokeAllSessions();
    expect(mgr.isSessionValid(fp, confirmed.sessionToken)).toBe(false);

    // Disable with valid TOTP
    now += 30_000;
    expect(mgr.disable({ code: generateTotp(setup2.secret, now), fingerprint: fp }).disabled).toBe(true);
    expect(mgr.isEnabled()).toBe(false);

    // Re-enable then test break-glass CLI
    const setup3 = await mgr.beginSetup({ fingerprint: fp, label: 'LostPhone' });
    now += 30_000;
    mgr.confirmSetup({ code: generateTotp(setup3.secret, now), fingerprint: fp });
    expect(mgr.isEnabled()).toBe(true);
    db.close();

    // Break-glass CLI refuses without exact confirmation phrase
    expect(runBreakGlassRecovery([`--db=${dbPath}`]).ok).toBe(false);
    const bg = runBreakGlassRecovery([`--db=${dbPath}`, '--confirm', 'RESET_2FA', '--reason', 'unit-test']);
    expect(bg.ok).toBe(true);

    const db2 = new DaemonDatabase(dbPath);
    expect(new TwoFactorManager(db2).isEnabled()).toBe(false);
    expect(db2.getAuditLogs(5).some((l) => l.action === '2fa_break_glass_reset')).toBe(true);
    db2.close();
  });
});

describe('DaemonServer optional 2FA REST API & MCP enforcement', () => {
  it('enforces 2FA on /api/* and /mcp when enabled and allows unlock via verify or recovery', async () => {
    const dir = makeTmpDir();
    const fp = crypto.createHash('sha256').update('2fa-client').digest('hex');
    const proxySecret = 'proxy-secret-2fa-test';
    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyTest2FAVaultKey123456', [
      { label: 'iphone', fingerprint: fp }
    ]);
    const runtime = new RuntimeKeyVault(vault);
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));
    const workspace = new WorkspaceManager(path.join(dir, 'workspace'));
    const runner = new AgentRunner({ workspace });
    const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });
    const server = new DaemonServer({ db, vault: runtime, workspace, queue, trustedProxySecret: proxySecret });
    const { port } = await server.listen(0, '127.0.0.1');

    const baseHeaders = {
      'x-proxy-secret': proxySecret,
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'iphone',
      'x-client-unlock-key': clientUnlockKeys['iphone']
    };

    const reqJson = async (method: string, reqPath: string, body?: unknown, extraHeaders?: Record<string, string>) => {
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
        method,
        headers: {
          ...baseHeaders,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(extraHeaders ?? {})
        },
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: res.status, json: await res.json(), cookie: res.headers.get('set-cookie') };
    };

    try {
      // 1. Optional by default: /api/sessions works without 2FA
      const st0 = await reqJson('GET', '/api/2fa/status');
      expect(st0.status).toBe(200);
      expect(st0.json.twoFactor.enabled).toBe(false);
      expect((await reqJson('GET', '/api/sessions')).status).toBe(200);

      // 2. Begin setup & confirm
      const setupRes = await reqJson('POST', '/api/2fa/setup', { label: 'KeePassXC' });
      expect(setupRes.status).toBe(200);
      const secret = setupRes.json.setup.secret as string;
      const totpCode = generateTotp(secret);
      const confirmRes = await reqJson('POST', '/api/2fa/confirm', { code: totpCode, enforceOnMcp: true });
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.json.recoveryCodes).toHaveLength(10);
      expect(confirmRes.cookie).toContain('milo_2fa_token=');
      const token = confirmRes.json.sessionToken as string;

      // 3. Without 2FA token -> /api/sessions and /mcp return 401 twoFactorRequired
      const blockedApi = await reqJson('GET', '/api/sessions');
      expect(blockedApi.status).toBe(401);
      expect(blockedApi.json.twoFactorRequired).toBe(true);

      const blockedMcp = await reqJson('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(blockedMcp.status).toBe(401);

      // /api/status remains reachable so UI can show 2FA gate
      const stBlocked = await reqJson('GET', '/api/status');
      expect(stBlocked.status).toBe(200);
      expect(stBlocked.json.twoFactor.enabled).toBe(true);
      expect(stBlocked.json.twoFactor.verified).toBe(false);

      // 4. With valid 2FA token -> /api/sessions and /mcp succeed
      const okApi = await reqJson('GET', '/api/sessions', undefined, { 'x-milo-2fa-token': token });
      expect(okApi.status).toBe(200);
      const okMcp = await reqJson('POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'x-milo-2fa-token': token });
      expect(okMcp.status).toBe(200);

      // Cookie authentication also works
      const okCookie = await reqJson('GET', '/api/sessions', undefined, { cookie: `milo_2fa_token=${encodeURIComponent(token)}` });
      expect(okCookie.status).toBe(200);

      // 5. Verify with recovery code creates a fresh session token
      const verifyRec = await reqJson('POST', '/api/2fa/verify', { code: confirmRes.json.recoveryCodes[0] });
      expect(verifyRec.status).toBe(200);
      expect(verifyRec.json.method).toBe('recovery');
      expect(verifyRec.json.remainingRecoveryCodes).toBe(9);

      // 6. Toggle enforceOnMcp = false -> /mcp works without 2FA token while /api/sessions still enforces 2FA
      const cfgRes = await reqJson('PATCH', '/api/2fa/config', { enforceOnMcp: false }, { 'x-milo-2fa-token': token });
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.json.twoFactor.enforceOnMcp).toBe(false);
      const mcpAllowed = await reqJson('POST', '/mcp', { jsonrpc: '2.0', id: 3, method: 'ping' });
      expect(mcpAllowed.status).toBe(200);

      // Exercise /api/providers, /api/usage, /api/2fa/recovery-codes/regenerate, /api/2fa/verify, /api/2fa/recover, and /api/2fa/disable error branches
      expect((await reqJson('GET', '/api/providers', undefined, { 'x-milo-2fa-token': token })).status).toBe(200);
      expect((await reqJson('GET', '/api/usage?range=7d&source=api_key', undefined, { 'x-milo-2fa-token': token })).status).toBe(200);
      expect((await reqJson('GET', '/api/usage?range=all&source=oauth', undefined, { 'x-milo-2fa-token': token })).status).toBe(200);
      expect((await reqJson('POST', '/api/2fa/recovery-codes/regenerate', { code: '' }, { 'x-milo-2fa-token': token })).status).toBe(400);
      expect((await reqJson('POST', '/api/2fa/verify', { code: '' })).status).toBe(400);
      expect((await reqJson('POST', '/api/2fa/recover', { recoveryCode: '' })).status).toBe(401);
      expect((await reqJson('POST', '/api/2fa/disable', { code: '' }, { 'x-milo-2fa-token': token })).status).toBe(400);

      // 7. Recover endpoint consumes a single-use recovery code and resets 2FA
      const recReset = await reqJson('POST', '/api/2fa/recover', { recoveryCode: confirmRes.json.recoveryCodes[1] });
      expect(recReset.status).toBe(200);
      expect(recReset.json.disabled).toBe(true);
      expect((await reqJson('GET', '/api/sessions')).status).toBe(200);

      // Edge-case branch coverage: invalid tokens, defaults, and missing currentCode on re-setup
      const mgr = new TwoFactorManager(db);
      expect(buildOtpAuthUri({ issuer: '  ', account: ' ', secret })).toContain('Milo:operator');
      expect(verifyTotpCode(secret, 'not-digits').valid).toBe(false);
      expect(verifyTotpCode(secret, '123456', Date.now(), -1, { digits: 6, period: 30, window: 1 }).valid).toBeTypeOf('boolean');
      const reSetup = await mgr.beginSetup({ fingerprint: fp, issuer: ' ', account: ' ', label: ' ' });
      const reCode = generateTotp(reSetup.secret);
      const reConf = mgr.confirmSetup({ code: reCode, fingerprint: fp });
      expect(mgr.isSessionValid(fp, '')).toBe(false);
      expect(mgr.isSessionValid(fp, 'bad.token')).toBe(false);
      expect(mgr.isSessionValid(fp, 'notm2fa_1.n.m')).toBe(false);
      expect(mgr.isSessionValid(fp, 'm2fa_1.n.wrongmac')).toBe(false);
      expect(mgr.isSessionValid('other-fp', reConf.sessionToken)).toBe(false);
      await expect(mgr.beginSetup({ fingerprint: fp })).rejects.toThrow(/Current 2FA code/);
    } finally {
      await server.close();
      db.close();
    }
  });
});
