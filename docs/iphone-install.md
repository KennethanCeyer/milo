# iPhone Native App Install Guide

Install and pair the native Milo iOS client in under 3 minutes without transferring `.mobileconfig` files manually. A single encrypted QR scan imports your client certificate, unlock key, and server configuration straight into the [iOS Keychain](https://developer.apple.com/documentation/security/keychain_services).

![Milo iPhone 3 minute install overview](./images/install-overview.png)

## Prerequisites

Make sure you have the following ready before starting:

- An iPhone running iOS 15 or later and a USB cable
- A Mac or Windows PC (a free Apple ID is sufficient)
- The latest `Milo-unsigned.ipa` artifact from [GitHub Actions (Build iOS Native App)](../../actions/workflows/build-ios.yml)

## Step 1: Sideload Milo with AltServer

Install [AltServer](https://altstore.io/) on your computer and transfer `Milo-unsigned.ipa` to your iPhone over USB.

![Step 1 sideload Milo with AltServer](./images/install-step1-mac.png)

1. Install and launch AltServer:
   - **macOS**:
     ```bash
     brew install --cask altserver && open -a AltServer
     ```
   - **Windows**: Install [AltServer](https://altstore.io/) or [Sideloadly](https://sideloadly.io/).
2. Connect your iPhone over USB, unlock the screen, and tap **Trust** if prompted.
3. On macOS, hold the `Option` key and click the AltServer icon in the top menu bar.
4. Select **Sideload `.ipa`... -> Your iPhone**, choose `Milo-unsigned.ipa`, and sign in with your Apple ID (including two-factor verification). Installation completes in roughly 10 seconds.

> **7 day auto-refresh tip for free Apple IDs**
> Apps signed with a free Apple ID expire after 7 days unless refreshed. If you install [AltStore](https://altstore.io/) on your iPhone first via **Install AltStore -> Your iPhone** and sideload `Milo-unsigned.ipa` through AltStore, it refreshes automatically whenever your phone and computer share the same Wi-Fi network.

## Step 2: Trust the Developer Profile and Enable Developer Mode

iOS requires two one-time toggles before launching a sideloaded app.

![Step 2 trust developer app and enable Developer Mode](./images/install-step2-trust.png)

1. **Trust your developer certificate**:
   - Open **Settings -> General -> VPN & Device Management**.
   - Select your Apple ID under **Developer App** and tap **Trust**.
2. **Enable Developer Mode (iOS 16 or later)**:
   - Open **Settings -> Privacy & Security -> Developer Mode**.
   - Toggle **Developer Mode** on, restart your iPhone when prompted, and confirm activation after reboot.

## Step 3: Pair Over Encrypted QR and Enable Alerts

Once the app opens, pair your client certificate and unlock key over local Wi-Fi in one scan.

![Step 3 scan QR code and allow notifications](./images/install-step3-launch.png)

1. Connect your iPhone and the workstation that ran provisioning to the same Wi-Fi network.
2. Start the one-time pairing server from your workstation terminal:
   ```bash
   npm run pair:iphone
   ```
   If your profile is stored in a custom directory, pass its path explicitly (`npm run pair:iphone -- <path/to/milo-iphone.mobileconfig>`).
3. Scan the terminal QR code using either method:
   - Point the built-in iOS **Camera** app at the QR code and tap the **Open in Milo** banner.
   - Open **Milo**, tap **Pair via QR Code**, and scan the screen.
4. Milo decrypts the profile in memory, stores your mTLS certificate and unlock key in the iOS Keychain, and connects to your daemon automatically.
5. Tap **Allow** on the iOS notifications prompt to enable native [Taptic Engine](https://developer.apple.com/design/human-interface-guidelines/playing-haptics) feedback, completion alerts, and deep-link navigation straight to the finished session.

## Security and Frequently Asked Questions

- **Is transferring the client certificate over local Wi-Fi safe?**
  Yes. Your workstation encrypts the profile in memory with an ephemeral 256 bit [AES-256-GCM](https://en.wikipedia.org/wiki/Galois/Counter_Mode) key. The decryption key appears only inside the QR code on your screen and is never sent over the network. As soon as your iPhone downloads the ciphertext once, the workstation clears memory and shuts down the pairing server (or expires automatically after 3 minutes if unused).
- **What if my phone and workstation cannot share the same Wi-Fi network?**
  You can embed the [`.mobileconfig`](https://developer.apple.com/documentation/devicemanagement) profile into the `.ipa` beforehand with [inject-profile-ipa.sh](../infra/iphone/inject-profile-ipa.sh) or [inject-profile-ipa.ps1](../infra/iphone/inject-profile-ipa.ps1), or import the profile file directly inside the app.
- **Do I need to reinstall the iOS app when the web interface changes?**
  No. The native [Capacitor](https://capacitorjs.com/) shell loads the latest mobile web bundle directly from your daemon with `gzip`, `ETag` (`304`), and disk caching, so server-side UI updates appear automatically without re-sideloading.
