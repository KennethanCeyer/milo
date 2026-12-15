import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateSession, watchSession, type ManagedCodexLogin } from './codex-session.js';

export interface EncryptedBlob {
  ciphertext: string;
  iv: string;
  tag: string;
  aad: string;
}

export interface WrappedDekEntry {
  label: string;
  fingerprint: string;
  wrappedDek: string;
  iv: string;
  tag: string;
  revoked?: boolean;
  createdAt: string;
}

export interface VaultFile {
  version: 1;
  algorithm: 'aes-256-gcm';
  kdf: 'hkdf-sha256';
  encryptedApiKey: EncryptedBlob;
  encryptedCodex?: EncryptedBlob;
  encryptedCodexSession?: EncryptedBlob;
  wrappedDeks: Record<string, WrappedDekEntry>;
}

const API_KEY_AAD = 'agy-vault:gemini-api-key:v1';
const CODEX_AAD = 'milo:codex-access:v1';
const SESSION_AAD = 'milo:codex-session:v1';
function sessionKey(dek: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', dek, Buffer.alloc(0), SESSION_AAD, 32));
}
export type CodexCredential = CodexAuth | ManagedCodexLogin;
export interface CodexAuth {
  accessToken: string;
  chatgptAccountId: string;
}

export function codexExpiry(auth: CodexAuth): number {
  try {
    const claims = JSON.parse(Buffer.from(auth.accessToken.split('.')[1], 'base64url').toString());
    if (Number.isSafeInteger(claims.exp) && typeof auth.chatgptAccountId === 'string' && auth.chatgptAccountId) {
      return claims.exp * 1000;
    }
  } catch { /* Never include token contents in parse errors. */ }
  throw new Error('Invalid Codex login. Sign in with ChatGPT and import again.');
}
const HKDF_INFO = Buffer.from('agy-vault:dek-wrap:v1', 'utf8');

export function normalizeFingerprint(fp: string): string {
  const cleaned = fp.replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  if (cleaned.length !== 64) {
    throw new Error('Invalid SHA-256 certificate fingerprint');
  }
  return cleaned;
}

export function getCertFingerprintFromPem(certPem: string | Buffer): string {
  const x509 = new crypto.X509Certificate(certPem);
  return normalizeFingerprint(x509.fingerprint256);
}

function deriveKek(unlockKeyRaw: Buffer, fingerprintHex: string): Buffer {
  const salt = Buffer.from(fingerprintHex, 'hex');
  return Buffer.from(crypto.hkdfSync('sha256', unlockKeyRaw, salt, HKDF_INFO, 32));
}

function aesGcmEncrypt(key: Buffer, plaintext: Buffer, aad: string): EncryptedBlob {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    aad
  };
}

