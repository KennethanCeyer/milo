import fs from 'node:fs';
import path from 'node:path';

export type FileKind = 'directory' | 'code' | 'image' | 'audio' | 'video' | 'text' | 'binary';

export interface WorkspaceEntry {
  name: string;
  path: string;
  kind: FileKind;
  mimeType: string;
  size: number;
  mtime: string;
  language?: string;
}

const EXT_INFO: Record<string, { kind: FileKind; mime: string; lang?: string }> = {
  // Code
  '.ts': { kind: 'code', mime: 'text/typescript; charset=utf-8', lang: 'typescript' },
  '.tsx': { kind: 'code', mime: 'text/typescript; charset=utf-8', lang: 'tsx' },
  '.js': { kind: 'code', mime: 'text/javascript; charset=utf-8', lang: 'javascript' },
  '.jsx': { kind: 'code', mime: 'text/javascript; charset=utf-8', lang: 'jsx' },
  '.mjs': { kind: 'code', mime: 'text/javascript; charset=utf-8', lang: 'javascript' },
  '.cjs': { kind: 'code', mime: 'text/javascript; charset=utf-8', lang: 'javascript' },
  '.py': { kind: 'code', mime: 'text/x-python; charset=utf-8', lang: 'python' },
  '.json': { kind: 'code', mime: 'application/json; charset=utf-8', lang: 'json' },
  '.md': { kind: 'code', mime: 'text/markdown; charset=utf-8', lang: 'markdown' },
  '.html': { kind: 'code', mime: 'text/html; charset=utf-8', lang: 'html' },
  '.css': { kind: 'code', mime: 'text/css; charset=utf-8', lang: 'css' },
  '.scss': { kind: 'code', mime: 'text/css; charset=utf-8', lang: 'css' },
  '.sql': { kind: 'code', mime: 'application/sql; charset=utf-8', lang: 'sql' },
  '.sh': { kind: 'code', mime: 'text/x-shellscript; charset=utf-8', lang: 'shell' },
  '.yaml': { kind: 'code', mime: 'text/yaml; charset=utf-8', lang: 'yaml' },
  '.yml': { kind: 'code', mime: 'text/yaml; charset=utf-8', lang: 'yaml' },
  '.xml': { kind: 'code', mime: 'application/xml; charset=utf-8', lang: 'xml' },
  '.go': { kind: 'code', mime: 'text/x-go; charset=utf-8', lang: 'go' },
  '.mod': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'go' },
  '.sum': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'text' },
  '.lua': { kind: 'code', mime: 'text/x-lua; charset=utf-8', lang: 'lua' },
  '.up': { kind: 'code', mime: 'text/x-up; charset=utf-8', lang: 'up' },
  '.ll': { kind: 'code', mime: 'text/x-llvm; charset=utf-8', lang: 'llvm' },
  '.s': { kind: 'code', mime: 'text/x-asm; charset=utf-8', lang: 'llvm' },
  '.asm': { kind: 'code', mime: 'text/x-asm; charset=utf-8', lang: 'llvm' },
  '.rs': { kind: 'code', mime: 'text/x-rust; charset=utf-8', lang: 'rust' },
  '.wgsl': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'rust' },
  '.ksh': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'c' },
  '.glsl': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'c' },
  '.hlsl': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'c' },
  '.swift': { kind: 'code', mime: 'text/x-swift; charset=utf-8', lang: 'swift' },
  '.c': { kind: 'code', mime: 'text/x-c; charset=utf-8', lang: 'c' },
  '.h': { kind: 'code', mime: 'text/x-c; charset=utf-8', lang: 'c' },
  '.m': { kind: 'code', mime: 'text/x-objectivec; charset=utf-8', lang: 'c' },
  '.mm': { kind: 'code', mime: 'text/x-objectivec; charset=utf-8', lang: 'cpp' },
  '.cpp': { kind: 'code', mime: 'text/x-c++; charset=utf-8', lang: 'cpp' },
  '.hpp': { kind: 'code', mime: 'text/x-c++; charset=utf-8', lang: 'cpp' },
  '.java': { kind: 'code', mime: 'text/x-java; charset=utf-8', lang: 'java' },
  '.kt': { kind: 'code', mime: 'text/x-kotlin; charset=utf-8', lang: 'kotlin' },
  '.rb': { kind: 'code', mime: 'text/x-ruby; charset=utf-8', lang: 'ruby' },
  '.po': { kind: 'code', mime: 'text/x-gettext-translation; charset=utf-8', lang: 'shell' },
  '.pot': { kind: 'code', mime: 'text/x-gettext-translation; charset=utf-8', lang: 'shell' },
  '.ps1': { kind: 'code', mime: 'text/x-powershell; charset=utf-8', lang: 'powershell' },
  '.psm1': { kind: 'code', mime: 'text/x-powershell; charset=utf-8', lang: 'powershell' },
  '.bat': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.cmd': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.plist': { kind: 'code', mime: 'application/xml; charset=utf-8', lang: 'xml' },
  '.tps': { kind: 'code', mime: 'application/xml; charset=utf-8', lang: 'xml' },
  '.toml': { kind: 'code', mime: 'application/toml; charset=utf-8', lang: 'toml' },
  '.lock': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  '.ini': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  '.cfg': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  '.iss': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  '.vdf': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  '.conf': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.diff': { kind: 'code', mime: 'text/x-diff; charset=utf-8', lang: 'diff' },
  '.patch': { kind: 'code', mime: 'text/x-diff; charset=utf-8', lang: 'diff' },
  '.gitignore': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.gitattributes': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.luacheckrc': { kind: 'code', mime: 'text/x-lua; charset=utf-8', lang: 'lua' },
  '.editorconfig': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  '.txt': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'text' },
  '.env': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  // Images
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.svg': { kind: 'image', mime: 'image/svg+xml' },
  '.ico': { kind: 'image', mime: 'image/x-icon' },
  '.tex': { kind: 'image', mime: 'image/png' },
  // Audio
  '.mp3': { kind: 'audio', mime: 'audio/mpeg' },
  '.wav': { kind: 'audio', mime: 'audio/wav' },
  '.ogg': { kind: 'audio', mime: 'audio/ogg' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4' },
  '.flac': { kind: 'audio', mime: 'audio/flac' },
  '.aac': { kind: 'audio', mime: 'audio/aac' },
  // Video
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.m4v': { kind: 'video', mime: 'video/mp4' }
};

