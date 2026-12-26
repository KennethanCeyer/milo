import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyFile, WorkspaceManager } from '../src/files/workspace.js';
import { ktexToPng } from '../src/files/ktex.js';

describe('WorkspaceManager sandbox & file operations', () => {
  it('lists, reads, writes, edits, searches, streams ranges, and blocks traversal/symlinks', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-test-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-outside-'));
    try {
      const ws = new WorkspaceManager(tmp);
      ws.makeDirectory('src');
      ws.writeTextFile('src/hello.ts', 'export const msg = "hello";\n');
      ws.writeTextFile('media/clip.bin', '0123456789abcdef');
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(tmp, 'escape.txt'));

      expect(classifyFile('app.tsx').kind).toBe('code');
      expect(classifyFile('modinfo.lua')).toEqual({ kind: 'code', mimeType: 'text/x-lua; charset=utf-8', language: 'lua' });
      expect(classifyFile('main.up')).toEqual({ kind: 'code', mimeType: 'text/x-up; charset=utf-8', language: 'up' });
      expect(classifyFile('out.ll')).toEqual({ kind: 'code', mimeType: 'text/x-llvm; charset=utf-8', language: 'llvm' });
      expect(classifyFile('strings.po').kind).toBe('code');
      expect(classifyFile('shader.wgsl').kind).toBe('code');
      expect(classifyFile('build.ps1').language).toBe('powershell');
      expect(classifyFile('.luacheckrc').language).toBe('lua');
      expect(classifyFile('modicon.tex')).toEqual({ kind: 'image', mimeType: 'image/png', language: undefined });
      expect(classifyFile('Dockerfile').language).toBe('dockerfile');
      expect(classifyFile('Makefile').language).toBe('shell');
      expect(classifyFile('LICENSE').language).toBe('text');
      expect(classifyFile('photo.png').kind).toBe('image');
      expect(classifyFile('sound.wav').kind).toBe('audio');
      expect(classifyFile('movie.mp4').kind).toBe('video');
      expect(classifyFile('unknown.xyz').kind).toBe('binary');

      // Automatic UTF-8 text detection for unregistered extensions vs real binaries
      ws.writeTextFile('custom.myext', 'plain text config = true\n');
      expect(ws.statFile('custom.myext').kind).toBe('code');
      fs.writeFileSync(path.join(tmp, 'raw.myext'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
      expect(ws.statFile('raw.myext').kind).toBe('binary');

      // KTEX -> PNG decoder tests (DXT1, DXT3, DXT5, RGBA8888, RGB888, invalid)
      const makeKtex = (pixelFormat: number, w: number, h: number, payload: Buffer) => {
        const hdr = Buffer.alloc(18);
        hdr.write('KTEX', 0, 'ascii');
        const spec = (pixelFormat << 4) | (1 << 9) | (1 << 13);
        hdr.writeUInt32LE(spec >>> 0, 4);
        hdr.writeUInt16LE(w, 8);
        hdr.writeUInt16LE(h, 10);
        hdr.writeUInt16LE(0, 12);
        hdr.writeUInt32LE(payload.length, 14);
        return Buffer.concat([hdr, payload]);
      };
      const pngSig = Buffer.from([137, 80, 78, 71]);
      expect(ktexToPng(makeKtex(0, 4, 4, Buffer.from([0x1f, 0xf8, 0x00, 0x00, 0xe4, 0xe4, 0xe4, 0xe4]))).subarray(0, 4)).toEqual(pngSig);
      expect(ktexToPng(makeKtex(0, 4, 4, Buffer.from([0x00, 0x00, 0xff, 0xff, 0xe4, 0xe4, 0xe4, 0xe4]))).subarray(0, 4)).toEqual(pngSig);
      expect(ktexToPng(makeKtex(1, 4, 4, Buffer.alloc(16, 0xaa))).subarray(0, 4)).toEqual(pngSig);
      expect(ktexToPng(makeKtex(2, 4, 4, Buffer.from([0xff, 0x00, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0x1f, 0xf8, 0x00, 0x00, 0, 0, 0, 0]))).subarray(0, 4)).toEqual(pngSig);
      expect(ktexToPng(makeKtex(2, 4, 4, Buffer.from([0x10, 0xf0, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0x1f, 0xf8, 0x00, 0x00, 0, 0, 0, 0]))).subarray(0, 4)).toEqual(pngSig);
      expect(ktexToPng(makeKtex(4, 2, 2, Buffer.alloc(16, 255))).subarray(0, 4)).toEqual(pngSig);
      expect(ktexToPng(makeKtex(5, 2, 2, Buffer.alloc(12, 128))).subarray(0, 4)).toEqual(pngSig);
      expect(() => ktexToPng(Buffer.from('NOPE'))).toThrow(/Invalid KTEX/);
      expect(() => ktexToPng(makeKtex(9, 2, 2, Buffer.alloc(16)))).toThrow(/Unsupported KTEX/);

      const rootList = ws.listDirectory('');
      expect(rootList.some((e) => e.name === 'src' && e.kind === 'directory')).toBe(true);
      expect(rootList.some((e) => e.name === 'media' && e.kind === 'directory')).toBe(true);

      const { content } = ws.readTextFile('src/hello.ts');
      expect(content).toContain('hello');

      ws.editTextFile('src/hello.ts', 'hello', 'world');
      expect(ws.readTextFile('src/hello.ts').content).toContain('world');
      expect(() => ws.editTextFile('src/hello.ts', 'missing', 'x')).toThrow(/not found/);

      const found = ws.searchFiles('hello');
      expect(found.map((f) => f.path)).toContain('src/hello.ts');

      // Workspace-internal absolute paths normalize safely without duplicating rootDir
      expect(ws.resolveSafe(ws.rootDir)).toBe(ws.rootDir);
      expect(ws.resolveSafe(path.join(ws.rootDir, 'src', 'hello.ts'))).toBe(path.join(ws.rootDir, 'src', 'hello.ts'));
      expect(ws.resolveSafe(path.join(ws.rootDir, 'src', '..', 'src', 'hello.ts'))).toBe(path.join(ws.rootDir, 'src', 'hello.ts'));
      expect(ws.resolveSafe('/src/hello.ts')).toBe(path.join(ws.rootDir, 'src', 'hello.ts'));

      // Path traversal & symlink escapes MUST be rejected (relative and absolute)
      expect(() => ws.resolveSafe('../etc/passwd')).toThrow(/Access denied/);
      expect(() => ws.resolveSafe(`${ws.rootDir}/../../etc/passwd`)).toThrow(/Access denied/);
      // Leading-slash paths outside rootDir remain strictly confined inside workspace root
      expect(ws.resolveSafe('/etc/passwd')).toBe(path.join(ws.rootDir, 'etc', 'passwd'));
      expect(() => ws.resolveSafe('src/\0bad')).toThrow(/null byte/);
      expect(() => ws.readTextFile('escape.txt')).toThrow(/symlink escapes/);
      expect(() => ws.resolveSafe(path.join(ws.rootDir, 'escape.txt'))).toThrow(/symlink escapes/);
      expect(() => ws.readTextFile('src')).toThrow(/Cannot read a directory/);
      expect(() => ws.writeTextFile('', 'x')).toThrow(/Cannot overwrite/);
      expect(() => ws.deletePath('')).toThrow(/Cannot delete workspace root/);
      expect(() => ws.listDirectory('src/hello.ts')).toThrow(/not a directory/);

      // Range streaming (206 Partial Content + 200 full + 416 out of bounds)
      const partial = ws.openRangeStream('media/clip.bin', 'bytes=4-7');
      expect(partial.statusCode).toBe(206);
      expect(partial.headers['Content-Range']).toBe('bytes 4-7/16');
      const chunks: Buffer[] = [];
      for await (const c of partial.stream) chunks.push(Buffer.from(c));
      expect(Buffer.concat(chunks).toString('utf8')).toBe('4567');

      const full = ws.openRangeStream('media/clip.bin');
      expect(full.statusCode).toBe(200);
      await new Promise<void>((resolve) => {
        full.stream.on('close', resolve);
        full.stream.destroy();
      });

      expect(() => ws.openRangeStream('media/clip.bin', 'bytes=99-100')).toThrow(/Range Not Satisfiable/);
      expect(() => ws.openRangeStream('src')).toThrow(/Cannot stream a directory/);

      ws.deletePath('media/clip.bin');
      expect(() => ws.statFile('media/clip.bin')).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
