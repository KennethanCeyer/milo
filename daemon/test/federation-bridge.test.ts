import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaemonDatabase } from '../src/db/database.up';
import { formatFederationPromptContext, buildFederationSummary } from '../src/federation.up';
import {
  FederationHubSync,
  canonicalizeFederationPeer,
  invokeFederationCall,
  invokeFederationSession,
  invokeFederationSessionStatus,
  invokeFederationSessionStop,
  parseMiloFedPeersOutput,
  type FederationExecFileFn
} from '../src/federation-bridge.up';
import type { QueueManager } from '../src/queue/manager.up';

describe('Federation bridge and live hub sync', () => {
  let tmpDir: string;
  let db: DaemonDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-fed-bridge-'));
    db = new DaemonDatabase(path.join(tmpDir, 'daemon.sqlite'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('canonicalizes peer suffixes and parses milo-fed peers output cleanly', () => {
    expect(canonicalizeFederationPeer('mac-runner-2')).toBe('mac-runner');
    expect(canonicalizeFederationPeer('wsl-coordinator-2-2')).toBe('wsl-coordinator');
    expect(canonicalizeFederationPeer('wsl-coordinator-p12345-2')).toBe('wsl-coordinator');
    expect(canonicalizeFederationPeer('win-runner')).toBe('win-runner');

    const parsed = parseMiloFedPeersOutput(
      '\x1b[36minfo\x1b[0m peers (7): milo-vm, milo-runner, mac-runner-2, win-runner, win-runner-3, probe, wsl-coordinator-p9981'
    );
    expect(parsed).toEqual(['milo-runner', 'mac-runner', 'win-runner']);
  });

  it('formats live online and offline federation peer prompt context', () => {
    const onlineSummary = buildFederationSummary({
      peers: [
        {
          peerId: 'win-runner',
          hostName: 'Windows Runner',
          hostOs: 'windows',
          status: 'online',
          arch: 'x86_64',
          agents: ['agy', 'gemini'],
          lastSeenAt: new Date().toISOString(),
          createdAt: new Date().toISOString()
        },
        {
          peerId: 'mac-runner',
          hostName: 'Mac Runner',
          hostOs: 'macos',
          status: 'online',
          arch: 'arm64',
          agents: ['agy', 'codex'],
          lastSeenAt: new Date().toISOString(),
          createdAt: new Date().toISOString()
        }
      ],
      tasks: []
    });
    const ctx = formatFederationPromptContext(onlineSummary);
    expect(ctx).toContain('Live Cross-OS Federation Peers Online (2)');
    expect(ctx).toContain('win-runner');
    expect(ctx).toContain('windows/x86_64');
    expect(ctx).toContain('mac-runner');
    expect(ctx).toContain('macos/arm64');
  });

  it('invokes milo-fed call, session, status, and stop with strict argument validation', async () => {
    const calls: string[][] = [];
    const fakeExec: FederationExecFileFn = async (_file, args) => {
      calls.push(args);
      if (args[0] === 'call') {
        return {
          stdout: JSON.stringify({ type: 'pong', peer: args[1], ok: true, os: 'Windows/WSL2', arch: 'x86_64' }),
          stderr: ''
        };
      }
      if (args[0] === 'session') {
        return {
          stdout: JSON.stringify({
            type: args.includes('--no-wait') ? 'session_ack' : 'session_done',
            sessionId: 'fed_ses_123',
            peer: args[1],
            ok: true,
            status: args.includes('--no-wait') ? 'running' : 'completed'
          }),
          stderr: ''
        };
      }
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({ type: 'session_status_result', sessionId: args[2], ok: true, status: 'completed' }),
          stderr: ''
        };
      }
      if (args[0] === 'stop') {
        return {
          stdout: JSON.stringify({ type: 'session_stop_result', sessionId: args[2], ok: true, status: 'stopped' }),
          stderr: ''
        };
      }
      return { stdout: '{}', stderr: '' };
    };

    const ping = await invokeFederationCall({
      peer: 'win-runner',
      action: 'ping',
      timeoutSec: 15,
      execFileFn: fakeExec,
      binPath: '/fake/milo-fed'
    });
    expect(ping.ok).toBe(true);
    expect(ping.os).toBe('Windows/WSL2');

    const asyncStart = await invokeFederationSession({
      peer: 'win-runner',
      project: 'bluemartini',
      prompt: 'Run Vulkan GPU smoke test',
      agent: 'agy',
      mode: 'auto',
      timeoutSec: 300,
      wait: false,
      execFileFn: fakeExec,
      binPath: '/fake/milo-fed'
    });
    expect(asyncStart.type).toBe('session_ack');
    expect(calls[1]).toContain('--no-wait');

    const st = await invokeFederationSessionStatus({
      peer: 'win-runner',
      sessionId: 'fed_ses_123',
      execFileFn: fakeExec,
      binPath: '/fake/milo-fed'
    });
    expect(st.status).toBe('completed');

    const stopped = await invokeFederationSessionStop({
      peer: 'win-runner',
      sessionId: 'fed_ses_123',
      execFileFn: fakeExec,
      binPath: '/fake/milo-fed'
    });
    expect(stopped.status).toBe('stopped');

    await expect(
      invokeFederationCall({ peer: 'bad peer!', action: 'ping', execFileFn: fakeExec, binPath: '/fake/milo-fed' })
    ).rejects.toThrow(/Invalid federation peer/);
    await expect(
      invokeFederationCall({ peer: 'win-runner', action: 'rm -rf', execFileFn: fakeExec, binPath: '/fake/milo-fed' })
    ).rejects.toThrow(/Unsupported federation action/);
    await expect(
      invokeFederationSession({
        peer: 'win-runner',
        project: '../escape',
        prompt: 'hi',
        execFileFn: fakeExec,
        binPath: '/fake/milo-fed'
      })
    ).rejects.toThrow(/Invalid federation project/);
  });

  it('syncs live win-runner and mac-runner peers into SQLite and marks disconnected peers offline', async () => {
    let hubPeersLine = 'info peers (4): milo-vm, win-runner, mac-runner-2, probe';
    let notified = 0;
    const fakeQueue = {
      notifyFederationChanged: () => {
        notified += 1;
      }
    } as unknown as QueueManager;

    const fakeExec: FederationExecFileFn = async (_file, args) => {
      if (args[0] === 'peers') {
        return { stdout: hubPeersLine, stderr: '' };
      }
      if (args[0] === 'call' && args[1] === 'win-runner') {
        return {
          stdout: JSON.stringify({
            type: 'capabilities_result',
            peer: 'win-runner',
            ok: true,
            os: 'Windows/WSL2',
            arch: 'x86_64',
            availableAgents: ['agy', 'gemini']
          }),
          stderr: ''
        };
      }
      if (args[0] === 'call' && args[1] === 'mac-runner') {
        return {
          stdout: JSON.stringify({
            type: 'capabilities_result',
            peer: 'mac-runner',
            ok: true,
            os: 'macOS',
            arch: 'arm64',
            availableAgents: ['agy', 'codex']
          }),
          stderr: ''
        };
      }
      return { stdout: '{"ok":false}', stderr: '' };
    };

    const sync = new FederationHubSync({
      db,
      queue: fakeQueue,
      dataDir: tmpDir,
      execFileFn: fakeExec,
      binPath: '/fake/milo-fed'
    });

    const first = await sync.syncOnce();
    expect(first.synced).toEqual(['win-runner', 'mac-runner']);
    expect(first.offline).toEqual([]);
    expect(notified).toBe(1);

    const peers = db.listFederationPeers();
    const win = peers.find((p) => p.peerId === 'win-runner');
    const mac = peers.find((p) => p.peerId === 'mac-runner');
    expect(win).toBeDefined();
    expect(win?.hostOs).toBe('windows');
    expect(win?.status).toBe('online');
    expect(win?.arch).toBe('x86_64');
    expect(win?.agents).toEqual(['agy', 'gemini']);
    expect(mac?.hostOs).toBe('macos');
    expect(mac?.status).toBe('online');

    // Simulate mac-runner disconnecting
    hubPeersLine = 'info peers (2): milo-vm, win-runner';
    const second = await sync.syncOnce();
    expect(second.synced).toEqual(['win-runner']);
    expect(second.offline).toEqual(['mac-runner']);
    expect(notified).toBe(2);

    const updatedMac = db.listFederationPeers().find((p) => p.peerId === 'mac-runner');
    expect(updatedMac?.status).toBe('offline');
  });
});
