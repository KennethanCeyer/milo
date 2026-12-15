import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { saveAttachments } from './files/attachments.js';
import { ModelCatalog } from './agent/catalog.js';
import { normalizeFingerprint, type RuntimeKeyVault } from './crypto/vault.js';
import type { DaemonDatabase } from './db/database.js';
import type { WorkspaceManager } from './files/workspace.js';
import { ktexToPng } from './files/ktex.js';
import type { QueueManager, DaemonStreamEvent } from './queue/manager.js';
import { McpHandler, type JsonRpcRequest } from './mcp/handler.js';

export interface DaemonServerOptions {
  db: DaemonDatabase;
  vault: RuntimeKeyVault;
  workspace: WorkspaceManager;
  queue: QueueManager;
  push?: import('./push.js').CompletionPush;
  /** Direct mTLS mode (when not behind Nginx mTLS proxy) */
  tls?: {
    key: Buffer | string;
    cert: Buffer | string;
    ca: Buffer | string;
  };
  /** Trusted local reverse-proxy mode (e.g. Nginx mTLS -> 127.0.0.1 / Unix socket) */
  trustedProxySecret?: string;
  /** Optional static directory containing built mobile app */
  staticDir?: string;
  /** Optional read-only fallback static directory used automatically if primary staticDir is damaged */
  fallbackStaticDir?: string;
  /** Rate limit requests per minute per client */
  rateLimitPerMinute?: number;
}

