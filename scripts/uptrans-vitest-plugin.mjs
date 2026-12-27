import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function resolveUptransBin() {
  const candidates = [
    process.env.UPTRANS_BIN,
    path.join(os.homedir(), '.local', 'bin', 'uptrans'),
    'uptrans'
  ].filter(Boolean);
  for (const c of candidates) {
    if (!c.includes(path.sep)) return c;
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {}
  }
  return 'uptrans';
}

const UPTRANS_BIN = resolveUptransBin();
const UPTRANS_SIG = (() => {
  try {
    const st = fs.statSync(UPTRANS_BIN);
    return `${UPTRANS_BIN}:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return UPTRANS_BIN;
  }
})();
const CACHE_ROOT = path.join(os.tmpdir(), 'milo-uptrans-vitest-cache');
fs.mkdirSync(CACHE_ROOT, { recursive: true });

function compileUpFile(filePath, code) {
  const hash = crypto.createHash('sha1').update(UPTRANS_SIG).update('\0').update(filePath).update('\0').update(code).digest('hex');
  const outJs = path.join(CACHE_ROOT, `${hash}.js`);
  const outMap = `${outJs}.map`;
  if (!fs.existsSync(outJs)) {
    const tmpOut = path.join(CACHE_ROOT, `${hash}.${process.pid}.${Math.random().toString(16).slice(2)}.js`);
    try {
      execFileSync(UPTRANS_BIN, ['emit-js', filePath, '-o', tmpOut, '--sourcemap'], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      fs.renameSync(tmpOut, outJs);
      if (fs.existsSync(`${tmpOut}.map`)) {
        fs.renameSync(`${tmpOut}.map`, outMap);
      }
    } finally {
      fs.rmSync(tmpOut, { force: true });
      fs.rmSync(`${tmpOut}.map`, { force: true });
    }
  }
  const js = fs.readFileSync(outJs, 'utf8');
  const map = fs.existsSync(outMap) ? JSON.parse(fs.readFileSync(outMap, 'utf8')) : null;
  return { code: js, map };
}

export function uptransVitestPlugin() {
  return {
    name: 'milo-uptrans-vitest',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || (!source.startsWith('.') && !source.startsWith('/'))) return null;
      const cleanImporter = importer.split('?')[0];
      const baseDir = path.dirname(cleanImporter);
      const cleanSource = source.split('?')[0];
      const stripped = cleanSource.replace(/\.(js|mjs|ts|tsx)$/, '');
      const candidates = [
        path.resolve(baseDir, `${stripped}.up`),
        path.resolve(baseDir, `${stripped}.upx`),
        path.resolve(baseDir, stripped, 'index.up'),
        path.resolve(baseDir, stripped, 'index.upx')
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
      return null;
    },
    transform(code, id) {
      const cleanId = id.split('?')[0];
      if (!cleanId.endsWith('.up') && !cleanId.endsWith('.upx')) return null;
      return compileUpFile(cleanId, code);
    }
  };
}
