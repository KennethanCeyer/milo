import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type BackgroundJobStatus = 'running' | 'exited' | 'stopped';

export interface BackgroundJobRecord {
  id: string;
  label: string;
  command: string;
  cwd: string;
  pid: number;
  status: BackgroundJobStatus;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  signal: string | null;
  logPath: string;
}

export interface BackgroundJobInspection extends BackgroundJobRecord {
  alive: boolean;
  elapsedSec: number;
  logBytes: number;
  tail: string;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      process.kill(pid, signal);
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited
    }
  }
}

function readLogTail(logPath: string, tailLines: number, maxBytes = 16_384): { logBytes: number; tail: string } {
  if (!fs.existsSync(logPath)) return { logBytes: 0, tail: '' };
  const stat = fs.statSync(logPath);
  const logBytes = stat.size;
  if (logBytes === 0) return { logBytes: 0, tail: '' };

  const readSize = Math.min(logBytes, maxBytes);
  const offset = logBytes - readSize;
  const buf = Buffer.alloc(readSize);
  const fd = fs.openSync(logPath, 'r');
  try {
    fs.readSync(fd, buf, 0, readSize, offset);
  } finally {
    fs.closeSync(fd);
  }

  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  const clamped = Math.max(1, Math.min(tailLines, 300));
  const tail = lines.slice(-clamped).join('\n').trimEnd();
  return { logBytes, tail };
}

/**
 * Manages detached long-running background commands whose lifetime can span
 * hours or days independently of a single LLM turn or daemon restart.
 */
export class BackgroundJobManager {
  readonly jobsDir: string;

  constructor(jobsDir: string) {
    this.jobsDir = path.resolve(jobsDir);
    fs.mkdirSync(this.jobsDir, { recursive: true });
  }

  private jobDir(id: string): string {
    if (!/^job_[a-f0-9]{10}$/.test(id)) {
      throw new Error('Invalid background job id');
    }
    return path.join(this.jobsDir, id);
  }

  private metaPath(id: string): string {
    return path.join(this.jobDir(id), 'meta.json');
  }

  private writeMeta(record: BackgroundJobRecord): void {
    const target = this.metaPath(record.id);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  private readMeta(id: string): BackgroundJobRecord | null {
    const target = this.metaPath(id);
    if (!fs.existsSync(target)) return null;
    try {
      return JSON.parse(fs.readFileSync(target, 'utf8')) as BackgroundJobRecord;
    } catch {
      return null;
    }
  }

  startJob(params: {
    command: string;
    cwd: string;
    env: Record<string, string>;
    label?: string;
  }): BackgroundJobRecord {
    const command = params.command.trim();
    if (!command) throw new Error('Command cannot be empty');

    const id = `job_${crypto.randomBytes(5).toString('hex')}`;
    const dir = this.jobDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'output.log');
    const logFd = fs.openSync(logPath, 'a', 0o600);

    let child;
    try {
      child = spawn('/bin/sh', ['-c', command], {
        cwd: params.cwd,
        env: params.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', logFd, logFd]
      });
    } finally {
      fs.closeSync(logFd);
    }

    if (!child.pid) {
      throw new Error('Failed to start background job process');
    }

    const record: BackgroundJobRecord = {
      id,
      label: (params.label ?? '').trim() || command.slice(0, 60),
      command,
      cwd: params.cwd,
      pid: child.pid,
      status: 'running',
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitCode: null,
      signal: null,
      logPath
    };
    this.writeMeta(record);

    child.once('exit', (code, signal) => {
      const latest = this.readMeta(id);
      if (!latest || latest.status === 'stopped') return;
      latest.status = 'exited';
      latest.endedAt = new Date().toISOString();
      latest.exitCode = typeof code === 'number' ? code : null;
      latest.signal = signal ?? null;
      this.writeMeta(latest);
    });

    child.unref();
    return record;
  }

  inspectJob(id: string, tailLines = 80): BackgroundJobInspection | null {
    const record = this.readMeta(id);
    if (!record) return null;

    const alive = isProcessAlive(record.pid);
    if (record.status === 'running' && !alive) {
      record.status = 'exited';
      record.endedAt = record.endedAt ?? new Date().toISOString();
      this.writeMeta(record);
    }

    const endMs = record.endedAt ? Date.parse(record.endedAt) : Date.now();
    const startMs = Date.parse(record.startedAt);
    const elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0;
    const { logBytes, tail } = readLogTail(record.logPath, tailLines);

    return {
      ...record,
      alive,
      elapsedSec,
      logBytes,
      tail
    };
  }

  listJobs(): BackgroundJobInspection[] {
    if (!fs.existsSync(this.jobsDir)) return [];
    const results: BackgroundJobInspection[] = [];
    for (const entry of fs.readdirSync(this.jobsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^job_[a-f0-9]{10}$/.test(entry.name)) continue;
      const info = this.inspectJob(entry.name, 20);
      if (info) results.push(info);
    }
    return results.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async stopJob(id: string): Promise<BackgroundJobInspection | null> {
    const record = this.readMeta(id);
    if (!record) return null;

    if (isProcessAlive(record.pid)) {
      killProcessGroup(record.pid, 'SIGTERM');
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline && isProcessAlive(record.pid)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (isProcessAlive(record.pid)) {
        killProcessGroup(record.pid, 'SIGKILL');
      }
    }

    record.status = 'stopped';
    record.endedAt = new Date().toISOString();
    this.writeMeta(record);
    return this.inspectJob(id, 40);
  }
}