export interface AuthContext {
  fingerprint: string;
  clientCn: string;
  unlockKey?: string;
}

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request payload too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class DaemonServer {
  private opts: DaemonServerOptions;
  private mcp: McpHandler;
  private catalog = new ModelCatalog();
  private server: http.Server | https.Server;
  private sseClients = new Set<http.ServerResponse>();
  private rateBuckets = new Map<string, { count: number; resetAt: number }>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private startedAt = new Date().toISOString();

  constructor(opts: DaemonServerOptions) {
    this.opts = opts;
    this.mcp = new McpHandler({
      queue: opts.queue,
      workspace: opts.workspace,
      vault: opts.vault
    });

    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      void this.handleRequest(req, res);
    };

    if (opts.tls) {
      this.server = https.createServer(
        {
          key: opts.tls.key,
          cert: opts.tls.cert,
          ca: opts.tls.ca,
          requestCert: true,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.3'
        },
        handler
      );
    } else {
      this.server = http.createServer(handler);
    }

    this.opts.queue.on('stream', this.onStreamEvent);
  }

  private onStreamEvent = (ev: DaemonStreamEvent): void => {
    const frame = `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`;
    for (const res of this.sseClients) {
      if (!res.writableEnded) {
        res.write(frame);
      }
    }
  };

  async listen(port: number, host = '127.0.0.1'): Promise<{ port: number; host: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });

    this.heartbeatTimer = setInterval(() => {
      for (const res of this.sseClients) {
        if (!res.writableEnded) {
          res.write(': heartbeat\n\n');
        }
      }
    }, 20_000);
    this.heartbeatTimer.unref();

    const addr = this.server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    return { port: boundPort, host };
  }

  async close(): Promise<void> {
    this.opts.queue.off('stream', this.onStreamEvent);
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const res of this.sseClients) {
      if (!res.writableEnded) {
        res.end();
      }
    }
    this.sseClients.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private authenticate(req: http.IncomingMessage): AuthContext | null {
    const unlockHeader = req.headers['x-client-unlock-key'];
    const unlockKey = typeof unlockHeader === 'string' && unlockHeader.trim() ? unlockHeader.trim() : undefined;

    // Mode 1: Direct TLS 1.3 mTLS socket
    const tlsSocket = req.socket as Partial<TLSSocket>;
    if (tlsSocket.encrypted && typeof tlsSocket.getPeerCertificate === 'function') {
      if (!tlsSocket.authorized) return null;
      const peer = tlsSocket.getPeerCertificate(false);
      if (!peer || !peer.fingerprint256) return null;
      const fp = normalizeFingerprint(peer.fingerprint256);
      if (!this.opts.vault.isAuthorizedClient(fp)) return null;
      const cn =
        typeof peer.subject?.CN === 'string'
          ? peer.subject.CN
          : this.opts.vault.getClientLabel(fp) ?? 'client';
      return { fingerprint: fp, clientCn: cn, unlockKey };
    }

    // Mode 2: Trusted local reverse proxy (Nginx mTLS terminator)
    if (this.opts.trustedProxySecret) {
      const secretHeader = req.headers['x-proxy-secret'];
      const verifyHeader = req.headers['x-client-cert-verify'];
      const pemHeader = req.headers['x-client-cert-pem'];
      const fpHeader = req.headers['x-client-cert-fingerprint'];
      if (
        typeof secretHeader !== 'string' ||
        !safeEqual(secretHeader, this.opts.trustedProxySecret) ||
        verifyHeader !== 'SUCCESS'
      ) {
        return null;
      }
      try {
        let fp: string;
        let cnFromCert: string | null = null;
        if (typeof pemHeader === 'string' && pemHeader.trim()) {
          const pem = decodeURIComponent(pemHeader);
          const x509 = new crypto.X509Certificate(pem);
          fp = normalizeFingerprint(x509.fingerprint256);
          const cnMatch = /CN=([^\n,/]+)/.exec(x509.subject);
          if (cnMatch) cnFromCert = cnMatch[1].trim();
        } else if (typeof fpHeader === 'string') {
          fp = normalizeFingerprint(fpHeader);
        } else {
          return null;
        }
        if (!this.opts.vault.isAuthorizedClient(fp)) return null;
        const cnHeader = req.headers['x-client-cert-cn'];
        const cn =
          cnFromCert ||
          (typeof cnHeader === 'string' && cnHeader.trim() ? cnHeader.trim() : null) ||
          this.opts.vault.getClientLabel(fp) ||
          'client';
        return { fingerprint: fp, clientCn: cn, unlockKey };
      } catch {
        return null;
      }
    }

    return null;
  }

  private checkRateLimit(fingerprint: string): boolean {
    const limit = this.opts.rateLimitPerMinute ?? 300;
    const now = Date.now();
    const bucket = this.rateBuckets.get(fingerprint);
    if (!bucket || now >= bucket.resetAt) {
      this.rateBuckets.set(fingerprint, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= limit;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    setSecurityHeaders(res);
    const url = new URL(req.url ?? '/', 'https://localhost');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    // Internal loopback health check (for zero-downtime blue-green reload and self-heal watchdog)
    if (pathname === '/internal/health' && method === 'GET') {
      const remoteAddr = req.socket.remoteAddress ?? '';
      if (remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1') {
        const dbOk = this.opts.db.ping();
        const staticConfigured = Boolean(this.opts.staticDir || this.opts.fallbackStaticDir);
        const primaryStaticOk = Boolean(this.opts.staticDir && fs.existsSync(path.join(this.opts.staticDir, 'index.html')));
        const fallbackStaticOk = Boolean(this.opts.fallbackStaticDir && fs.existsSync(path.join(this.opts.fallbackStaticDir, 'index.html')));
        const staticOk = !staticConfigured || primaryStaticOk || fallbackStaticOk;
        const mem = process.memoryUsage();
        const healthy = dbOk && staticOk;
        sendJson(res, healthy ? 200 : 503, {
          status: healthy ? 'ok' : 'degraded',
          startedAt: this.startedAt,
          uptimeSec: Math.round(process.uptime()),
          dbOk,
          staticOk,
          usingFallbackStatic: staticConfigured && !primaryStaticOk && fallbackStaticOk,
          activeTasks: this.opts.queue.getActiveTaskIds().length,
          rssMb: Math.round(mem.rss / (1024 * 1024)),
          heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024))
        });
        return;
      }
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    // Strict mTLS client certificate authentication on ALL other routes
    const auth = this.authenticate(req);
    if (!auth) {
      sendJson(res, 403, { error: 'Authorized client certificate required' });
      return;
    }

    if (!this.checkRateLimit(auth.fingerprint)) {
      sendJson(res, 429, { error: 'Rate limit exceeded' });
      return;
    }

    try {
      // MCP Streamable HTTP endpoint
      if (pathname === '/mcp' && method === 'POST') {
        const body = (await readJsonBody(req)) as unknown as JsonRpcRequest;
        const response = await this.mcp.handle(body, auth);
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'mcp', body.method);
        if (response === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, response);
        return;
      }

      if (pathname === '/api/push') {
        const { push } = this.opts;
        res.setHeader('Cache-Control', 'private, no-store');
        if (!push) return sendJson(res, 503, { error: 'Push is unavailable on this server.' });
        if (method === 'PUT') {
          const body = await readJsonBody(req, 8192);
          push.subscribe(auth.fingerprint, body.subscription);
        } else if (method === 'DELETE') {
          push.unsubscribe(auth.fingerprint);
        } else if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
        return sendJson(res, 200, push.info(auth.fingerprint));
      }

      // Status & Vault routes
      if (pathname === '/api/models' && method === 'GET') {
        res.setHeader('Cache-Control', 'private, no-store');
        sendJson(res, 200, await this.catalog.read(this.opts.vault, this.opts.queue, auth.fingerprint,
          auth.unlockKey, url.searchParams.get('refresh') === '1'));
        return;
      }

      if (pathname === '/api/status' && method === 'GET') {
        sendJson(res, 200, {
          status: 'ok',
          startedAt: this.startedAt,
          client: { cn: auth.clientCn, fingerprint: auth.fingerprint },
          vault: this.opts.vault.getStatus(),
          activeTaskId: this.opts.queue.getActiveTaskId(),
          activeTaskIds: this.opts.queue.getActiveTaskIds(),
          clients: this.opts.vault.listClients()
        });
        return;
      }

      if (pathname === '/api/vault/unlock' && method === 'POST') {
        if (!auth.unlockKey) {
          sendJson(res, 400, { error: 'X-Client-Unlock-Key header required' });
          return;
        }
        this.opts.vault.unlock(auth.fingerprint, auth.unlockKey);
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'vault_unlock', 'unlocked');
        this.opts.queue.triggerWorker();
        sendJson(res, 200, { vault: this.opts.vault.getStatus() });
        return;
      }

      if (pathname === '/api/vault/lock' && method === 'POST') {
        this.opts.vault.lock();
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'vault_lock', 'locked');
        sendJson(res, 200, { vault: this.opts.vault.getStatus() });
        return;
      }

      // Real-time SSE stream
      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Content-Encoding': 'none',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.flushHeaders?.();
        this.sseClients.add(res);
        const snapshot = {
          projects: this.opts.db.listProjects(),
          sessions: this.opts.db.listSessions(),
          tasks: this.opts.queue.listTasks(100),
          vault: this.opts.vault.getStatus(),
          activeTaskId: this.opts.queue.getActiveTaskId(),
          activeTaskIds: this.opts.queue.getActiveTaskIds()
        };
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
        const keepAlive = setInterval(() => {
          if (!res.writableEnded) {
            res.write(': ping\n\n');
          }
        }, 15_000);
        keepAlive.unref();
        req.on('close', () => {
          clearInterval(keepAlive);
          this.sseClients.delete(res);
        });
        return;
      }

      // Projects API
      if (pathname === '/api/projects' && method === 'GET') {
        sendJson(res, 200, { projects: this.opts.db.listProjects() });
        return;
      }

      if (pathname === '/api/projects' && method === 'POST') {
        const body = await readJsonBody(req);
        const dirRel = String(body.directory ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (body.createIfMissing) {
          this.opts.workspace.makeDirectory(dirRel);
        } else {
          const entry = this.opts.workspace.statFile(dirRel);
          if (entry.kind !== 'directory') {
            sendJson(res, 400, { error: 'Project path must be a directory' });
            return;
          }
        }
        const project = this.opts.db.createProject({
          name: String(body.name ?? ''),
          directory: dirRel
        });
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'project_create', `${project.id}:${project.directory}`);
        this.opts.queue.notifySessionsChanged();
        sendJson(res, 201, { project });
        return;
      }

      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
      if (projectMatch && method === 'DELETE') {
        const projectId = decodeURIComponent(projectMatch[1]);
        const deleted = this.opts.db.deleteProject(projectId);
        if (!deleted) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        this.opts.queue.notifySessionsChanged();
        sendJson(res, 200, { deleted: projectId });
        return;
      }

      // Sessions API
      if (pathname === '/api/sessions' && method === 'GET') {
        sendJson(res, 200, {
          projects: this.opts.db.listProjects(),
          sessions: this.opts.db.listSessions()
        });
        return;
      }

      if (pathname === '/api/sessions' && method === 'POST') {
        const body = await readJsonBody(req);
        const projectId = String(body.projectId ?? '').trim();
        if (!projectId) {
          sendJson(res, 400, { error: 'projectId is required' });
          return;
        }
        const session = this.opts.db.createSession({
          projectId,
          title: typeof body.title === 'string' ? body.title : undefined
        });
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'session_create', `${session.id}:${projectId}`);
        this.opts.queue.notifySessionsChanged();
        sendJson(res, 201, { session });
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = this.opts.db.renameSession(sessionId, String(body.title ?? ''));
          if (!updated) {
            sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          this.opts.queue.notifySessionsChanged();
          sendJson(res, 200, { session: updated });
          return;
        }
        if (method === 'DELETE') {
          const deleted = this.opts.db.deleteSession(sessionId);
          if (!deleted) {
            sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          this.opts.queue.notifySessionsChanged();
          sendJson(res, 200, { deleted: sessionId });
          return;
        }
      }

      // Queue API
      if (pathname === '/api/queue' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? '100');
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        sendJson(res, 200, {
          tasks: this.opts.queue.listTasks(Number.isFinite(limit) ? limit : 100, sessionId),
          activeTaskId: this.opts.queue.getActiveTaskId(),
          activeTaskIds: this.opts.queue.getActiveTaskIds(),
          vault: this.opts.vault.getStatus()
        });
        return;
      }

      if (pathname === '/api/queue' && method === 'POST') {
        const body = await readJsonBody(req, 15 * 1024 * 1024);
        if (typeof body.model === 'string') this.catalog.validate(body.model.trim(), body.effort);
        const locked = !this.opts.vault.isUnlocked();
        if (locked) {
          if (!auth.unlockKey) {
            sendJson(res, 403, { error: 'Vault locked: X-Client-Unlock-Key required to decrypt API key' });
            return;
          }
          this.opts.vault.unlock(auth.fingerprint, auth.unlockKey);
        }
        let batch: ReturnType<typeof saveAttachments> | undefined;
        let task;
        try {
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() || undefined : undefined;
          if (body.attachments !== undefined) {
            const session = sessionId && this.opts.db.getSession(sessionId);
            if (!session) throw new Error('Attachments require a session.');
            batch = saveAttachments(this.opts.workspace, session.projectDirectory, body.attachments);
          }
          task = this.opts.queue.enqueue({
            prompt: String(body.prompt ?? ''),
            clientCn: auth.clientCn,
            sessionId,
            notifyFingerprint: auth.fingerprint,
            liveSearch: body.liveSearch === true,
            attachments: batch?.attachments,
            model: typeof body.model === 'string' ? body.model : undefined,
            effort: typeof body.effort === 'string' ? body.effort : undefined,
            thinkingBudget: typeof body.thinkingBudget === 'number' ? body.thinkingBudget : undefined
          });
        } catch (error) {
          if (locked) this.opts.vault.lock();
          batch?.discard();
          throw error;
        }
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'queue_enqueue', task.id);
        sendJson(res, 201, { task });
        return;
      }

      if (pathname === '/api/queue/reorder' && method === 'PATCH') {
        const body = await readJsonBody(req);
        const orderedIds = Array.isArray(body.orderedIds) ? body.orderedIds.map(String) : [];
        const tasks = this.opts.queue.reorder(orderedIds);
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'queue_reorder', orderedIds.join(','));
        sendJson(res, 200, { tasks });
        return;
      }

      const taskMatch = /^\/api\/queue\/([^/]+)$/.exec(pathname);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        if (method === 'GET') {
          const detail = this.opts.queue.getTaskDetail(taskId);
          if (!detail) {
            sendJson(res, 404, { error: 'Task not found' });
            return;
          }
          sendJson(res, 200, { task: detail });
          return;
        }
        if (method === 'DELETE') {
          if (url.searchParams.has('cancelOnly') && this.opts.db.getTask(taskId)?.status !== 'running') {
            sendJson(res, 409, { error: 'Task is no longer running' });
            return;
          }
          const result = this.opts.queue.deleteOrCancel(taskId);
          this.opts.db.logAudit(auth.fingerprint, auth.clientCn, `queue_${result.action}`, taskId);
          sendJson(res, 200, result);
          return;
        }
      }

      const steerMatch = /^\/api\/queue\/([^/]+)\/steer$/.exec(pathname);
      if (steerMatch && method === 'POST') {
        const taskId = decodeURIComponent(steerMatch[1]);
        const body = await readJsonBody(req);
        const steering = this.opts.queue.steer(taskId, String(body.message ?? ''));
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'queue_steer', taskId);
        sendJson(res, 201, { steering });
        return;
      }

      // Workspace File Explorer API
      if (pathname === '/api/files' && method === 'GET') {
        const relPath = url.searchParams.get('path') ?? '';
        const query = url.searchParams.get('q');
        const entries = query
          ? this.opts.workspace.searchFiles(query)
          : this.opts.workspace.listDirectory(relPath);
        sendJson(res, 200, { path: relPath, entries });
        return;
      }

      if (pathname === '/api/files/stat' && method === 'GET') {
        const relPath = url.searchParams.get('path') ?? '';
        const entry = this.opts.workspace.statFile(relPath);
        sendJson(res, 200, { entry });
        return;
      }

      if (pathname === '/api/files/content' && method === 'GET') {
        const relPath = url.searchParams.get('path') ?? '';
        const rawMode = url.searchParams.get('raw') === '1';
        const entry = this.opts.workspace.statFile(relPath);

        if (rawMode || entry.kind === 'image' || entry.kind === 'audio' || entry.kind === 'video' || entry.kind === 'binary') {
          if (relPath.toLowerCase().endsWith('.tex')) {
            const abs = this.opts.workspace.resolveSafe(relPath);
            const png = ktexToPng(fs.readFileSync(abs));
            res.writeHead(200, {
              'Content-Type': 'image/png',
              'Content-Length': String(png.length),
              'Cache-Control': 'private, max-age=60'
            });
            res.end(png);
            return;
          }
          const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
          const { stream, statusCode, headers } = this.opts.workspace.openRangeStream(relPath, rangeHeader);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
          res.writeHead(statusCode, headers);
          stream.pipe(res);
          return;
        }

        const data = this.opts.workspace.readTextFile(relPath);
        sendJson(res, 200, data);
        return;
      }

      if (pathname === '/api/files/content' && method === 'PUT') {
        const body = await readJsonBody(req);
        const relPath = String(body.path ?? '');
        const content = String(body.content ?? '');
        const entry = this.opts.workspace.writeTextFile(relPath, content);
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'file_write', entry.path);
        sendJson(res, 200, { entry });
        return;
      }

      if (pathname === '/api/files/mkdir' && method === 'POST') {
        const body = await readJsonBody(req);
        const entry = this.opts.workspace.makeDirectory(String(body.path ?? ''));
        sendJson(res, 201, { entry });
        return;
      }

      if (pathname === '/api/files' && method === 'DELETE') {
        const relPath = url.searchParams.get('path') ?? '';
        this.opts.workspace.deletePath(relPath);
        this.opts.db.logAudit(auth.fingerprint, auth.clientCn, 'file_delete', relPath);
        sendJson(res, 200, { deleted: relPath });
        return;
      }

      if (pathname === '/api/audit' && method === 'GET') {
        sendJson(res, 200, { logs: this.opts.db.getAuditLogs(50) });
        return;
      }

      // Static Mobile App Serving (behind mTLS!)
      if ((this.opts.staticDir || this.opts.fallbackStaticDir) && method === 'GET' && !pathname.startsWith('/api/')) {
        const served = this.tryServeStatic(pathname, req, res);
        if (served) return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string; total?: number };
      if (e.statusCode === 416 && typeof e.total === 'number') {
        res.writeHead(416, { 'Content-Range': `bytes */${e.total}` });
        res.end();
        return;
      }
      if (e.code === 'ENOENT') {
        sendJson(res, 404, { error: 'File or path not found' });
        return;
      }
      const status =
        e.statusCode ??
        (e.message.includes('Access denied') || e.message.includes('decryption failed') || e.message.includes('not authorized')
          ? 403
          : e.message.includes('not found')
            ? 404
            : 400);
      sendJson(res, status, { error: e.message });
    }
  }

  private tryServeStaticFromRoot(staticDir: string, pathname: string, req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const staticRoot = path.resolve(staticDir);
    if (!fs.existsSync(staticRoot)) return false;

    const clean = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    let target = path.resolve(staticRoot, clean);
    if (!target.startsWith(staticRoot)) return false;

    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      target = path.join(staticRoot, 'index.html');
      if (!fs.existsSync(target)) return false;
    }

    const ext = path.extname(target).toLowerCase();
    const stat = fs.statSync(target);
    const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
    const cacheControl =
      ext === '.html' || pathname === '/milo-push.js' || ext === '.webmanifest'
        ? 'no-cache'
        : 'public, max-age=31536000, immutable';

    const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}`)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControl
      });
      res.end();
      return true;
    }

    const content = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
      'Content-Length': content.length,
      ETag: etag,
      'Cache-Control': cacheControl
    });
    res.end(content);
    return true;
  }

  private tryServeStatic(pathname: string, req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (this.opts.staticDir && this.tryServeStaticFromRoot(this.opts.staticDir, pathname, req, res)) {
      return true;
    }
    if (this.opts.fallbackStaticDir && this.tryServeStaticFromRoot(this.opts.fallbackStaticDir, pathname, req, res)) {
      return true;
    }
    return false;
  }
}
