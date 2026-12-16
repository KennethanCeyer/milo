import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createEncryptedVault,
  loadVaultFile,
  normalizeFingerprint,
  RuntimeKeyVault,
  saveVaultFile
} from '../src/crypto/vault.js';

const FP_A = crypto.createHash('sha256').update('cert-a').digest('hex');
const FP_B = crypto.createHash('sha256').update('cert-b').digest('hex');
const FP_UNKNOWN = crypto.createHash('sha256').update('cert-unknown').digest('hex');

describe('RuntimeKeyVault & Envelope Encryption', () => {
  it('keeps Codex separate from Gemini, bound to the original devices and absent from status', () => {
    const { vault, clientUnlockKeys: keys } = createEncryptedVault('gemini-secret', [
      { label: 'pc', fingerprint: FP_A }, { label: 'mobile', fingerprint: FP_B }
    ]);
    const runtime = new RuntimeKeyVault(vault);
    const auth = {
      accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.signature',
      chatgptAccountId: 'private-account'
    };
    expect(() => runtime.importCodex(FP_A, keys.mobile, auth)).toThrow();
    expect(() => runtime.importCodex(FP_A, keys.pc, { ...auth, accessToken: 'invalid' })).toThrow();
    runtime.importCodex(FP_A, keys.pc, auth);
    expect(runtime.getStatus().codexConfigured).toBe(true);
    expect(() => runtime.getCodexAuth()).toThrow(/locked/);
    runtime.unlock(FP_B, keys.mobile);
    expect(runtime.getCodexAuth()).toEqual(auth);
    expect(runtime.getDecryptedKey()).toBe('gemini-secret');
    expect(JSON.stringify([vault, runtime])).not.toMatch(/signature|private-account|gemini-secret/);
    runtime.lock();
    expect(() => runtime.getCodexAuth()).toThrow(/locked/);
    vault.encryptedCodex = vault.encryptedApiKey;
    runtime.unlock(FP_B, keys.mobile);
    expect(() => runtime.getCodexAuth()).toThrow(/not connected/);
    expect(runtime.getDecryptedKey()).toBe('gemini-secret');
  });

  it('encrypts API key so vault file never contains plaintext key or unlock key', () => {
    const secret = 'AIzaSySUPER_SECRET_TEST_KEY_1234567890';
    const { vault, clientUnlockKeys } = createEncryptedVault(secret, [
      { label: 'pc-mcp', fingerprint: FP_A },
      { label: 'iphone', fingerprint: FP_B }
    ]);

    const serialized = JSON.stringify(vault);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(clientUnlockKeys['pc-mcp']);
    expect(serialized).not.toContain(clientUnlockKeys['iphone']);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-'));
    const vaultPath = path.join(tmp, 'vault.json');
    saveVaultFile(vaultPath, vault);
    const loaded = loadVaultFile(vaultPath);

    const runtime = RuntimeKeyVault.fromFile(vaultPath);
    expect(runtime.isUnlocked()).toBe(false);
    expect(() => runtime.getDecryptedKey()).toThrow(/Vault is locked/);
    expect(runtime.isAuthorizedClient(FP_A)).toBe(true);
    expect(runtime.isAuthorizedClient(FP_UNKNOWN)).toBe(false);
    expect(runtime.isAuthorizedClient('bad-fp')).toBe(false);
    expect(runtime.getClientLabel(FP_A)).toBe('pc-mcp');
    expect(runtime.getClientLabel('bad-fp')).toBeNull();
    expect(runtime.listClients()).toHaveLength(2);
    expect(loaded.version).toBe(1);

    // Wrong client fingerprint with A's unlock key MUST fail
    expect(() => runtime.unlock(FP_B, clientUnlockKeys['pc-mcp'])).toThrow(/decryption failed/);
    expect(runtime.isUnlocked()).toBe(false);

    // Unknown cert MUST fail
    expect(() => runtime.unlock(FP_UNKNOWN, clientUnlockKeys['pc-mcp'])).toThrow(/not authorized/);

    // Invalid / short unlock key MUST fail
    expect(() => runtime.unlock(FP_A, '')).toThrow(/Missing client unlock key/);
    expect(() => runtime.unlock(FP_A, 'short-key-but-longer-than-16')).toThrow(/Invalid client unlock key length/);

    // Valid cert + bound unlock key succeeds
    runtime.unlock(FP_A, clientUnlockKeys['pc-mcp']);
    expect(runtime.isUnlocked()).toBe(true);
    expect(runtime.getDecryptedKey()).toBe(secret);
    expect(runtime.getStatus().unlockedBy).toBe('pc-mcp');
    expect(JSON.stringify(runtime.toJSON())).not.toContain(secret);

    // Revoking active client immediately locks and wipes RAM
    expect(runtime.revokeClient(FP_A)).toBe(true);
    expect(runtime.revokeClient(FP_UNKNOWN)).toBe(false);
    expect(runtime.isUnlocked()).toBe(false);
    expect(runtime.isAuthorizedClient(FP_A)).toBe(false);
    expect(() => runtime.unlock(FP_A, clientUnlockKeys['pc-mcp'])).toThrow(/not authorized/);

    // Client B still works independently
    runtime.unlock(FP_B, clientUnlockKeys['iphone']);
    expect(runtime.getDecryptedKey()).toBe(secret);

    // Manual lock wipes key
    runtime.lock();
    expect(runtime.isUnlocked()).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('validates fingerprints and inputs strictly', () => {
    const colonFp = FP_A.match(/.{2}/g)!.join(':').toUpperCase();
    expect(normalizeFingerprint(colonFp)).toBe(FP_A);
    expect(() => normalizeFingerprint('1234')).toThrow(/Invalid SHA-256/);
    expect(() => createEncryptedVault('short', [{ label: 'a', fingerprint: FP_A }])).toThrow();
    expect(() => createEncryptedVault('valid-secret-key', [])).toThrow();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-bad-'));
    const badPath = path.join(tmp, 'bad.json');
    fs.writeFileSync(badPath, JSON.stringify({ version: 99 }));
    expect(() => loadVaultFile(badPath)).toThrow(/Corrupt or unsupported/);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('provisions and unlocks a provider-agnostic vault without GEMINI_API_KEY', () => {
    const fp = 'a'.repeat(64);
    const { vault, clientUnlockKeys } = createEncryptedVault(
      '',
      [{ label: 'pc-mcp', fingerprint: fp }],
      { anthropic: 'sk-ant-test-key-0001', openai: 'sk-openai-test-key-0002' }
    );
    const runtime = new RuntimeKeyVault(vault);
    runtime.unlock(fp, clientUnlockKeys['pc-mcp']);
    expect(runtime.isUnlocked()).toBe(true);
    expect(runtime.getProviderKeys()).toEqual({
      anthropic: 'sk-ant-test-key-0001',
      openai: 'sk-openai-test-key-0002'
    });
    expect(() => runtime.getDecryptedKey()).toThrow(/No Gemini API key configured/);
    runtime.lock();
    expect(runtime.isUnlocked()).toBe(false);
  });
});
