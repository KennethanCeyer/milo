import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function seedSampleWorkspace(workspaceDir) {
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'media'), { recursive: true });

  fs.writeFileSync(
    path.join(workspaceDir, 'src', 'server.ts'),
    `import https from 'node:https';

export interface HealthReport {
  service: string;
  uptimeSeconds: number;
  vaultLocked: boolean;
}

export function buildHealthReport(uptimeSeconds: number, vaultLocked: boolean): HealthReport {
  return {
    service: 'antigravity-remote-daemon',
    uptimeSeconds: Math.round(uptimeSeconds),
    vaultLocked
  };
}

export function createBanner(port: number): string {
  return \`mTLS daemon active on port \${port}\`;
}
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'src', 'worker.py'),
    `from dataclasses import dataclass

@dataclass
class QueueItem:
    task_id: str
    prompt: str
    position: int

def next_item(items: list[QueueItem]) -> QueueItem | None:
    if not items:
        return None
    return sorted(items, key=lambda x: x.position)[0]
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(workspaceDir, 'docs', 'guide.md'),
    `# Antigravity Remote Workspace

Always-on remote agent workspace.

- Protected by mTLS client certificates.
- GEMINI_API_KEY is stored encrypted and decrypted only for authenticated requests.
- Edit source code directly in [server.ts](workspace://src/server.ts).
`,
    'utf8'
  );

  // Generate crisp flat PNG image using ffmpeg (works without Pillow dependency on server too)
  const pngPath = path.join(workspaceDir, 'media', 'preview.png');
  if (!fs.existsSync(pngPath)) {
    try {
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-f', 'lavfi',
          '-i', 'color=c=0x14161B:s=960x600:d=1',
          '-vf', 'drawbox=x=80:y=80:w=800:h=440:color=0x1C1F26:t=fill,drawbox=x=120:y=140:w=220:h=320:color=0x5B8DEF:t=fill,drawbox=x=380:y=140:w=460:h=140:color=0x252933:t=fill,drawbox=x=380:y=310:w=460:h=150:color=0x252933:t=fill',
          '-frames:v', '1',
          pngPath
        ],
        { stdio: 'pipe' }
      );
    } catch {
      // Minimal valid 1x1 PNG fallback
      fs.writeFileSync(
        pngPath,
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
      );
    }
  }

  // Generate 3s pleasant WAV audio clip
  const wavPath = path.join(workspaceDir, 'media', 'sample.wav');
  if (!fs.existsSync(wavPath)) {
    try {
      execFileSync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-ar', '44100', '-ac', '1', wavPath],
        { stdio: 'pipe' }
      );
    } catch {
      // Ignore if ffmpeg unavailable
    }
  }

  // Generate 3s H.264 MP4 video clip with faststart for mobile Range streaming
  const mp4Path = path.join(workspaceDir, 'media', 'demo.mp4');
  if (!fs.existsSync(mp4Path)) {
    try {
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-f', 'lavfi',
          '-i', 'testsrc2=size=640x360:rate=24:duration=3',
          '-f', 'lavfi',
          '-i', 'sine=frequency=523:duration=3',
          '-c:v', 'libx264',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          '-movflags', '+faststart',
          '-shortest',
          mp4Path
        ],
        { stdio: 'pipe' }
      );
    } catch {
      // Ignore if ffmpeg unavailable
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: node seed-workspace.mjs <workspace-dir>');
    process.exit(1);
  }
  seedSampleWorkspace(dir);
  console.log(`Seeded workspace at ${dir}`);
}
