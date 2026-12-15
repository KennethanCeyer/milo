import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Managed sessions use the official CLI's auth cache format, including any
// refresh metadata specific to that CLI version. Never log parsing failures.
export function validateSession(raw: Buffer): string {
  try {
    const auth = JSON.parse(raw.toString('utf8'));
    const tokens = auth.tokens;
    if (auth.auth_mode === 'chatgpt' && !auth.OPENAI_API_KEY &&
        [tokens?.access_token, tokens?.refresh_token, tokens?.account_id]
          .every((value) => typeof value === 'string' && value.length > 0)) {
      return tokens.account_id;
    }
  } catch { /* Do not expose a snippet of auth.json. */ }
  throw new Error('A valid Codex server login is required.');
}

export function requireTmpfs(directory: string): void {
  if (process.platform !== 'linux' || fs.statfsSync(directory).type !== 0x01021994) {
    throw new Error('Codex server login requires a tmpfs runtime directory.');
  }
}

export interface ManagedCodexLogin {
  open: (home: string) => () => void;
}

// Persist rotations immediately, with a final reconciliation after the CLI
// exits. A partial write must never replace a usable encrypted session.
export function watchSession(home: string, raw: Buffer, persist: (next: Buffer) => void) {
  requireTmpfs(home);
  const source = path.join(home, 'auth.json');
  const account = validateSession(raw);
  const hash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
  let saved = hash(raw);
  fs.writeFileSync(source, raw, { flag: 'wx', mode: 0o600 });
  function sync() {
    const next = fs.readFileSync(source);
    try {
      const digest = hash(next);
      if (digest === saved) return;
      if (validateSession(next) !== account) throw new Error('Codex session account changed.');
      persist(next);
      saved = digest;
    } finally {
      next.fill(0);
    }
  }
  const watcher = fs.watch(home, (_, file) => {
    if (file && file !== 'auth.json') return;
    try { sync(); } catch { /* Retry on the next change and on close. */ }
  });
  watcher.on('error', () => watcher.close());
  return () => {
    watcher.close();
    try { sync(); } catch {
      throw new Error('Unable to save the updated Codex server login. Check the vault and reconnect if needed.');
    }
  };
}
