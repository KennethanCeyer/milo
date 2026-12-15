import { MtlsMcpBridge } from './bridge.js';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const bridge = new MtlsMcpBridge({
  serverUrl: requireEnv('AGY_REMOTE_URL'),
  caCertPath: requireEnv('AGY_CA_CERT'),
  clientCertPath: requireEnv('AGY_CLIENT_CERT'),
  clientKeyPath: requireEnv('AGY_CLIENT_KEY'),
  unlockKeyPath: requireEnv('AGY_UNLOCK_KEY_FILE')
});

bridge.attachStdio();
