#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const outDir = path.join(repoRoot, 'docs/images');
fs.mkdirSync(outDir, { recursive: true });

const iconPath = path.join(repoRoot, 'mobile/public/icon-512.png');
const iconB64 = fs.readFileSync(iconPath).toString('base64');
const iconUri = `data:image/png;base64,${iconB64}`;

const chromeCandidates = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium'
];
const chromeBin = chromeCandidates.find((c) => (c.startsWith('/') ? fs.existsSync(c) : true));

// Crisp decorative QR illustration SVG (stylized scannable-looking pattern)
const mockQrSvg = `
<svg viewBox="0 0 110 110" width="96" height="96" xmlns="http://www.w3.org/2000/svg">
  <rect width="110" height="110" rx="12" fill="#FFFFFF"/>
  <g fill="#0E1015">
    <rect x="10" y="10" width="26" height="26" rx="4"/>
    <rect x="15" y="15" width="16" height="16" rx="2" fill="#FFFFFF"/>
    <rect x="19" y="19" width="8" height="8" rx="1"/>
    <rect x="74" y="10" width="26" height="26" rx="4"/>
    <rect x="79" y="15" width="16" height="16" rx="2" fill="#FFFFFF"/>
    <rect x="83" y="19" width="8" height="8" rx="1"/>
    <rect x="10" y="74" width="26" height="26" rx="4"/>
    <rect x="15" y="79" width="16" height="16" rx="2" fill="#FFFFFF"/>
    <rect x="19" y="83" width="8" height="8" rx="1"/>
    <rect x="44" y="12" width="6" height="6"/><rect x="56" y="12" width="10" height="6"/>
    <rect x="44" y="24" width="12" height="6"/><rect x="62" y="24" width="6" height="12"/>
    <rect x="12" y="44" width="10" height="6"/><rect x="28" y="44" width="12" height="6"/>
    <rect x="46" y="44" width="18" height="18" rx="4" fill="#18B884"/>
    <rect x="70" y="44" width="10" height="6"/><rect x="86" y="44" width="12" height="6"/>
    <rect x="12" y="56" width="6" height="12"/><rect x="24" y="56" width="14" height="6"/>
    <rect x="70" y="56" width="14" height="6"/><rect x="92" y="56" width="6" height="12"/>
    <rect x="44" y="68" width="8" height="8"/><rect x="58" y="68" width="12" height="6"/>
    <rect x="44" y="82" width="16" height="6"/><rect x="66" y="80" width="8" height="18"/>
    <rect x="80" y="74" width="18" height="8"/><rect x="80" y="88" width="10" height="10"/>
    <rect x="44" y="92" width="12" height="6"/><rect x="94" y="92" width="6" height="6"/>
  </g>
</svg>`;

