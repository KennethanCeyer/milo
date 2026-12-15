import fs from 'node:fs';
import https from 'node:https';
import readline from 'node:readline';

export interface BridgeConfig {
  serverUrl: string;
  caCertPath: string;
  clientCertPath: string;
  clientKeyPath: string;
  unlockKeyPath: string;
}

export class MtlsMcpBridge {
  private serverUrl: URL;
  private ca: Buffer;
  private cert: Buffer;
  private key: Buffer;
  private unlockKey: string;

  constructor(config: BridgeConfig) {
    this.serverUrl = new URL(config.serverUrl);
    this.ca = fs.readFileSync(config.caCertPath);
    this.cert = fs.readFileSync(config.clientCertPath);
    this.key = fs.readFileSync(config.clientKeyPath);
    this.unlockKey = fs.readFileSync(config.unlockKeyPath, 'utf8').trim();
  }

  forward(rpcPayload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const body = JSON.stringify(rpcPayload);
    const endpoint = new URL('/mcp', this.serverUrl);

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: endpoint.hostname,
          port: endpoint.port || 443,
          path: endpoint.pathname,
          method: 'POST',
          ca: this.ca,
          cert: this.cert,
          key: this.key,
          minVersion: 'TLSv1.3',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
            'X-Client-Unlock-Key': this.unlockKey
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            if (res.statusCode === 202 || text === '') {
              resolve(null);
              return;
            }
            if ((res.statusCode ?? 500) >= 400) {
              reject(new Error(`Remote daemon HTTP ${res.statusCode}: ${text}`));
              return;
            }
            try {
              resolve(JSON.parse(text) as Record<string, unknown>);
            } catch (err) {
              reject(new Error(`Invalid JSON from remote daemon: ${err instanceof Error ? err.message : String(err)}`));
            }
          });
        }
      );

      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  attachStdio(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): readline.Interface {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        output.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          })}\n`
        );
        return;
      }

      try {
        const resp = await this.forward(parsed);
        if (resp !== null) {
          output.write(`${JSON.stringify(resp)}\n`);
        }
      } catch (err) {
        output.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: (parsed.id as string | number | null) ?? null,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err)
            }
          })}\n`
        );
      }
    });
    return rl;
  }
}
