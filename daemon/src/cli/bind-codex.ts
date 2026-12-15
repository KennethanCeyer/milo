import fs from 'node:fs';
import path from 'node:path';
import { RuntimeKeyVault } from '../crypto/vault.js';
import { requireTmpfs } from '../crypto/codex-session.js';

// Run under the daemon identity after device authorization. The provisioner's
// unlock key arrives only on stdin over the authenticated SSH connection.
const [vaultPath, home] = process.argv.slice(2);
if (!home || !vaultPath || process.stdin.isTTY) throw new Error('Expected vault, login directory and piped unlock key.');
const source = fs.realpathSync(path.join(home, 'auth.json'));
requireTmpfs(source);
const stat = fs.statSync(source);
if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
  throw new Error('The device login must be a private file owned by the daemon user.');
}
const vault = RuntimeKeyVault.fromFile(vaultPath);
const pc = vault.listClients().find((entry) => entry.label === 'pc-mcp' && !entry.revoked);
if (!pc) throw new Error('No active PC certificate.');
const key = fs.readFileSync(0);
const raw = fs.readFileSync(source);
try {
  vault.bindServerLogin(pc.fingerprint, key.toString().trim(), raw);
  console.log('Dedicated Codex login encrypted in the server vault.');
} finally {
  key.fill(0);
  raw.fill(0);
}
