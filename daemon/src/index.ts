import fs from 'node:fs';
import path from 'node:path';
import { RuntimeKeyVault } from './crypto/vault.js';
import { DaemonDatabase } from './db/database.js';
import { WorkspaceManager } from './files/workspace.js';
import { AgentRunner } from './agent/runner.js';
import { BackgroundJobManager } from './agent/jobs.js';
import { CompletionPush } from './push.js';
import { QueueManager } from './queue/manager.js';
import { DaemonServer } from './server.js';
import { UpliftEdgeProcess, resolveUpliftServerBinary } from './uplift-edge.js';

async function main(): Promise<void> {
  const dataDir = process.env.AGY_DATA_DIR ?? '/var/lib/agy-daemon';
  const vaultPath = process.env.AGY_VAULT_PATH ?? path.join(dataDir, 'vault.json');
  const dbPath = process.env.AGY_DB_PATH ?? path.join(dataDir, 'daemon.sqlite');
  const workspaceDir = process.env.AGY_WORKSPACE_DIR ?? path.join(dataDir, 'workspace');
  const staticDir = process.env.AGY_STATIC_DIR ?? path.join(dataDir, 'mobile-dist');
  const fallbackStaticDir = process.env.AGY_FALLBACK_STATIC_DIR ?? '/opt/antigravity-remote/mobile-good';
  const jobsDir = process.env.AGY_JOBS_DIR ?? path.join(dataDir, 'jobs');
  const host = process.env.AGY_HOST ?? '127.0.0.1';
  const port = Number(process.env.AGY_PORT ?? '8443');
  const defaultModel = process.env.AGY_DEFAULT_MODEL ?? 'gemini-4-neon';
  const autoLockOnDrain = process.env.AGY_AUTO_LOCK_ON_DRAIN !== 'false';
  const maxConcurrentSessions = Number(process.env.AGY_MAX_CONCURRENT_SESSIONS ?? '3');

  const vault = RuntimeKeyVault.fromFile(vaultPath);
  const db = new DaemonDatabase(dbPath);
  const workspace = new WorkspaceManager(workspaceDir);
  const jobs = new BackgroundJobManager(jobsDir);
  const runner = new AgentRunner({ workspace, jobs });
  const queue = new QueueManager({
    db,
    vault,
    runner,
    defaultModel,
    autoLockOnDrain,
    maxConcurrentSessions: Number.isFinite(maxConcurrentSessions) && maxConcurrentSessions > 0 ? maxConcurrentSessions : 3
  });

  const trustedProxySecret = process.env.AGY_TRUSTED_PROXY_SECRET;
  let tls: { key: Buffer; cert: Buffer; ca: Buffer } | undefined;

  if (!trustedProxySecret) {
    const certDir = process.env.AGY_CERT_DIR ?? path.join(dataDir, 'certs');
    tls = {
      key: fs.readFileSync(path.join(certDir, 'server.key')),
      cert: fs.readFileSync(path.join(certDir, 'server.crt')),
      ca: fs.readFileSync(path.join(certDir, 'ca.crt'))
    };
  }

  let push: CompletionPush | undefined;
  try {
    push = new CompletionPush(db, vault, dataDir, process.env.AGY_VAPID_SUBJECT);
    queue.on('settled', (taskId, status) => push?.notify(taskId, status));
  } catch { console.warn('Web Push unavailable. Check certificate and VAPID configuration.'); }

  const resolvedStaticDir = fs.existsSync(staticDir) ? staticDir : undefined;
  const resolvedFallbackDir = fs.existsSync(fallbackStaticDir) ? fallbackStaticDir : undefined;

  const server = new DaemonServer({
    push,
    db,
    vault,
    workspace,
    queue,
    tls,
    trustedProxySecret,
    staticDir: resolvedStaticDir,
    fallbackStaticDir: resolvedFallbackDir
  });

  const upliftDisabled = process.env.AGY_UPLIFT_DISABLED === 'true';
  const upliftBin = !tls && trustedProxySecret && !upliftDisabled ? resolveUpliftServerBinary() : null;
  let upliftEdge: UpliftEdgeProcess | null = null;

  let bound: { host: string; port: number };
  if (upliftBin && trustedProxySecret) {
    const upstreamPort = Number(process.env.AGY_UPSTREAM_PORT ?? String(port + 100));
    const workers = Number(process.env.AGY_WORKERS ?? '2');
    const backendBound = await server.listen(upstreamPort, '127.0.0.1');
    upliftEdge = new UpliftEdgeProcess();
    const edgeBound = await upliftEdge.start({
      binPath: upliftBin,
      host,
      port,
      workers: Number.isFinite(workers) && workers > 0 ? workers : 2,
      upstreamHost: '127.0.0.1',
      upstreamPort: backendBound.port,
      trustedProxySecret,
      staticDir: resolvedStaticDir,
      fallbackStaticDir: resolvedFallbackDir
    });
    bound = { host: edgeBound.host, port: edgeBound.port };
  } else {
    bound = await server.listen(port, host);
  }

  console.log(
    JSON.stringify({
      msg: 'Milo daemon listening',
      host: bound.host,
      port: bound.port,
      webServer: upliftEdge ? 'uplift' : 'node-http',
      mode: tls ? 'direct-mtls' : 'proxy-mtls',
      vaultUnlocked: vault.isUnlocked(),
      workspaceDir
    })
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ msg: 'Graceful shutdown initiated', signal }));
    await upliftEdge?.stop();
    await server.close();
    await queue.beginGracefulDrain();
    await push?.drain();
    db.close();
    console.log(JSON.stringify({ msg: 'Shutdown complete; vault memory zeroized' }));
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error(JSON.stringify({ msg: 'Unhandled promise rejection', reason: String(reason) }));
  });
  process.on('uncaughtException', (err) => {
    console.error(JSON.stringify({ msg: 'Uncaught exception; exiting for systemd auto-restart', error: err.message }));
    process.exit(1);
  });
}

main().catch((err) => {
  console.error('Fatal daemon error:', err);
  process.exit(1);
});