const KNOWN_BINARY_EXTS = new Set([
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.pdf', '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.wasm',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.icns', '.aseprite', '.ase', '.psd', '.sqlite', '.db', '.bin', '.pak', '.anim'
]);

const BASENAME_INFO: Record<string, { kind: FileKind; mime: string; lang: string }> = {
  dockerfile: { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'dockerfile' },
  makefile: { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  gnumakefile: { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.luacheckrc': { kind: 'code', mime: 'text/x-lua; charset=utf-8', lang: 'lua' },
  '.gitignore': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.gitattributes': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.dockerignore': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'shell' },
  '.editorconfig': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  '.npmrc': { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'toml' },
  license: { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'text' },
  notice: { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'text' },
  readme: { kind: 'code', mime: 'text/plain; charset=utf-8', lang: 'text' }
};

function isLikelyTextFile(absPath: string): boolean {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return false;
    if (stat.size === 0) return true;
    const len = Math.min(stat.size, 4096);
    const buf = Buffer.allocUnsafe(len);
    const fd = fs.openSync(absPath, 'r');
    try {
      fs.readSync(fd, buf, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    let suspicious = 0;
    for (let i = 0; i < len; i++) {
      const b = buf[i];
      if (b === 0) return false;
      if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12 && b !== 8) {
        suspicious += 1;
      }
    }
    return suspicious / len < 0.02;
  } catch {
    return false;
  }
}

export function classifyFile(
  filePath: string,
  absPathForSniff?: string
): { kind: FileKind; mimeType: string; language?: string } {
  const ext = path.extname(filePath).toLowerCase();
  const info = EXT_INFO[ext];
  if (info) {
    return { kind: info.kind, mimeType: info.mime, language: info.lang };
  }
  const base = path.basename(filePath).toLowerCase();
  const baseInfo = BASENAME_INFO[base];
  if (baseInfo) {
    return { kind: baseInfo.kind, mimeType: baseInfo.mime, language: baseInfo.lang };
  }
  if (!KNOWN_BINARY_EXTS.has(ext) && absPathForSniff && isLikelyTextFile(absPathForSniff)) {
    return { kind: 'code', mimeType: 'text/plain; charset=utf-8', language: 'text' };
  }
  return { kind: 'binary', mimeType: 'application/octet-stream' };
}

export class WorkspaceManager {
  public readonly rootDir: string;

  constructor(rootDir: string) {
    fs.mkdirSync(rootDir, { recursive: true });
    this.rootDir = fs.realpathSync(rootDir);
  }

  /**
   * Resolves a user-supplied relative path safely inside rootDir.
   * Rejects null bytes, directory traversal, and symlinks escaping rootDir.
   */
  resolveSafe(relPath = ''): string {
    if (relPath.includes('\0')) {
      throw new Error('Invalid path: null byte not allowed');
    }
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const candidate = path.resolve(this.rootDir, normalized);
    if (candidate !== this.rootDir && !candidate.startsWith(this.rootDir + path.sep)) {
      throw new Error('Access denied: path escapes workspace root');
    }

    // Check symlink resolution for existing path or nearest existing ancestor
    let probe = candidate;
    while (!fs.existsSync(probe) && probe !== this.rootDir) {
      probe = path.dirname(probe);
    }
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== this.rootDir && !realProbe.startsWith(this.rootDir + path.sep)) {
      throw new Error('Access denied: symlink escapes workspace root');
    }

    return candidate;
  }

  toRelative(absPath: string): string {
    const rel = path.relative(this.rootDir, absPath).replace(/\\/g, '/');
    return rel === '' ? '' : rel;
  }

  listDirectory(relPath = ''): WorkspaceEntry[] {
    const abs = this.resolveSafe(relPath);
    const stat = fs.statSync(abs);
    if (!stat.isDirectory()) {
      throw new Error('Target path is not a directory');
    }

    const entries = fs.readdirSync(abs, { withFileTypes: true });
    const result: WorkspaceEntry[] = [];

    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(abs, entry.name);
      let s: fs.Stats;
      try {
        s = fs.statSync(full);
      } catch {
        continue;
      }
      const rel = this.toRelative(full);
      if (s.isDirectory()) {
        result.push({
          name: entry.name,
          path: rel,
          kind: 'directory',
          mimeType: 'inode/directory',
          size: 0,
          mtime: s.mtime.toISOString()
        });
      } else {
        const meta = classifyFile(entry.name, full);
        result.push({
          name: entry.name,
          path: rel,
          kind: meta.kind,
          mimeType: meta.mimeType,
          size: s.size,
          mtime: s.mtime.toISOString(),
          language: meta.language
        });
      }
    }

    result.sort((a, b) => {
      if (a.kind === 'directory' && b.kind !== 'directory') return -1;
      if (a.kind !== 'directory' && b.kind === 'directory') return 1;
      return a.name.localeCompare(b.name);
    });

    return result;
  }

  statFile(relPath: string): WorkspaceEntry {
    const abs = this.resolveSafe(relPath);
    const s = fs.statSync(abs);
    const name = path.basename(abs);
    if (s.isDirectory()) {
      return {
        name,
        path: this.toRelative(abs),
        kind: 'directory',
        mimeType: 'inode/directory',
        size: 0,
        mtime: s.mtime.toISOString()
      };
    }
    const meta = classifyFile(name, abs);
    return {
      name,
      path: this.toRelative(abs),
      kind: meta.kind,
      mimeType: meta.mimeType,
      size: s.size,
      mtime: s.mtime.toISOString(),
      language: meta.language
    };
  }

  readTextFile(relPath: string, maxBytes = 2 * 1024 * 1024): { entry: WorkspaceEntry; content: string } {
    const abs = this.resolveSafe(relPath);
    const entry = this.statFile(relPath);
    if (entry.kind === 'directory') {
      throw new Error('Cannot read a directory as a file');
    }
    if (entry.size > maxBytes) {
      throw new Error(`File exceeds maximum readable size (${maxBytes} bytes)`);
    }
    const content = fs.readFileSync(abs, 'utf8');
    return { entry, content };
  }

  writeTextFile(relPath: string, content: string): WorkspaceEntry {
    const abs = this.resolveSafe(relPath);
    if (abs === this.rootDir) {
      throw new Error('Cannot overwrite workspace root');
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return this.statFile(relPath);
  }

  editTextFile(relPath: string, target: string, replacement: string): WorkspaceEntry {
    const { content } = this.readTextFile(relPath);
    if (!content.includes(target)) {
      throw new Error(`Target snippet not found in ${relPath}`);
    }
    const updated = content.replace(target, replacement);
    return this.writeTextFile(relPath, updated);
  }

  makeDirectory(relPath: string): WorkspaceEntry {
    const abs = this.resolveSafe(relPath);
    fs.mkdirSync(abs, { recursive: true });
    return this.statFile(relPath);
  }

  deletePath(relPath: string): void {
    const abs = this.resolveSafe(relPath);
    if (abs === this.rootDir) {
      throw new Error('Cannot delete workspace root');
    }
    fs.rmSync(abs, { recursive: true, force: false });
  }

  searchFiles(query: string, maxResults = 50): WorkspaceEntry[] {
    const q = query.trim().toLowerCase();
    const results: WorkspaceEntry[] = [];

    const walk = (dir: string) => {
      if (results.length >= maxResults) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        const rel = this.toRelative(full);
        if (entry.isDirectory()) {
          if (!q || rel.toLowerCase().includes(q)) {
            const s = fs.statSync(full);
            results.push({
              name: entry.name,
              path: rel,
              kind: 'directory',
              mimeType: 'inode/directory',
              size: 0,
              mtime: s.mtime.toISOString()
            });
          }
          walk(full);
        } else {
          if (!q || rel.toLowerCase().includes(q)) {
            const s = fs.statSync(full);
            const meta = classifyFile(entry.name, full);
            results.push({
              name: entry.name,
              path: rel,
              kind: meta.kind,
              mimeType: meta.mimeType,
              size: s.size,
              mtime: s.mtime.toISOString(),
              language: meta.language
            });
          }
        }
        if (results.length >= maxResults) return;
      }
    };

    walk(this.rootDir);
    return results;
  }

  openRangeStream(relPath: string, rangeHeader?: string): {
    stream: fs.ReadStream;
    statusCode: number;
    headers: Record<string, string | number>;
  } {
    const abs = this.resolveSafe(relPath);
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      throw new Error('Cannot stream a directory');
    }
    const meta = classifyFile(abs);
    const total = stat.size;

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
        if (start >= total || start > end || Number.isNaN(start) || Number.isNaN(end)) {
          throw Object.assign(new Error('Range Not Satisfiable'), { statusCode: 416, total });
        }
        const chunkSize = end - start + 1;
        return {
          stream: fs.createReadStream(abs, { start, end }),
          statusCode: 206,
          headers: {
            'Content-Type': meta.mimeType,
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': chunkSize
          }
        };
      }
    }

    return {
      stream: fs.createReadStream(abs),
      statusCode: 200,
      headers: {
        'Content-Type': meta.mimeType,
        'Accept-Ranges': 'bytes',
        'Content-Length': total
      }
    };
  }
}
