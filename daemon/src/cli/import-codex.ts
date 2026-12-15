import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { codexExpiry, getCertFingerprintFromPem, loadVaultFile, RuntimeKeyVault, saveVaultFile } from '../crypto/vault.js';

const { values } = parseArgs({ options: { out: { type: 'string' }, auth: { type: 'string' } } });
const root = path.resolve(values.out ?? path.join(os.homedir(), '.agy-remote'));
const source = values.auth ?? path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'auth.json');
const target = path.join(root, 'server', 'vault.json');
const fp = getCertFingerprintFromPem(fs.readFileSync(path.join(root, 'clients', 'pc-mcp.crt')));
const unlockKey = fs.readFileSync(path.join(root, 'clients', 'pc-mcp.unlock'), 'utf8').trim();
const vault = loadVaultFile(target);
if (vault.encryptedCodexSession) throw new Error('Milo already uses a dedicated server login.');
const runtime = new RuntimeKeyVault(vault);

function importLogin(raw: Buffer) {
  let tokens;
  try {
    tokens = JSON.parse(raw.toString()).tokens;
  } catch { /* Suppress JSON parse errors containing login data. */ }
  const auth = { accessToken: tokens?.access_token, chatgptAccountId: tokens?.account_id };
  if (vault.encryptedCodex) {
    runtime.unlock(fp, unlockKey);
    let current;
    try {
      current = runtime.getCodexAuth();
    } catch { /* Expired or unreadable credentials can be replaced. */ }
    runtime.lock();
    if (current && 'accessToken' in current && current.accessToken === auth.accessToken && current.chatgptAccountId === auth.chatgptAccountId) {
      console.log('Codex already current. Access expires', new Date(codexExpiry(auth)).toISOString());
      return;
    }
  }
  runtime.importCodex(fp, unlockKey, auth);
  const temp = target + '.' + randomUUID();
  try {
    saveVaultFile(temp, vault);
    const check = RuntimeKeyVault.fromFile(temp);
    check.unlock(fp, unlockKey);
    try {
      check.getCodexAuth();
    } finally {
      check.lock();
    }
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  console.log('Codex encrypted in Milo vault. Access expires', new Date(codexExpiry(auth)).toISOString());
}

const raw = fs.readFileSync(source);
try {
  importLogin(raw);
} finally {
  raw.fill(0);
}