function aesGcmDecrypt(key: Buffer, blob: EncryptedBlob, expectedAad: string): Buffer {
  if (blob.aad !== expectedAad) throw new Error('Vault credential type mismatch');
  const iv = Buffer.from(blob.iv, 'base64');
  const tag = Buffer.from(blob.tag, 'base64');
  const ciphertext = Buffer.from(blob.ciphertext, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(blob.aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export interface EnrollResult {
  vault: VaultFile;
  clientUnlockKey: string;
  fingerprint: string;
}

/**
 * Offline vault creation: encrypts GEMINI_API_KEY using a fresh random DEK
 * and wraps the DEK for each initial authorized client certificate.
 * Plaintext key and client unlock keys are NEVER written into the vault file.
 */
export function createEncryptedVault(
  apiKey: string,
  clients: Array<{ label: string; fingerprint: string }>
): { vault: VaultFile; clientUnlockKeys: Record<string, string> } {
  if (!apiKey || apiKey.trim().length < 8) {
    throw new Error('API key must be a non-empty secret');
  }
  if (clients.length === 0) {
    throw new Error('At least one authorized client certificate is required');
  }

  const dek = crypto.randomBytes(32);
  const plaintext = Buffer.from(apiKey.trim(), 'utf8');

  try {
    const encryptedApiKey = aesGcmEncrypt(dek, plaintext, API_KEY_AAD);
    const wrappedDeks: Record<string, WrappedDekEntry> = {};
    const clientUnlockKeys: Record<string, string> = {};

    for (const client of clients) {
      const fp = normalizeFingerprint(client.fingerprint);
      const unlockKeyRaw = crypto.randomBytes(32);
      const kek = deriveKek(unlockKeyRaw, fp);
      try {
        const wrapped = aesGcmEncrypt(kek, dek, fp);
        wrappedDeks[fp] = {
          label: client.label,
          fingerprint: fp,
          wrappedDek: wrapped.ciphertext,
          iv: wrapped.iv,
          tag: wrapped.tag,
          revoked: false,
          createdAt: new Date().toISOString()
        };
        clientUnlockKeys[client.label] = unlockKeyRaw.toString('base64url');
      } finally {
        kek.fill(0);
        unlockKeyRaw.fill(0);
      }
    }

    return {
      vault: {
        version: 1,
        algorithm: 'aes-256-gcm',
        kdf: 'hkdf-sha256',
        encryptedApiKey,
        wrappedDeks
      },
      clientUnlockKeys
    };
  } finally {
    dek.fill(0);
    plaintext.fill(0);
  }
}

export function saveVaultFile(vaultPath: string, vault: VaultFile): void {
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
  fs.writeFileSync(vaultPath, JSON.stringify(vault, null, 2), { mode: 0o600 });
}

export function loadVaultFile(vaultPath: string): VaultFile {
  const raw = fs.readFileSync(vaultPath, 'utf8');
  const parsed = JSON.parse(raw) as VaultFile;
  if (parsed.version !== 1 || parsed.algorithm !== 'aes-256-gcm' || !parsed.encryptedApiKey || !parsed.wrappedDeks) {
    throw new Error('Corrupt or unsupported vault format');
  }
  return parsed;
}

/**
 * Runtime in-memory KeyVault.
 * Holds the decrypted GEMINI_API_KEY strictly in volatile RAM while unlocked,
 * and zeroizes the underlying Buffer immediately when locked or drained.
 */
export class RuntimeKeyVault {
  private vault: VaultFile;
  private activeKeyBuf: Buffer | null = null;
  private codexBuf: Buffer | null = null;
  private sessionKeyBuf: Buffer | null = null;
  private unlockedByFingerprint: string | null = null;
  private unlockedAt: string | null = null;

  constructor(vault: VaultFile, private readonly file?: string) {
    this.vault = vault;
  }

  static fromFile(vaultPath: string): RuntimeKeyVault {
    return new RuntimeKeyVault(loadVaultFile(vaultPath), vaultPath);
  }

  isAuthorizedClient(fingerprint: string): boolean {
    try {
      const fp = normalizeFingerprint(fingerprint);
      const entry = this.vault.wrappedDeks[fp];
      return Boolean(entry && !entry.revoked);
    } catch {
      return false;
    }
  }

  getClientLabel(fingerprint: string): string | null {
    try {
      const fp = normalizeFingerprint(fingerprint);
      const entry = this.vault.wrappedDeks[fp];
      if (!entry || entry.revoked) return null;
      return entry.label;
    } catch {
      return null;
    }
  }

  revokeClient(fingerprint: string): boolean {
    const fp = normalizeFingerprint(fingerprint);
    const entry = this.vault.wrappedDeks[fp];
    if (!entry) return false;
    entry.revoked = true;
    if (this.unlockedByFingerprint === fp) {
      this.lock();
    }
    return true;
  }

  listClients(): Array<{ label: string; fingerprint: string; revoked: boolean; createdAt: string }> {
    return Object.values(this.vault.wrappedDeks).map((e) => ({
      label: e.label,
      fingerprint: e.fingerprint,
      revoked: Boolean(e.revoked),
      createdAt: e.createdAt
    }));
  }

  private withDek(fingerprint: string, clientUnlockKeyBase64Url: string, use: (dek: Buffer) => void): void {
    const fp = normalizeFingerprint(fingerprint);
    const entry = this.vault.wrappedDeks[fp];
    if (!entry || entry.revoked) {
      throw new Error('Client certificate is not authorized');
    }
    if (!clientUnlockKeyBase64Url || clientUnlockKeyBase64Url.length < 16) {
      throw new Error('Missing client unlock key');
    }

    const unlockKeyRaw = Buffer.from(clientUnlockKeyBase64Url, 'base64url');
    if (unlockKeyRaw.length !== 32) {
      unlockKeyRaw.fill(0);
      throw new Error('Invalid client unlock key length');
    }

    const kek = deriveKek(unlockKeyRaw, fp);
    let dek: Buffer | null = null;

    try {
      dek = aesGcmDecrypt(kek, {
        ciphertext: entry.wrappedDek,
        iv: entry.iv,
        tag: entry.tag,
        aad: fp
      }, fp);
      use(dek);
    } catch {
      throw new Error('Certificate-bound key decryption failed');
    } finally {
      unlockKeyRaw.fill(0);
      kek.fill(0);
      if (dek) dek.fill(0);
    }
  }

  // Offline update. Preserve the Gemini key, device bindings and revocations.
  importCodex(fingerprint: string, unlockKey: string, auth: CodexAuth): void {
    if (this.vault.encryptedCodexSession) throw new Error('Milo already uses a dedicated server login.');
    if (codexExpiry(auth) <= Date.now()) throw new Error('Codex login expired. Sign in again.');
    this.withDek(fingerprint, unlockKey, (dek) => {
      aesGcmDecrypt(dek, this.vault.encryptedApiKey, API_KEY_AAD).fill(0);
      const data = Buffer.from(JSON.stringify({ accessToken: auth.accessToken, chatgptAccountId: auth.chatgptAccountId }));
      try {
        this.vault.encryptedCodex = aesGcmEncrypt(dek, data, CODEX_AAD);
        this.lock();
      } finally {
        data.fill(0);
      }
    });
  }

  bindServerLogin(fingerprint: string, unlockKey: string, raw: Buffer): void {
    validateSession(raw);
    this.withDek(fingerprint, unlockKey, (dek) => {
      aesGcmDecrypt(dek, this.vault.encryptedApiKey, API_KEY_AAD).fill(0);
      const key = sessionKey(dek);
      try {
        this.saveSession(key, raw);
        this.lock();
      } finally { key.fill(0); }
    });
  }

  private saveSession(key: Buffer, raw: Buffer): void {
    if (!this.file) throw new Error('Server login requires a persistent vault.');
    const current = loadVaultFile(this.file);
    if (JSON.stringify(current) !== JSON.stringify(this.vault)) {
      throw new Error('Vault changed during the request.');
    }
    current.encryptedCodexSession = aesGcmEncrypt(key, raw, SESSION_AAD);
    delete current.encryptedCodex;
    const temp = this.file + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(current, null, 2), { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(temp, this.file);
      this.vault = current;
    } finally { fs.rmSync(temp, { force: true }); }
  }

  unlock(fingerprint: string, unlockKey: string): void {
    this.withDek(fingerprint, unlockKey, (dek) => {
      const key = aesGcmDecrypt(dek, this.vault.encryptedApiKey, API_KEY_AAD);
      this.lock();
      this.activeKeyBuf = key;
      this.unlockedByFingerprint = normalizeFingerprint(fingerprint);
      this.unlockedAt = new Date().toISOString();
      if (this.vault.encryptedCodexSession) {
        this.sessionKeyBuf = sessionKey(dek);
      } else if (this.vault.encryptedCodex) {
        try {
          this.codexBuf = aesGcmDecrypt(dek, this.vault.encryptedCodex, CODEX_AAD);
        } catch { /* A damaged optional credential must not disable Gemini. */ }
      }
    });
  }

  getCodexAuth(): CodexCredential {
    if (!this.isUnlocked()) throw new Error('Vault is locked');
    if (this.vault.encryptedCodexSession) {
      return { open: (home: string) => {
        if (!this.sessionKeyBuf || !this.vault.encryptedCodexSession) throw new Error('Vault is locked');
        // An already running CLI can finish a rotation even if a client locks
        // the vault. Its job key cannot decrypt Gemini or start a new task.
        const key = Buffer.from(this.sessionKeyBuf);
        try {
          const raw = aesGcmDecrypt(key, this.vault.encryptedCodexSession, SESSION_AAD);
          try {
            const close = watchSession(home, raw, (next) => this.saveSession(key, next));
            return () => {
              try { close(); } finally { key.fill(0); }
            };
          } finally { raw.fill(0); }
        } catch (err) {
          key.fill(0);
          throw err;
        }
      } };
    }
    if (!this.codexBuf) throw new Error('Codex is not connected. Import your ChatGPT login into Milo.');
    const auth = JSON.parse(this.codexBuf.toString()) as CodexAuth;
    if (codexExpiry(auth) <= Date.now()) throw new Error('Codex login expired. Import your current login into Milo again.');
    return auth;
  }

  isUnlocked(): boolean {
    return this.activeKeyBuf !== null && this.activeKeyBuf.length > 0;
  }

  getDecryptedKey(): string {
    if (!this.activeKeyBuf) {
      throw new Error('Vault is locked: an authorized client certificate with unlock key is required');
    }
    return this.activeKeyBuf.toString('utf8');
  }

  getStatus() {
    const activeClients = Object.values(this.vault.wrappedDeks).filter((e) => !e.revoked).length;
    return {
      unlocked: this.isUnlocked(),
      codexConfigured: Boolean(this.vault.encryptedCodexSession || this.vault.encryptedCodex),
      codexServerLogin: Boolean(this.vault.encryptedCodexSession),
      unlockedBy: this.unlockedByFingerprint ? this.getClientLabel(this.unlockedByFingerprint) : null,
      unlockedAt: this.unlockedAt,
      authorizedClients: activeClients
    };
  }

  lock(): void {
    this.sessionKeyBuf?.fill(0);
    this.sessionKeyBuf = null;
    this.codexBuf?.fill(0);
    this.codexBuf = null;
    if (this.activeKeyBuf) {
      this.activeKeyBuf.fill(0);
      this.activeKeyBuf = null;
    }
    this.unlockedByFingerprint = null;
    this.unlockedAt = null;
  }

  toJSON(): Record<string, unknown> {
    return this.getStatus();
  }
}