const sharedCss = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    background: transparent;
    font-family: "Pretendard", "Apple SD Gothic Neo", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: #F4F6FA;
    -webkit-font-smoothing: antialiased;
    word-break: keep-all;
    overflow-wrap: break-word;
    width: 960px;
  }
  .canvas {
    padding: 20px;
    width: 960px;
  }
  .card {
    background: linear-gradient(180deg, #14171D 0%, #0E1015 100%);
    border: 1.5px solid #262B36;
    border-radius: 28px;
    padding: 32px 34px;
    box-shadow: 0 18px 42px rgba(0, 0, 0, 0.35);
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 24px;
    gap: 16px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .brand img {
    width: 52px;
    height: 52px;
    border-radius: 14px;
    border: 1px solid rgba(255,255,255,0.12);
    box-shadow: 0 6px 16px rgba(0,0,0,0.35);
  }
  .kicker {
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #46D8A4;
    margin-bottom: 4px;
  }
  h1 {
    font-size: 24px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #FFFFFF;
    line-height: 1.25;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-radius: 999px;
    background: rgba(70, 216, 164, 0.12);
    border: 1px solid rgba(70, 216, 164, 0.32);
    color: #6EE7BE;
    font-size: 13px;
    font-weight: 700;
    white-space: nowrap;
  }
  .pill.gold {
    background: rgba(255, 200, 61, 0.12);
    border-color: rgba(255, 200, 61, 0.35);
    color: #FFD666;
  }
  .pill.blue {
    background: rgba(77, 163, 255, 0.14);
    border-color: rgba(77, 163, 255, 0.36);
    color: #82C0FF;
  }
  .grid-4 {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 14px;
  }
  .grid-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 18px;
  }
  .box {
    background: #181C24;
    border: 1px solid #2A303D;
    border-radius: 20px;
    padding: 20px;
  }
  .box.accent {
    background: linear-gradient(180deg, #1B222A 0%, #151921 100%);
    border-color: rgba(70, 216, 164, 0.35);
  }
  .num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0 10px;
    min-width: 30px;
    height: 30px;
    border-radius: 10px;
    background: #FFFFFF;
    color: #0E1015;
    font-size: 14px;
    font-weight: 800;
    margin-bottom: 12px;
  }
  .num.teal {
    background: #39D39F;
    color: #091812;
  }
  .box h2 {
    font-size: 16px;
    font-weight: 800;
    color: #FFFFFF;
    margin-bottom: 8px;
    letter-spacing: -0.01em;
  }
  .box p {
    font-size: 13px;
    color: #A7B0C0;
    line-height: 1.55;
  }
  .code {
    margin-top: 12px;
    background: #0B0D11;
    border: 1px solid #262C38;
    border-radius: 14px;
    padding: 12px 14px;
    font-family: "SF Mono", "Roboto Mono", Menlo, monospace;
    font-size: 12px;
    color: #D7E1F1;
    line-height: 1.55;
  }
  .code .hl { color: #5BE3B3; font-weight: 700; }
  .code .dim { color: #6E788B; }
  .kbd {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 8px;
    background: #272D3A;
    border: 1px solid #3D4659;
    color: #FFFFFF;
    font-size: 12px;
    font-weight: 700;
    vertical-align: middle;
  }
  .tip {
    margin-top: 18px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid #262B36;
    border-radius: 16px;
    padding: 14px 18px;
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 13.5px;
    color: #CFD6E3;
    line-height: 1.45;
  }
  .tip strong { color: #FFFFFF; }
  .tip-badge {
    flex-shrink: 0;
    padding: 4px 10px;
    border-radius: 999px;
    background: #252B37;
    color: #6EE7BE;
    font-size: 12px;
    font-weight: 800;
  }
  .menubar {
    margin-top: 12px;
    background: #0B0D12;
    border: 1px solid #2C3342;
    border-radius: 14px;
    padding: 10px 14px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    color: #9AA4B7;
  }
  .menubar-right {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .alt-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: #39D39F;
    color: #081510;
    font-weight: 900;
    font-size: 13px;
    box-shadow: 0 0 0 3px rgba(57, 211, 159, 0.25);
  }
  .menu-drop {
    margin-top: 8px;
    margin-left: auto;
    width: 280px;
    background: #1E232E;
    border: 1px solid #353D4E;
    border-radius: 14px;
    padding: 6px;
    box-shadow: 0 12px 26px rgba(0,0,0,0.45);
  }
  .menu-item {
    padding: 8px 12px;
    border-radius: 9px;
    font-size: 13px;
    color: #C7CFDD;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .menu-item.active {
    background: #2B7BFF;
    color: #FFFFFF;
    font-weight: 700;
  }
  .qr-term {
    margin-top: 12px;
    background: #0B0D11;
    border: 1px solid #262C38;
    border-radius: 16px;
    padding: 14px 16px;
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .qr-term-text {
    font-family: "SF Mono", "Roboto Mono", Menlo, monospace;
    font-size: 12px;
    color: #CFD8E8;
    line-height: 1.6;
  }
  .phone {
    margin-top: 12px;
    background: #0B0D12;
    border: 2px solid #2D3443;
    border-radius: 24px;
    padding: 14px;
  }
  .phone-notch {
    width: 76px;
    height: 16px;
    border-radius: 999px;
    background: #1B202A;
    margin: 0 auto 12px auto;
  }
  .ios-nav {
    font-size: 14px;
    font-weight: 800;
    color: #FFFFFF;
    margin-bottom: 10px;
    text-align: center;
  }
  .ios-group {
    background: #171B23;
    border: 1px solid #282F3C;
    border-radius: 14px;
    overflow: hidden;
  }
  .ios-row {
    padding: 11px 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
    color: #E2E7F0;
    border-bottom: 1px solid #232936;
  }
  .ios-row:last-child { border-bottom: none; }
  .ios-row .muted { color: #8A95A8; font-size: 12px; }
  .ios-action {
    margin-top: 10px;
    background: rgba(43, 123, 255, 0.16);
    border: 1.5px solid #3B89FF;
    border-radius: 14px;
    padding: 11px 14px;
    text-align: center;
    color: #7BB6FF;
    font-size: 13.5px;
    font-weight: 800;
  }
  .toggle-on {
    width: 42px;
    height: 24px;
    border-radius: 999px;
    background: #34C759;
    padding: 2px;
    display: flex;
    justify-content: flex-end;
    align-items: center;
  }
  .toggle-knob {
    width: 20px;
    height: 20px;
    border-radius: 999px;
    background: #FFFFFF;
  }
  .reticle-stage {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 8px 0 4px 0;
  }
  .reticle-box {
    padding: 10px;
    border-radius: 20px;
    border: 2.5px solid #39D39F;
    background: rgba(57, 211, 159, 0.08);
    box-shadow: 0 0 24px rgba(57, 211, 159, 0.2);
  }
  .ios-alert {
    background: #1D222C;
    border: 1px solid #384154;
    border-radius: 18px;
    overflow: hidden;
    text-align: center;
    margin-top: 10px;
  }
  .ios-alert-body {
    padding: 12px 14px;
  }
  .ios-alert-title {
    font-size: 13.5px;
    font-weight: 800;
    color: #FFFFFF;
    margin-bottom: 4px;
  }
  .ios-alert-desc {
    font-size: 11.5px;
    color: #9AA4B7;
    line-height: 1.4;
  }
  .ios-alert-btns {
    display: grid;
    grid-template-columns: 1fr 1fr;
    border-top: 1px solid #303848;
  }
  .ios-alert-btn {
    padding: 9px 8px;
    font-size: 13px;
    color: #8A95A8;
    font-weight: 600;
  }
  .ios-alert-btn.allow {
    border-left: 1px solid #303848;
    background: rgba(57, 211, 159, 0.16);
    color: #5BE3B3;
    font-weight: 800;
  }
  .feature-row {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 10px;
    margin-top: 12px;
  }
  .feature-chip {
    background: #171B23;
    border: 1px solid #2A3140;
    border-radius: 14px;
    padding: 10px 8px;
    text-align: center;
  }
  .feature-chip .f-title {
    font-size: 12.5px;
    font-weight: 800;
    color: #FFFFFF;
    margin-bottom: 3px;
  }
  .feature-chip .f-desc {
    font-size: 11px;
    color: #9AA4B7;
  }
  .chat-bubble-user {
    background: #272D3A;
    color: #FFFFFF;
    border-radius: 14px 14px 4px 14px;
    padding: 9px 12px;
    font-size: 12px;
    margin-left: 44px;
    margin-bottom: 8px;
  }
  .chat-bubble-ai {
    background: #171B23;
    border: 1px solid #2A3140;
    color: #DCE3EF;
    border-radius: 14px 14px 14px 4px;
    padding: 10px 12px;
    font-size: 12px;
    line-height: 1.45;
  }
`;

const cards = [
  {
    name: 'install-overview.png',
    height: 495,
    html: `
      <div class="canvas">
        <div class="card">
          <div class="header">
            <div class="brand">
              <img src="${iconUri}" alt="Milo" />
              <div>
                <div class="kicker">MILO IPHONE NATIVE APP</div>
                <h1>누구나 3분 만에 끝내는 아이폰 설치 가이드</h1>
              </div>
            </div>
            <div class="pill">QR 1초 연결 · 파일 옮기기 없음</div>
          </div>

          <div class="grid-4">
            <div class="box">
              <div class="num">1</div>
              <h2>아이폰에 앱 설치</h2>
              <p>USB로 아이폰을 연결하고 <b>AltServer</b>에서 <span class="kbd">⌥</span> 클릭 → <b>Milo-unsigned.ipa</b>를 10초 만에 넣습니다.</p>
            </div>
            <div class="box">
              <div class="num">2</div>
              <h2>1회 신뢰 켜기</h2>
              <p>아이폰 <b>설정 → VPN 및 기기 관리</b>에서 내 계정을 <b>신뢰</b>하고, iOS 16+라면 <b>개발자 모드</b>를 켭니다.</p>
            </div>
            <div class="box accent">
              <div class="num teal">3</div>
              <h2>QR 코드 1초 스캔</h2>
              <p>PC에서 <b>npm run pair:iphone</b>을 실행해 뜬 QR을 <b>아이폰 카메라</b>나 Milo 앱으로 비추면 인증서 자동 완료!</p>
            </div>
            <div class="box">
              <div class="num">4</div>
              <h2>알림 허용 &amp; 끝!</h2>
              <p>자동 연결 직후 뜨는 iOS 알림 팝업에서 <b>허용</b>만 한 번 누르면 네이티브 진동·완료 알람까지 모두 끝납니다.</p>
            </div>
          </div>

          <div class="tip">
            <span class="tip-badge">왜 QR 연결인가요?</span>
            <div>복잡한 <strong>.mobileconfig 파일 찾기·AirDrop 전송이 전혀 필요 없습니다.</strong> AES-256-GCM 1회용 암호화 채널로 같은 Wi-Fi에서 1초 만에 안전하게 연결됩니다.</div>
          </div>
        </div>
      </div>
    `
  },
  {
    name: 'install-step1-mac.png',
    height: 575,
    html: `
      <div class="canvas">
        <div class="card">
          <div class="header">
            <div class="brand">
              <img src="${iconUri}" alt="Milo" />
              <div>
                <div class="kicker">STEP 1 · MAC / PC</div>
                <h1>AltServer로 아이폰에 Milo 앱 넣기</h1>
              </div>
            </div>
            <div class="pill gold">USB 케이블 연결</div>
          </div>

          <div class="grid-2">
            <div class="box">
              <div class="num">1-A</div>
              <h2>AltServer 설치 &amp; 실행</h2>
              <p>Mac 터미널에서 AltServer를 한 번만 설치합니다. (Windows는 altstore.io 또는 Sideloadly 사용)</p>
              <div class="code">
                <span class="dim"># Mac 기준 1줄 설치</span><br/>
                <span class="hl">brew install --cask altserver</span><br/>
                <span class="hl">open -a AltServer</span>
              </div>
              <p style="margin-top: 10px; font-size: 12px; color: #8A95A8;">
                * 아이폰을 USB로 꽂고 잠금을 푼 뒤 "이 컴퓨터 신뢰"를 눌러주세요.
              </p>
            </div>

            <div class="box accent">
              <div class="num teal">1-B</div>
              <h2><span class="kbd">⌥ Option</span> 클릭으로 바로 설치</h2>
              <p>Mac 상단 메뉴바의 AltServer 아이콘(◆)을 <span class="kbd">⌥</span> 키를 누른 채 클릭하세요.</p>

              <div class="menubar">
                <span> &nbsp;Finder &nbsp;File &nbsp;Edit</span>
                <div class="menubar-right">
                  <span class="kbd">⌥ + 클릭</span>
                  <span class="alt-icon">◆</span>
                  <span>17:30</span>
                </div>
              </div>

              <div class="menu-drop">
                <div class="menu-item active">
                  <span>Sideload .ipa...</span>
                  <span>▶ 내 iPhone</span>
                </div>
                <div class="menu-item">
                  <span>Install AltStore</span>
                  <span style="color:#7C869A">7일 자동갱신용</span>
                </div>
                <div class="menu-item">
                  <span>Milo-unsigned.ipa 선택 → Apple ID 로그인</span>
                </div>
              </div>
            </div>
          </div>

          <div class="tip">
            <span class="tip-badge">7일 자동 갱신 팁</span>
            <div>무료 Apple ID는 7일마다 재서명이 필요합니다. <strong>Install AltStore</strong>로 AltStore를 먼저 깔아두고 설치하면 같은 Wi-Fi에서 자동 갱신됩니다.</div>
          </div>
        </div>
      </div>
    `
  },
  {
    name: 'install-step2-trust.png',
    height: 555,
    html: `
      <div class="canvas">
        <div class="card">
          <div class="header">
            <div class="brand">
              <img src="${iconUri}" alt="Milo" />
              <div>
                <div class="kicker">STEP 2 · IPHONE SETTINGS (최초 1회)</div>
                <h1>아이폰에서 개발자 앱 신뢰 &amp; 개발자 모드 켜기</h1>
              </div>
            </div>
            <div class="pill blue">처음 딱 한 번만 설정</div>
          </div>

          <div class="grid-2">
            <div class="box">
              <div class="num">2-A</div>
              <h2>개발자 앱 "신뢰" 누르기</h2>
              <p>설치 직후 앱이 안 열리면 아래 경로에서 내 Apple ID를 한 번 신뢰해 주세요.</p>
              <div class="phone">
                <div class="phone-notch"></div>
                <div class="ios-nav">설정 → 일반 → VPN 및 기기 관리</div>
                <div class="ios-group">
                  <div class="ios-row">
                    <span>개발자 앱</span>
                    <span class="muted">Apple ID 이메일</span>
                  </div>
                  <div class="ios-row">
                    <span>Milo</span>
                    <span class="muted">확인되지 않음</span>
                  </div>
                </div>
                <div class="ios-action">"내 Apple ID" 신뢰하기 → 신뢰</div>
              </div>
            </div>

            <div class="box">
              <div class="num">2-B</div>
              <h2>개발자 모드 켜기 (iOS 16 이상)</h2>
              <p>"개발자 모드 필요" 안내가 뜨면 스위치를 켜고 아이폰을 한 번 재시동합니다.</p>
              <div class="phone">
                <div class="phone-notch"></div>
                <div class="ios-nav">설정 → 개인정보 보호 및 보안</div>
                <div class="ios-group">
                  <div class="ios-row">
                    <span>위치 서비스 / 보안</span>
                    <span class="muted">›</span>
                  </div>
                  <div class="ios-row" style="background: rgba(52, 199, 89, 0.12);">
                    <span style="font-weight: 800; color: #FFFFFF;">개발자 모드</span>
                    <div class="toggle-on"><div class="toggle-knob"></div></div>
                  </div>
                </div>
                <div class="ios-action" style="background: rgba(52, 199, 89, 0.14); border-color: #34C759; color: #74E893;">
                  재시동 후 "켜기" 확인하면 완료!
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  },
  {
    name: 'install-step3-launch.png',
    height: 605,
    html: `
      <div class="canvas">
        <div class="card">
          <div class="header">
            <div class="brand">
              <img src="${iconUri}" alt="Milo" />
              <div>
                <div class="kicker">STEP 3 &amp; 4 · 1-SECOND QR PAIRING</div>
                <h1>QR 코드 1초 스캔 → 알림 "허용" 누르면 끝!</h1>
              </div>
            </div>
            <div class="pill">AES-256-GCM 1회용 암호화</div>
          </div>

          <div class="grid-2">
            <div class="box accent">
              <div class="num teal">3</div>
              <h2>PC에서 QR 띄우고 카메라로 스캔</h2>
              <p>프로필이 있는 PC 터미널에서 명령어 1줄을 치고, 아이폰 <b>기본 카메라</b> 또는 <b>Milo 앱</b>으로 비추세요.</p>
              <div class="qr-term">
                ${mockQrSvg}
                <div class="qr-term-text">
                  <div style="color:#6E788B;"># PC 터미널</div>
                  <div style="color:#5BE3B3; font-weight:800;">npm run pair:iphone</div>
                  <div style="margin-top:6px; font-size:11px; color:#9AA4B7;">
                    • 같은 Wi-Fi에서 1초 연결<br/>
                    • 1회 사용 즉시 폐기<br/>
                    • 파일 복사/전송 불필요
                  </div>
                </div>
              </div>
              <div class="phone" style="margin-top: 12px; padding: 12px;">
                <div class="reticle-stage">
                  <div class="reticle-box" style="padding: 8px 16px; border-radius: 14px;">
                    <span style="font-size: 12.5px; font-weight: 800; color: #5BE3B3;">Milo에서 열기 · QR 인식 완료 ✓</span>
                  </div>
                </div>
              </div>
            </div>

            <div class="box">
              <div class="num">4</div>
              <h2>알림 "허용" 1번 → 바로 시작!</h2>
              <p>QR 스캔 즉시 자동 연결되고 iOS 알림 팝업이 뜹니다. <b>허용</b>만 누르면 설정이 모두 끝납니다.</p>
              <div class="phone">
                <div class="phone-notch"></div>
                <div class="ios-alert" style="margin-top:0; margin-bottom:10px;">
                  <div class="ios-alert-body">
                    <div class="ios-alert-title">"Milo"에서 알림을 보내고자 합니다.</div>
                    <div class="ios-alert-desc">작업 완료·실패 시 사운드와 진동으로 알려드립니다.</div>
                  </div>
                  <div class="ios-alert-btns">
                    <div class="ios-alert-btn">허용 안 함</div>
                    <div class="ios-alert-btn allow">허용 ✓</div>
                  </div>
                </div>
                <div class="chat-bubble-ai">
                  <b style="color:#5BE3B3;">✓ 연결됨</b> · 이제 앱 보관함에서 바로 Milo를 쓰세요!
                </div>
                <div class="feature-row">
                  <div class="feature-chip">
                    <div class="f-title">초고속 캐시</div>
                    <div class="f-desc">gzip · 304 캐시</div>
                  </div>
                  <div class="feature-chip">
                    <div class="f-title">Taptic 진동</div>
                    <div class="f-desc">네이티브 즉시 반응</div>
                  </div>
                  <div class="feature-chip">
                    <div class="f-title">완료 알람</div>
                    <div class="f-desc">탭하면 세션 직행</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `
  }
];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-guide-'));
try {
  for (const card of cards) {
    const htmlFile = path.join(tmpDir, `${card.name}.html`);
    const outFile = path.join(outDir, card.name);
    const doc = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>${sharedCss}</style></head><body>${card.html}</body></html>`;
    fs.writeFileSync(htmlFile, doc, 'utf8');

    execFileSync(chromeBin, [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--default-background-color=00000000',
      '--force-device-scale-factor=2',
      `--window-size=960,${card.height}`,
      `--screenshot=${outFile}`,
      `file://${htmlFile}`
    ], { stdio: 'pipe' });

    const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1);
    console.log(`Rendered ${card.name} (${sizeKb} KB)`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
