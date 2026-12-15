import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface UpliftEdgeOptions {
  binPath: string;
  host: string;
  port: number;
  workers?: number;
  upstreamHost: string;
  upstreamPort: number;
  trustedProxySecret: string;
  staticDir?: string;
  fallbackStaticDir?: string;
  rateLimitPerMinute?: number;
}

export function resolveUpliftServerBinary(customPath?: string): string | null {
  const candidates = [
    customPath,
    process.env.AGY_UPLIFT_SERVER_BIN,
    path.resolve(process.cwd(), 'server/dist/milo-server'),
    path.resolve(process.cwd(), '../server/dist/milo-server'),
    '/opt/antigravity-remote/server/dist/milo-server'
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible candidate path
    }
  }
  return null;
}

export class UpliftEdgeProcess {
  private child: ChildProcess | null = null;
  private boundPort = 0;

  async start(opts: UpliftEdgeOptions): Promise<{ host: string; port: number; pid: number }> {
    if (this.child) {
      throw new Error('UpliftEdgeProcess is already running');
    }

    const args = [
      '--host',
      opts.host,
      '--port',
      String(opts.port),
      '--workers',
      String(opts.workers ?? 2),
      '--upstream-host',
      opts.upstreamHost,
      '--upstream-port',
      String(opts.upstreamPort),
      '--proxy-secret',
      opts.trustedProxySecret
    ];
    if (opts.staticDir) args.push('--static', opts.staticDir);
    if (opts.fallbackStaticDir) args.push('--fallback-static', opts.fallbackStaticDir);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGY_RATE_LIMIT_PER_MIN: String(opts.rateLimitPerMinute ?? 300)
    };

    const child = spawn(opts.binPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.child = child;

    return await new Promise<{ host: string; port: number; pid: number }>((resolve, reject) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGTERM');
        reject(new Error(`Timed out waiting for uplift server startup. stderr=${stderrBuf}`));
      }, 10_000);
      timer.unref();

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.child = null;
        reject(err);
      };

      child.once('error', fail);
      child.once('exit', (code, signal) => {
        if (!settled) {
          fail(new Error(`uplift server exited before ready (code=${code}, signal=${signal}): ${stderrBuf}`));
        }
        this.child = null;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const msg = JSON.parse(trimmed) as { port?: number; host?: string; msg?: string };
            if (typeof msg.port === 'number' && msg.port > 0 && !settled) {
              settled = true;
              clearTimeout(timer);
              this.boundPort = msg.port;
              resolve({ host: msg.host ?? opts.host, port: msg.port, pid: child.pid ?? 0 });
              return;
            }
          } catch {
            // ignore non-JSON stdout line
          }
        }
      });
    });
  }

  getPort(): number {
    return this.boundPort;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      killTimer.unref();

      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }
}
