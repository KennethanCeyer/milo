import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, afterEach } from 'vitest';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { AgentRunner } from '../src/agent/runner.js';
import { QueueManager } from '../src/queue/manager.js';
import { McpHandler } from '../src/mcp/handler.js';
import { DaemonServer } from '../src/server.js';
import {
  addOrGetProject,
  addWorkspaceRepo,
  autoSyncWorkspaceProjects,
  deriveRepoName,
  normalizeRepoUrl
} from '../src/mcp/projects.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-proj-test-'));
  tmpDirs.push(dir);
  return dir;
}

function createLocalGitOrigin(baseDir: string, name: string): string {
  const originDir = path.join(baseDir, `${name}-origin`);
  fs.mkdirSync(originDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: originDir, stdio: 'pipe' });
  execFileSync('git', ['checkout', '-B', 'main'], { cwd: originDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: originDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: originDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(originDir, 'README.md'), `# ${name}\n`, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: originDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: originDir, stdio: 'pipe' });
  return originDir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Project-less General sessions & schema migration', () => {
  it('migrates legacy NOT NULL sessions.project_id table safely and allows General sessions without a project', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'legacy.sqlite');

    // Create a legacy database where sessions.project_id is NOT NULL
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, directory TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects VALUES ('prj_old', 'OldProj', 'repos/old', '2026-01-01T00:00:00.000Z');
      INSERT INTO sessions VALUES ('ses_old', 'prj_old', 'Legacy Chat', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();

    // Opening DaemonDatabase should migrate seamlessly while preserving existing sessions
    const db = new DaemonDatabase(dbPath);
    try {
      const oldSes = db.getSession('ses_old');
      expect(oldSes?.projectId).toBe('prj_old');
      expect(oldSes?.projectName).toBe('OldProj');

      // Now create a top-level General session WITHOUT a project
      const general = db.createSession({ projectId: null, title: 'Quick Brainstorm' });
      expect(general.projectId).toBeNull();
      expect(general.projectName).toBe('General');
      expect(general.projectDirectory).toBe('');
      expect(general.title).toBe('Quick Brainstorm');

      const all = db.listSessions();
      expect(all.some((s) => s.id === general.id && s.projectId === null)).toBe(true);
      expect(all.some((s) => s.id === 'ses_old' && s.projectId === 'prj_old')).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('Milo Local MCP repo add, project add, auto-sync, and general session tools', () => {
  it('validates repo URLs and derives safe repo names', () => {
    expect(normalizeRepoUrl('KennethanCeyer/milo')).toBe('https://github.com/KennethanCeyer/milo.git');
    expect(normalizeRepoUrl('https://github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(normalizeRepoUrl('git@github.com:a/b.git')).toBe('git@github.com:a/b.git');
    expect(normalizeRepoUrl('file:///tmp/repo')).toBe('file:///tmp/repo');
    expect(() => normalizeRepoUrl('')).toThrow(/required/);
    expect(() => normalizeRepoUrl('--upload-pack=evil')).toThrow(/Invalid repository URL/);
    expect(() => normalizeRepoUrl('ftp://bad/repo')).toThrow(/Unsupported/);

    expect(deriveRepoName('https://github.com/KennethanCeyer/milo.git')).toBe('milo');
    expect(deriveRepoName('git@github.com:org/my-app.git/')).toBe('my-app');
    expect(() => deriveRepoName('https://example.com/...')).toThrow(/Could not derive/);
  });

  it('clones local git repos, auto-registers projects, auto-syncs repos/, and works over MCP + REST', async () => {
    const dir = makeTmpDir();
    const originA = createLocalGitOrigin(dir, 'alpha');
    const originB = createLocalGitOrigin(dir, 'beta');
    const fp = crypto.createHash('sha256').update('mcp-proj-client').digest('hex');
    const proxySecret = 'proxy-proj-secret';

    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyTestProjectsKey123456', [
      { label: 'pc-mcp', fingerprint: fp }
    ]);
    const runtime = new RuntimeKeyVault(vault);
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));
    const workspaceDir = path.join(dir, 'workspace');
    fs.mkdirSync(path.join(workspaceDir, 'repos'), { recursive: true });
    const workspace = new WorkspaceManager(workspaceDir);
    const runner = new AgentRunner({ workspace });
    const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });
    const mcp = new McpHandler({ queue, workspace, vault: runtime, db });
    const auth = { clientCn: 'pc-mcp', fingerprint: fp, unlockKey: clientUnlockKeys['pc-mcp'] };

    // 1. workspace_add_repo clones originA and auto-creates project
    const addResp = await mcp.handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'workspace_add_repo',
          arguments: {
            url: `file://${originA}`,
            branch: 'main',
            depth: 1,
            autoAddProject: true
          }
        }
      },
      auth
    );
    const addData = JSON.parse((addResp!.result as { content: [{ text: string }] }).content[0].text);
    expect(addData.ok).toBe(true);
    expect(addData.action).toBe('cloned');
    expect(addData.directory).toBe('repos/alpha-origin');
    expect(addData.projectCreated).toBe(true);
    expect(addData.project.directory).toBe('repos/alpha-origin');

    // Calling again pulls existing repo idempotently
    const pullRes = addWorkspaceRepo(
      { db, workspace, queue },
      { url: `file://${originA}`, pullIfExists: true, autoAddProject: true }
    );
    expect(pullRes.action).toBe('updated');
    expect(pullRes.projectCreated).toBe(false);

    // pullIfExists: false returns 'existing'
    const existRes = addWorkspaceRepo(
      { db, workspace, queue },
      { url: `file://${originA}`, pullIfExists: false, autoAddProject: false }
    );
    expect(existRes.action).toBe('existing');
    expect(existRes.project).toBeNull();

    // Non-empty non-git target dir fails cleanly
    fs.mkdirSync(path.join(workspaceDir, 'repos/non-git'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, 'repos/non-git/file.txt'), 'hi');
    expect(() =>
      addWorkspaceRepo({ db, workspace, queue }, { url: `file://${originB}`, targetDir: 'repos/non-git' })
    ).toThrow(/not a Git repository/);

    // 2. Place another git repo manually under repos/nested/beta and run project_auto_sync via MCP
    fs.mkdirSync(path.join(workspaceDir, 'repos/nested'), { recursive: true });
    execFileSync('git', ['clone', '--', `file://${originB}`, path.join(workspaceDir, 'repos/nested/beta')], { stdio: 'pipe' });

    const syncResp = await mcp.handle(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'project_auto_sync', arguments: { scanDir: 'repos', maxDepth: 2 } }
      },
      auth
    );
    const syncData = JSON.parse((syncResp!.result as { content: [{ text: string }] }).content[0].text);
    expect(syncData.added).toHaveLength(1);
    expect(syncData.added[0].directory).toBe('repos/nested/beta');
    expect(syncData.existing).toHaveLength(1);

    // Missing scanDir returns empty cleanly
    expect(autoSyncWorkspaceProjects({ db, workspace, queue }, { scanDir: 'does-not-exist' }).scannedCount).toBe(0);

    // 3. project_add idempotently creates missing dir when requested
    const projAddResp = await mcp.handle(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'project_add', arguments: { directory: 'scratch/demo', createIfMissing: true } }
      },
      auth
    );
    const projAddData = JSON.parse((projAddResp!.result as { content: [{ text: string }] }).content[0].text);
    expect(projAddData.created).toBe(true);
    expect(projAddData.project.name).toBe('demo');

    // Duplicate project_add returns created=false
    expect(addOrGetProject({ db, workspace, queue }, { directory: 'scratch/demo' }).created).toBe(false);
    expect(() => addOrGetProject({ db, workspace, queue }, { directory: '' })).toThrow(/required/);

    // 4. project_list returns all 3 projects
    const listResp = await mcp.handle(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'project_list', arguments: {} } },
      auth
    );
    const listData = JSON.parse((listResp!.result as { content: [{ text: string }] }).content[0].text);
    expect(listData.projects).toHaveLength(3);

    // 5. session_create without projectId creates a top-level General session!
    const genSesResp = await mcp.handle(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'session_create', arguments: { title: 'Top-Level General Chat' } }
      },
      auth
    );
    const genSesData = JSON.parse((genSesResp!.result as { content: [{ text: string }] }).content[0].text);
    expect(genSesData.session.projectId).toBeNull();
    expect(genSesData.session.projectName).toBe('General');
    expect(genSesData.session.projectDirectory).toBe('');

    // session_create with projectDirectory resolves project automatically
    const dirSesResp = await mcp.handle(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'session_create', arguments: { projectDirectory: 'repos/nested/beta', title: 'Beta Chat' } }
      },
      auth
    );
    const dirSesData = JSON.parse((dirSesResp!.result as { content: [{ text: string }] }).content[0].text);
    expect(dirSesData.session.projectDirectory).toBe('repos/nested/beta');

    // 6. Verify REST endpoints POST /api/sessions (without projectId), POST /api/projects/auto-sync, POST /api/repos/add
    const server = new DaemonServer({ db, vault: runtime, workspace, queue, trustedProxySecret: proxySecret });
    const { port } = await server.listen(0, '127.0.0.1');
    const headers = {
      'content-type': 'application/json',
      'x-proxy-secret': proxySecret,
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'pc-mcp'
    };
    try {
      const sesRest = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'REST General Chat' })
      });
      expect(sesRest.status).toBe(201);
      const sesRestJson = await sesRest.json();
      expect(sesRestJson.session.projectId).toBeNull();

      const autoSyncRest = await fetch(`http://127.0.0.1:${port}/api/projects/auto-sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ scanDir: 'repos' })
      });
      expect(autoSyncRest.status).toBe(200);

      const repoAddRest = await fetch(`http://127.0.0.1:${port}/api/repos/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: `file://${originB}`, targetDir: 'repos/beta-rest' })
      });
      expect(repoAddRest.status).toBe(201);
      const repoAddJson = await repoAddRest.json();
      expect(repoAddJson.action).toBe('cloned');
      expect(repoAddJson.project.directory).toBe('repos/beta-rest');

      // Edge branches for project automation
      expect(deriveRepoName('git@github.com:org/sample-repo.git')).toBe('sample-repo');
      expect(() => deriveRepoName('https://example.com/...')).toThrow(/valid repository/);
      expect(() => addOrGetProject({ db, workspace, queue }, { directory: '   ' })).toThrow(/required/);
      fs.writeFileSync(path.join(workspace.rootDir, 'plain.txt'), 'hi');
      expect(() => addOrGetProject({ db, workspace, queue }, { directory: 'plain.txt' })).toThrow(/directory/);
      expect(autoSyncWorkspaceProjects({ db, workspace, queue }, { scanDir: 'missing-dir' }).scannedCount).toBe(0);
      // Duplicate leaf disambiguation + non-git directory discovery
      fs.mkdirSync(path.join(workspace.rootDir, 'extra/group1/beta/.git'), { recursive: true });
      fs.mkdirSync(path.join(workspace.rootDir, 'extra/group2/nongit'), { recursive: true });
      const extraSync = autoSyncWorkspaceProjects({ db, workspace, queue }, { scanDir: 'extra', maxDepth: 3, includeNonGit: true });
      expect(extraSync.added.some((p) => p.name.includes('beta'))).toBe(true);

      // MCP default & error branch coverage across project/repo/watch tools
      const noDbMcp = new McpHandler(workspace, queue, runtime);
      for (const toolName of ['workspace_add_repo', 'project_list', 'project_add', 'project_auto_sync', 'session_create', 'job_watches_list', 'job_watch_check_now', 'job_watch_update']) {
        const errRes = await noDbMcp.handle({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: toolName, arguments: {} } }, auth);
        expect((errRes?.result as { isError?: boolean })?.isError).toBe(true);
      }
      const watchListRes = await mcp.handle({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: { name: 'job_watches_list', arguments: {} } }, auth);
      expect((watchListRes?.result as { isError?: boolean })?.isError).not.toBe(true);
      const watchMissRes = await mcp.handle({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'job_watch_update', arguments: { watchId: 'wat_missing' } } }, auth);
      expect((watchMissRes?.result as { isError?: boolean })?.isError).toBe(true);
      const watchEmptyRes = await mcp.handle({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'job_watch_update', arguments: {} } }, auth);
      expect((watchEmptyRes?.result as { isError?: boolean })?.isError).toBe(true);
      const autoSyncDef = await mcp.handle({ jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: 'project_auto_sync', arguments: {} } }, auth);
      expect((autoSyncDef?.result as { isError?: boolean })?.isError).not.toBe(true);
      const repoPull = await mcp.handle({ jsonrpc: '2.0', id: 104, method: 'tools/call', params: { name: 'workspace_add_repo', arguments: { url: `file://${originB}`, targetDir: 'repos/beta-rest', autoAddProject: false, pullIfExists: false } } }, auth);
      expect((repoPull?.result as { isError?: boolean })?.isError).not.toBe(true);
    } finally {
      await server.close();
      db.close();
    }
  });
});
