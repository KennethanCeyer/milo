# Milo 아이폰 네이티브 앱 설치 가이드

처음 설치하는 분도 **그림만 보고 3분 안에** 따라 할 수 있도록 정리한 가이드입니다.  
복잡한 `.mobileconfig` 파일을 아이폰으로 옮길 필요 없이 **QR 코드 1초 스캔**으로 인증서와 알림 설정까지 한 번에 끝납니다.

![Milo 아이폰 3분 설치 가이드 한눈에 보기](./images/install-overview.png)

---

## 준비물

- 아이폰 (iOS 15 이상) + USB 케이블
- Mac 또는 Windows PC (무료 Apple ID면 충분합니다)
- 최신 **`Milo-unsigned.ipa`** 파일 ([GitHub Actions → Build iOS Native App](../../actions/workflows/build-ios.yml)에서 다운로드)

---

## STEP 1 · AltServer로 아이폰에 Milo 앱 넣기

![STEP 1 AltServer로 아이폰에 Milo 앱 설치](./images/install-step1-mac.png)

1. **AltServer 설치 및 실행**
   - **Mac**:
     ```bash
     brew install --cask altserver && open -a AltServer
     ```
   - **Windows**: [AltServer 공식 사이트](https://altstore.io/) 또는 [Sideloadly](https://sideloadly.io/) 설치
2. 아이폰을 **USB 케이블로 연결**하고 잠금을 풉니다. (*"이 컴퓨터를 신뢰하겠습니까?"*가 뜨면 **신뢰** 선택)
3. Mac 상단 메뉴바의 **AltServer 아이콘(◆)** 을 **`⌥ Option` 키를 누른 채 클릭**합니다.
4. **Sideload `.ipa`... → 내 iPhone**을 선택하고 **`Milo-unsigned.ipa`** 를 고른 뒤 본인 Apple ID로 로그인(2FA)하면 10초 만에 설치됩니다.

> **7일 자동 갱신 팁 (무료 Apple ID)**  
> 무료 Apple ID로 설치한 앱은 7일마다 재서명이 필요합니다. 메뉴바 AltServer에서 **Install AltStore → 내 iPhone**으로 AltStore를 먼저 깔아두고 설치하면 같은 Wi-Fi에서 자동으로 갱신됩니다.

---

## STEP 2 · 아이폰에서 개발자 앱 신뢰 & 개발자 모드 켜기 (최초 1회)

![STEP 2 아이폰 설정에서 개발자 앱 신뢰 및 개발자 모드 켜기](./images/install-step2-trust.png)

설치 직후 앱이 안 열리면 아래 두 가지만 **처음 딱 한 번** 켜주세요.

1. **개발자 앱 신뢰**
   - 아이폰 **설정 → 일반 → VPN 및 기기 관리**
   - **개발자 앱** 아래 본인 Apple ID 선택 → **"신뢰"** 버튼 탭
2. **개발자 모드 켜기 (iOS 16 이상)**
   - 아이폰 **설정 → 개인정보 보호 및 보안 → 개발자 모드**
   - 스위치를 **켜기(초록색)** → 안내에 따라 재시동 후 **켜기** 확인

---

## STEP 3 & 4 · QR 코드 1초 스캔 → 알림 "허용" 누르면 끝!

![STEP 3 & 4 QR 코드 1초 스캔 및 알림 허용](./images/install-step3-launch.png)

1. 아이폰과 PC(서버를 프로비저닝한 PC)를 **같은 Wi-Fi**에 연결합니다.
2. PC 터미널에서 아래 명령어 1줄을 실행하면 화면에 **QR 코드**가 나타납니다:
   ```bash
   npm run pair:iphone
   ```
   *(프로필 파일이 다른 경로에 있다면 `npm run pair:iphone -- <경로/milo-iphone.mobileconfig>`)*
3. 아래 둘 중 편한 방법으로 QR 코드를 찍으세요:
   - **아이폰 기본 카메라**로 QR 비추기 → 상단 **`Milo에서 열기`** 배너 탭
   - **Milo 앱** 실행 → 흰색 **`QR 코드로 1초 연결`** 버튼 탭 후 비추기
4. 암호화된 프로필이 1초 만에 Keychain에 저장되고 서버에 자동 연결됩니다.
5. 바로 뜨는 iOS 시스템 팝업에서 **`허용`** 을 한 번 누르면 **네이티브 Taptic 진동 + 완료 알람 + 알림 탭 시 해당 세션 직행**까지 모든 설정이 끝납니다!

---

## 보안 & 자주 묻는 질문 (FAQ)

- **Q. Wi-Fi로 인증서를 주고받아도 안전한가요?**  
  네! 프로필은 PC 메모리에서 **AES-256-GCM 256비트 키**로 암호화되어 전송되며, 복호화 키는 오직 화면의 QR 코드에만 들어있어 네트워크로 절대 전송되지 않습니다. 아이폰이 1번 받아가는 즉시 메모리에서 폐기되고 서버가 자동 종료됩니다(미사용 시 3분 자동 만료).
- **Q. 같은 Wi-Fi를 쓸 수 없는 환경이라면요?**  
  로컬에서 `.ipa`에 프로필을 미리 합치는 스크립트([inject-profile-ipa.sh](../infra/iphone/inject-profile-ipa.sh) / [inject-profile-ipa.ps1](../infra/iphone/inject-profile-ipa.ps1)) 또는 앱 내 **프로필 파일(`.mobileconfig`) 직접 선택** 버튼을 사용할 수 있습니다.
- **Q. 나중에 웹 UI가 개선되면 앱을 다시 설치해야 하나요?**  
  아니요! 네이티브 앱은 서버의 최신 웹 UI를 초고속 캐시(`gzip` + `ETag/304` + 디스크 캐시)로 바로 불러오므로, 서버에 새 버전을 배포하면 아이폰 앱을 재설치하지 않아도 즉시 반영됩니다.
