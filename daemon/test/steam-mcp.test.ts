import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSteamAppInfoOutput, resolveConfigVdf, triggerSteamDeploy } from '../src/mcp/steam.js';

const SAMPLE_APP_INFO = `
AppID : 480, change number : 29184721/0, last change : Tue Dec 15 16:00:00 2026
"480"
{
\t"common"
\t{
\t\t"name"\t\t"Example Game"
\t\t"type"\t\t"Game"
\t}
\t"depots"
\t{
\t\t"481"
\t\t{
\t\t\t"config"
\t\t\t{
\t\t\t\t"oslist"\t\t"windows"
\t\t\t}
\t\t\t"manifests"
\t\t\t{
\t\t\t\t"internal"
\t\t\t\t{
\t\t\t\t\t"gid"\t\t"111222333444555"
\t\t\t\t\t"size"\t\t"123456789"
\t\t\t\t\t"download"\t\t"98765432"
\t\t\t\t}
\t\t\t}
\t\t}
\t\t"482"
\t\t{
\t\t\t"config"
\t\t\t{
\t\t\t\t"oslist"\t\t"macos"
\t\t\t}
\t\t\t"manifests"
\t\t\t{
\t\t\t\t"internal"\t\t"666777888999"
\t\t\t}
\t\t}
\t\t"branches"
\t\t{
\t\t\t"public"
\t\t\t{
\t\t\t\t"buildid"\t\t"18000001"
\t\t\t\t"timeupdated"\t\t"1765000000"
\t\t\t}
\t\t\t"internal"
\t\t\t{
\t\t\t\t"buildid"\t\t"18000042"
\t\t\t\t"description"\t\t"Private test build"
\t\t\t\t"pwdrequired"\t\t"1"
\t\t\t\t"timeupdated"\t\t"1765814400"
\t\t\t}
\t\t}
\t}
}
`;

describe('Milo Steam MCP helpers', () => {
  it('parses SteamCMD app_info_print VDF output into branches and depots', () => {
    const parsed = parseSteamAppInfoOutput(SAMPLE_APP_INFO, '480');
    expect(parsed.appId).toBe('480');
    expect(parsed.name).toBe('Example Game');
    expect(parsed.changeNumber).toBe('29184721');
    expect(parsed.branches.public.buildid).toBe('18000001');
    expect(parsed.branches.internal.buildid).toBe('18000042');
    expect(parsed.branches.internal.pwdrequired).toBe(true);
    expect(parsed.branches.internal.description).toBe('Private test build');
    expect(parsed.depots['481'].oslist).toBe('windows');
    expect(parsed.depots['481'].manifests.internal.gid).toBe('111222333444555');
    expect(parsed.depots['482'].oslist).toBe('macos');
    expect(parsed.depots['482'].manifests.internal.gid).toBe('666777888999');
  });

  it('detects ConnectCache auth token in Linux Steam config.vdf', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steam-vdf-'));
    try {
      expect(resolveConfigVdf(tmp).authCached).toBe(false);
      const cfgDir = path.join(tmp, 'Steam', 'config');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(path.join(cfgDir, 'config.vdf'), '"InstallConfigStore" { "Software" {} }');
      expect(resolveConfigVdf(tmp)).toMatchObject({ exists: true, authCached: false });
      fs.writeFileSync(path.join(cfgDir, 'config.vdf'), '"InstallConfigStore" { "ConnectCache" { "abc" "xyz" } }');
      expect(resolveConfigVdf(tmp)).toMatchObject({ exists: true, authCached: true });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses deployToInternal=true when SteamCMD login token is missing', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steam-noauth-'));
    const prevHome = process.env.AGY_STEAM_HOME;
    process.env.AGY_STEAM_HOME = tmp;
    try {
      await expect(
        triggerSteamDeploy({ repo: 'owner/example-app', deployToInternal: true })
      ).rejects.toThrow(/ConnectCache|login token/i);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_STEAM_HOME;
      else process.env.AGY_STEAM_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
