import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ICON_SVG = `<!doctype html>
<html>
<head>
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 512px;
    height: 512px;
    overflow: hidden;
    background: #08080A;
  }
</style>
</head>
<body>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <!-- Deep Obsidian Liquid Glass Field -->
    <radialGradient id="bgRadial" cx="28%" cy="18%" r="92%">
      <stop offset="0%" stop-color="#2A2B30"/>
      <stop offset="42%" stop-color="#141418"/>
      <stop offset="100%" stop-color="#060608"/>
    </radialGradient>

    <!-- Soft ambient liquid light bloom behind glass slab -->
    <radialGradient id="ambientTop" cx="35%" cy="14%" r="60%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.22"/>
      <stop offset="55%" stop-color="#D4D4DC" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>

    <radialGradient id="ambientBottom" cx="76%" cy="88%" r="55%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.14"/>
      <stop offset="60%" stop-color="#A1A1AA" stop-opacity="0.03"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>

    <!-- Liquid Glass Squircle Surface -->
    <linearGradient id="glassFill" x1="12%" y1="6%" x2="88%" y2="94%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.22"/>
      <stop offset="28%" stop-color="#FFFFFF" stop-opacity="0.08"/>
      <stop offset="68%" stop-color="#FFFFFF" stop-opacity="0.03"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.14"/>
    </linearGradient>

    <!-- Liquid Glass Specular Rim Stroke -->
    <linearGradient id="glassRim" x1="10%" y1="4%" x2="90%" y2="96%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.82"/>
      <stop offset="22%" stop-color="#FFFFFF" stop-opacity="0.28"/>
      <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.06"/>
      <stop offset="78%" stop-color="#FFFFFF" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.62"/>
    </linearGradient>

    <!-- Top Curved Optical Refraction Crescent -->
    <linearGradient id="domeHighlight" x1="50%" y1="0%" x2="50%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>

    <!-- Crystalline Glass Vector M Fill -->
    <linearGradient id="monogramFill" x1="18%" y1="10%" x2="82%" y2="90%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.98"/>
      <stop offset="48%" stop-color="#E4E4E8" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#B8B8C2" stop-opacity="0.82"/>
    </linearGradient>

    <linearGradient id="monogramHighlight" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.95"/>
      <stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.55"/>
    </linearGradient>

    <!-- Secondary translucent glass ribbon for depth -->
    <linearGradient id="ribbonGlass" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.08"/>
    </linearGradient>

    <filter id="softBlur" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="16"/>
    </filter>

    <clipPath id="lensClip">
      <rect x="64" y="64" width="384" height="384" rx="92" ry="92"/>
    </clipPath>
  </defs>

  <!-- Base Obsidian Canvas -->
  <rect width="512" height="512" fill="url(#bgRadial)"/>
  <rect width="512" height="512" fill="url(#ambientTop)"/>
  <rect width="512" height="512" fill="url(#ambientBottom)"/>

  <!-- Subtle Refraction Caustic Glow inside background -->
  <ellipse cx="180" cy="140" rx="145" ry="95" fill="#FFFFFF" fill-opacity="0.09" filter="url(#softBlur)"/>
  <ellipse cx="360" cy="390" rx="130" ry="85" fill="#FFFFFF" fill-opacity="0.07" filter="url(#softBlur)"/>

  <!-- Liquid Glass Lens Container -->
  <g clip-path="url(#lensClip)">
    <rect x="64" y="64" width="384" height="384" rx="92" fill="url(#glassFill)"/>
    <!-- Optical Curved Dome Specular Reflection -->
    <ellipse cx="256" cy="94" rx="230" ry="118" fill="url(#domeHighlight)"/>
    <!-- Subtle Diagonal Refraction Band -->
    <path d="M 40 240 L 290 40 L 385 40 L 40 335 Z" fill="#FFFFFF" fill-opacity="0.045"/>
  </g>

  <!-- Crisp Specular Glass Bevel Rim -->
  <rect x="64.75" y="64.75" width="382.5" height="382.5" rx="91.25" fill="none" stroke="url(#glassRim)" stroke-width="2.5"/>
  <!-- Inner Micro Refraction Ring -->
  <rect x="74" y="74" width="364" height="364" rx="82" fill="none" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="1"/>

  <!-- Bespoke Precision Vector Monogram (Milo) -->
  <!-- Back translucent liquid glass V-facet for layered optical depth -->
  <path
    d="M 152 346 L 152 178 C 152 162 170 154 182 165 L 256 236 L 330 165 C 342 154 360 162 360 178 L 360 346"
    fill="none"
    stroke="url(#ribbonGlass)"
    stroke-width="46"
    stroke-linecap="round"
    stroke-linejoin="round"
  />

  <!-- Primary crisp crystalline geometric M path -->
  <path
    d="M 152 344 L 152 178 C 152 164 169 156 180 166 L 256 238 L 332 166 C 343 156 360 164 360 178 L 360 344"
    fill="none"
    stroke="url(#monogramFill)"
    stroke-width="28"
    stroke-linecap="round"
    stroke-linejoin="round"
  />

  <!-- Fine Specular Edge Catchlight along top ridge of the M -->
  <path
    d="M 152 344 L 152 178 C 152 164 169 156 180 166 L 256 238 L 332 166 C 343 156 360 164 360 178 L 360 344"
    fill="none"
    stroke="url(#monogramHighlight)"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    opacity="0.85"
  />

  <!-- Liquid Glass Optical Focal Dot (centered beneath M apex) -->
  <circle cx="256" cy="332" r="15" fill="url(#monogramFill)"/>
  <circle cx="252" cy="327" r="4.5" fill="#FFFFFF" fill-opacity="0.85"/>
</svg>
</body>
</html>`;

async function main() {
  const mobileDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const outDir = path.join(mobileDir, 'public');
  const iosIconPath = path.join(mobileDir, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png');

  // Also save raw vector SVG for crisp web favicon/reference
  const svgOnly = ICON_SVG.slice(ICON_SVG.indexOf('<svg'), ICON_SVG.indexOf('</svg>') + 6);
  fs.writeFileSync(path.join(outDir, 'icon.svg'), svgOnly, 'utf8');

  const browser = await chromium.launch({ headless: true });
  try {
    // 1024x1024 for Capacitor iOS AppIcon-512@2x.png
    const ctx1024 = await browser.newContext({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 2 });
    const p1024 = await ctx1024.newPage();
    await p1024.setContent(ICON_SVG);
    await p1024.screenshot({ path: iosIconPath });
    await ctx1024.close();

    // 512x512 PNG
    const ctx512 = await browser.newContext({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
    const p512 = await ctx512.newPage();
    await p512.setContent(ICON_SVG);
    await p512.screenshot({ path: path.join(outDir, 'icon-512.png') });
    await ctx512.close();

    // 192x192 PNG (supersampled from 192 CSS px with sharp SVG rasterization)
    const ctx192 = await browser.newContext({ viewport: { width: 192, height: 192 }, deviceScaleFactor: 1 });
    const p192 = await ctx192.newPage();
    await p192.setContent(ICON_SVG.replace(/width: 512px;\s*height: 512px;/g, 'width: 192px; height: 192px;').replace('width="512" height="512"', 'width="192" height="192"'));
    await p192.screenshot({ path: path.join(outDir, 'icon-192.png') });
    await ctx192.close();

    console.log('Rendered Liquid Glass vector icons: icon.svg, icon-192.png, icon-512.png, iOS 1024x1024');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
