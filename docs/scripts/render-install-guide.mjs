#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const outDir = path.join(repoRoot, "docs/images");
fs.mkdirSync(outDir, { recursive: true });

function findPlaywrightChrome() {
  const base = path.join(os.homedir(), ".cache", "ms-playwright");
  if (!fs.existsSync(base)) return null;
  for (const entry of fs.readdirSync(base).sort().reverse()) {
    if (!entry.startsWith("chromium-")) continue;
    const candidate = path.join(base, entry, "chrome-linux64", "chrome");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const chromeCandidates = [
  process.env.CHROME_BIN,
  findPlaywrightChrome(),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "google-chrome",
  "chromium",
].filter(Boolean);
const chromeBin = chromeCandidates.find((c) => (c.startsWith("/") ? fs.existsSync(c) : true));

const mockQrSvg = `
<svg viewBox="0 0 110 110" width="96" height="96" xmlns="http://www.w3.org/2000/svg">
  <rect width="110" height="110" rx="8" fill="#FFFFFF"/>
  <g fill="#0A0A0A">
    <rect x="10" y="10" width="26" height="26" rx="3"/>
    <rect x="15" y="15" width="16" height="16" rx="2" fill="#FFFFFF"/>
    <rect x="19" y="19" width="8" height="8" rx="1"/>
    <rect x="74" y="10" width="26" height="26" rx="3"/>
    <rect x="79" y="15" width="16" height="16" rx="2" fill="#FFFFFF"/>
    <rect x="83" y="19" width="8" height="8" rx="1"/>
    <rect x="10" y="74" width="26" height="26" rx="3"/>
    <rect x="15" y="79" width="16" height="16" rx="2" fill="#FFFFFF"/>
    <rect x="19" y="83" width="8" height="8" rx="1"/>
    <rect x="44" y="12" width="6" height="6"/><rect x="56" y="12" width="10" height="6"/>
    <rect x="44" y="24" width="12" height="6"/><rect x="62" y="24" width="6" height="12"/>
    <rect x="12" y="44" width="10" height="6"/><rect x="28" y="44" width="12" height="6"/>
    <rect x="46" y="44" width="18" height="18" rx="3" fill="#0A0A0A"/>
    <rect x="51" y="49" width="8" height="8" rx="1" fill="#FFFFFF"/>
    <rect x="70" y="44" width="10" height="6"/><rect x="86" y="44" width="12" height="6"/>
    <rect x="12" y="56" width="6" height="12"/><rect x="24" y="56" width="14" height="6"/>
    <rect x="70" y="56" width="14" height="6"/><rect x="92" y="56" width="6" height="12"/>
    <rect x="44" y="68" width="8" height="8"/><rect x="58" y="68" width="12" height="6"/>
    <rect x="44" y="82" width="16" height="6"/><rect x="66" y="80" width="8" height="18"/>
    <rect x="80" y="74" width="18" height="8"/><rect x="80" y="88" width="10" height="10"/>
    <rect x="44" y="92" width="12" height="6"/><rect x="94" y="92" width="6" height="6"/>
  </g>
</svg>`;


function embedWoffFont(family, weight, relPath) {
  const full = path.join(repoRoot, relPath);
  if (!fs.existsSync(full)) return "";
  const b64 = fs.readFileSync(full).toString("base64");
  return `@font-face { font-family: '${family}'; font-weight: ${weight}; font-style: normal; src: url('data:font/woff;base64,${b64}') format('woff'); }`;
}
const gilroyFacesCss = [
  embedWoffFont("Gilroy", "400", "mobile/public/fonts/Gilroy-Regular.woff"),
  embedWoffFont("Gilroy", "500 600", "mobile/public/fonts/Gilroy-Medium.woff"),
  embedWoffFont("Gilroy", "700 800", "mobile/public/fonts/Gilroy-Bold.woff"),
].filter(Boolean).join("\n");

const sharedCss = `
  ${gilroyFacesCss}
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    background: #000000;
    font-family: "Gilroy", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: #FFFFFF;
    -webkit-font-smoothing: antialiased;
    width: 960px;
  }
  .canvas { padding: 28px 32px; width: 960px; background: #000000; }
  .header { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 24px; }
  .kicker { font-family: "Roboto Mono", monospace; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #A1A1AA; margin-bottom: 6px; }
  h1 { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; color: #FFFFFF; }
  .meta { font-family: "Roboto Mono", monospace; font-size: 12px; color: #A1A1AA; }
  .grid-4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 16px; }
  .grid-2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 20px; }
  .panel { background: #111111; border: 1px solid #262626; border-radius: 10px; padding: 20px; }
  .step-num { font-family: "Roboto Mono", monospace; font-size: 12px; font-weight: 700; color: #A1A1AA; margin-bottom: 10px; }
  .panel h2 { font-size: 16px; font-weight: 600; color: #FFFFFF; margin-bottom: 8px; }
  .panel p { font-size: 13px; line-height: 1.55; color: #A1A1AA; }
  .cmd { margin-top: 14px; background: #0A0A0A; border: 1px solid #262626; border-radius: 6px; padding: 12px 14px; font-family: "Roboto Mono", monospace; font-size: 12px; color: #F4F4F5; line-height: 1.6; white-space: pre-wrap; }
  .row-list { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
  .row-item { display: flex; align-items: center; justify-content: space-between; background: #0A0A0A; border: 1px solid #262626; border-radius: 6px; padding: 10px 12px; font-size: 12.5px; color: #E4E4E7; }
  .row-val { font-family: "Roboto Mono", monospace; font-size: 11.5px; color: #FFFFFF; font-weight: 600; }
  .qr-wrap { margin-top: 14px; display: flex; align-items: center; gap: 16px; background: #0A0A0A; border: 1px solid #262626; border-radius: 8px; padding: 14px; }
  .qr-info { font-family: "Roboto Mono", monospace; font-size: 11.5px; color: #A1A1AA; line-height: 1.65; }
  .qr-info b { color: #FFFFFF; }
`;

const cards = [
  {
    name: "install-overview.png",
    height: 310,
    html: `
      <div class="canvas">
        <div class="header">
          <div>
            <div class="kicker">Milo iOS Setup</div>
            <h1>4 Step Native Install Overview</h1>
          </div>
          <div class="meta">iOS 15+ / Free Apple ID</div>
        </div>
        <div class="grid-4">
          <div class="panel">
            <div class="step-num">STEP 01</div>
            <h2>Sideload IPA</h2>
            <p>Install Milo-unsigned.ipa over USB using AltServer on macOS or Windows.</p>
          </div>
          <div class="panel">
            <div class="step-num">STEP 02</div>
            <h2>Trust Certificate</h2>
            <p>Approve your Apple ID profile in Settings -> General -> VPN & Device Management.</p>
          </div>
          <div class="panel">
            <div class="step-num">STEP 03</div>
            <h2>Developer Mode</h2>
            <p>Enable Developer Mode under Privacy & Security once on iOS 16 or later.</p>
          </div>
          <div class="panel">
            <div class="step-num">STEP 04</div>
            <h2>Scan QR to Pair</h2>
            <p>Run npm run pair:iphone and scan once to save your mTLS profile into Keychain.</p>
          </div>
        </div>
      </div>`,
  },
  {
    name: "install-step1-mac.png",
    height: 340,
    html: `
      <div class="canvas">
        <div class="header">
          <div>
            <div class="kicker">Step 01</div>
            <h1>Install AltServer and Sideload Milo</h1>
          </div>
          <div class="meta">macOS / Windows</div>
        </div>
        <div class="grid-2">
          <div class="panel">
            <div class="step-num">01 / WORKSTATION</div>
            <h2>Launch AltServer</h2>
            <p>Install AltServer via Homebrew on macOS or download the Windows installer from altstore.io.</p>
            <div class="cmd">$ brew install --cask altserver
$ open -a AltServer</div>
          </div>
          <div class="panel">
            <div class="step-num">02 / USB SIDELOAD</div>
            <h2>Select Milo-unsigned.ipa</h2>
            <p>Connect iPhone via USB, hold Option while clicking AltServer in the menu bar, and choose Sideload .ipa.</p>
            <div class="row-list">
              <div class="row-item"><span>Menu action</span><span class="row-val">Option + Click -> Sideload .ipa</span></div>
              <div class="row-item"><span>Artifact</span><span class="row-val">Milo-unsigned.ipa</span></div>
            </div>
          </div>
        </div>
      </div>`,
  },
  {
    name: "install-step2-trust.png",
    height: 330,
    html: `
      <div class="canvas">
        <div class="header">
          <div>
            <div class="kicker">Step 02</div>
            <h1>Trust Developer App and Enable Developer Mode</h1>
          </div>
          <div class="meta">One Time on iPhone</div>
        </div>
        <div class="grid-2">
          <div class="panel">
            <div class="step-num">01 / VPN & DEVICE MANAGEMENT</div>
            <h2>Trust Apple ID Certificate</h2>
            <p>Approve your developer profile so iOS allows the sideloaded binary to launch.</p>
            <div class="row-list">
              <div class="row-item"><span>Settings -> General</span><span class="row-val">VPN & Device Management</span></div>
              <div class="row-item"><span>Developer App</span><span class="row-val">Tap Trust</span></div>
            </div>
          </div>
          <div class="panel">
            <div class="step-num">02 / PRIVACY & SECURITY (IOS 16+)</div>
            <h2>Enable Developer Mode</h2>
            <p>Turn on Developer Mode, reboot when prompted, and confirm activation after restart.</p>
            <div class="row-list">
              <div class="row-item"><span>Privacy & Security</span><span class="row-val">Developer Mode -> ON</span></div>
              <div class="row-item"><span>After Restart</span><span class="row-val">Confirm Turn On</span></div>
            </div>
          </div>
        </div>
      </div>`,
  },
  {
    name: "install-step3-launch.png",
    height: 360,
    html: `
      <div class="canvas">
        <div class="header">
          <div>
            <div class="kicker">Step 03</div>
            <h1>Scan One Time Encrypted QR and Enable Alerts</h1>
          </div>
          <div class="meta">AES-256-GCM / Keychain</div>
        </div>
        <div class="grid-2">
          <div class="panel">
            <div class="step-num">01 / WORKSTATION TERMINAL</div>
            <h2>Start Pairing Server</h2>
            <p>Keep your iPhone and workstation on the same Wi-Fi network, then run:</p>
            <div class="qr-wrap">
              ${mockQrSvg}
              <div class="qr-info">
                <b>$ npm run pair:iphone</b><br/>
                Cipher: AES-256-GCM (256 bit)<br/>
                Key: QR only, never over Wi-Fi<br/>
                TTL: 180s or single download
              </div>
            </div>
          </div>
          <div class="panel">
            <div class="step-num">02 / IPHONE</div>
            <h2>Scan and Allow Notifications</h2>
            <p>Point Camera or Milo at the QR code to save your certificate into Keychain, then tap Allow for completion alerts.</p>
            <div class="row-list">
              <div class="row-item"><span>Certificate storage</span><span class="row-val">iOS Keychain</span></div>
              <div class="row-item"><span>Haptics</span><span class="row-val">Native Taptic Engine</span></div>
              <div class="row-item"><span>Completion alerts</span><span class="row-val">Deep link to session</span></div>
            </div>
          </div>
        </div>
      </div>`,
  },
];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "milo-guide-"));
try {
  for (const card of cards) {
    const htmlFile = path.join(tmpDir, `${card.name}.html`);
    const outFile = path.join(outDir, card.name);
    const doc = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${sharedCss}</style></head><body>${card.html}</body></html>`;
    fs.writeFileSync(htmlFile, doc, "utf8");

    execFileSync(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        `--window-size=960,${card.height}`,
        `--screenshot=${outFile}`,
        `file://${htmlFile}`,
      ],
      { stdio: "pipe" }
    );

    const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
    console.log(`Rendered ${card.name} (${sizeKb} KB)`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
