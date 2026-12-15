import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { WorkspaceManager } from './workspace.js';

export interface Attachment {
  name: string;
  path: string;
  mime: string;
  size: number;
  digest: string;
}

const maxBytes = 10 * 1024 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function identify(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  if (bytes.length <= 96 * 1024 && !bytes.includes(0) && !bytes.toString().includes('\uFFFD')) return 'text/plain';
  return 'application/octet-stream';
}

// Only accept bytes from the request. The client cannot pass a server path to a model.
export function saveAttachments(ws: WorkspaceManager, project: string, input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 6) throw new Error('Select 1–6 files.');
  let total = 0;
  const files = input.map(item => {
    if (typeof item?.name !== 'string' || typeof item?.data !== 'string' ||
        !item.name.trim() || /[\\/\x00-\x1f]/.test(item.name) || Buffer.byteLength(item.name) > 180) {
      throw new Error('Invalid attachment name.');
    }
    const bytes = Buffer.from(item.data, 'base64');
    if (!bytes.length || bytes.toString('base64') !== item.data) throw new Error('Invalid or empty attachment.');
    total += bytes.length;
    if (total > maxBytes) throw new Error('Attachments exceed 10 MB.');
    return { bytes, name: item.name as string, mime: identify(bytes) };
  });
  const folder = ws.resolveSafe(path.join(project, 'milo-uploads'));
  if (fs.realpathSync(ws.resolveSafe(project)) !== ws.resolveSafe(project) ||
      (fs.existsSync(folder) && fs.realpathSync(folder) !== folder)) throw new Error('Invalid upload directory');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(folder, 'files-'));
  const discard = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const attachments = files.map(({ name, bytes, mime }, index) => {
      const safe = name.replace(/[^\p{L}\p{N}_.-]/gu, '_').replace(/\.{2,}/g, '_');
      const file = path.join(dir, (index + 1) + '-' + safe);
      fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
      return { name, path: ws.toRelative(file), size: bytes.length, mime, digest: hash(bytes) };
    });
    return { attachments, discard };
  } catch (error) { discard(); throw error; }
}

export function loadAttachments(ws: WorkspaceManager, project: string, files: Attachment[] = []) {
  const root = ws.resolveSafe(project);
  return files.map(file => {
    const abs = ws.resolveSafe(file.path);
    const relative = path.relative(root, abs);
    if (relative.startsWith('..') || fs.realpathSync(abs) !== abs ||
        !fs.statSync(abs).isFile() || fs.statSync(abs).size !== file.size || file.size > maxBytes) {
      throw new Error('Attachment unavailable. Attach it again.');
    }
    const bytes = fs.readFileSync(abs);
    if (hash(bytes) !== file.digest) throw new Error('Attachment changed. Attach it again.');
    return { ...file, bytes, relative, abs };
  });
}

export function saveGeneratedImage(ws: WorkspaceManager, project: string, data: string) {
  const type = identify(Buffer.from(data.slice(0, 32), 'base64'));
  if (!type.startsWith('image/')) throw new Error('Unsupported image response.');
  const name = 'preview.' + type.split('/')[1];
  const { attachments } = saveAttachments(ws, project, [{ name, data }]);
  return '\n\n![' + name + '](workspace://' + encodeURI(attachments[0].path).replaceAll(')', '%29') + ')\n\n';
}
