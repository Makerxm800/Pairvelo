<p align="center">
  <img src="docs/icon.png" width="128" alt="Pairvelo icon">
</p>

<h1 align="center">Pairvelo</h1>

<p align="center"><strong>Pair. Control. Locally.</strong></p>

<p align="center">
  Free remote control for your own devices on your own Wi-Fi.<br>
  Windows, macOS and Linux. No account, no cloud, no subscription.
</p>

<p align="center">
  <img src="docs/screenshots/hero.png" width="640" alt="Pairvelo home screen">
</p>

## Download

Get the latest build from the Releases page:

- **Windows** — `Pairvelo-…-Windows-Setup.exe` (installer) or `Pairvelo-…-Windows-Portable.exe`
- **macOS** — `Pairvelo-…-macOS-arm64.dmg` (Apple Silicon) or `Pairvelo-…-macOS-x64.dmg` (Intel)
- **Linux** — `Pairvelo-…-Linux-x64.AppImage` or `Pairvelo-…-Linux-x64.deb`

> Windows and macOS builds are not code-signed yet, so Windows SmartScreen /
> macOS Gatekeeper may warn on first launch. Only download Pairvelo from this
> repository's Releases page.

## How it works

1. Open Pairvelo on both computers (same Wi-Fi / local network).
2. On the computer you want to control, leave **Share this device** on and
   read its 6-digit pairing code.
3. On the other computer, pick the device from the list (it appears
   automatically) or type its IP address, enter the code, and Connect.
4. The other computer shows an **Accept / Decline** prompt. Nothing happens
   until someone there presses Accept.

During a session the controlled device shows a red banner with a Stop button
the whole time. The pairing code changes every 5 minutes and after every
session, and repeated wrong codes are locked out. The code itself is never
stored.

**Reconnecting is easy:** after a first accepted pairing, the device is saved
under **Saved devices** (you can also add devices manually by name + IP, up
to 50, and rename or remove them). One tap on **Reconnect** pairs again
without typing the code, using a per-device trusted token: the token is
stored locally on the controlling device, only its hash is kept on the
controlled device, it rotates after every accepted session, and it never
crosses the network in the clear. The controlled device **still shows
Accept / Decline every time** — there is no silent or unattended control.
Trust can be revoked any time in the gear-button settings popup
(**Trusted devices → Revoke**); after that, reconnecting asks for the
pairing code again.

## Features

- **Saved devices** with live Online / Sharing off / Not seen status and
  one-tap trusted reconnect (Accept still required every session), plus
  manual add by name + IP
- **Auto-discovery** of Pairvelo devices on the LAN, plus manual IP fallback.
  Devices announce their name on the LAN even with sharing off (so saved
  devices can show "Sharing off"), but cannot be controlled until Share
  is turned on
- **Live screen** over WebRTC with quality presets (Low 540p → Max native)
  that really change resolution, frame rate and bitrate, plus live
  fps / bitrate / latency stats
- **Real mouse + keyboard**: move, click, right-click, drag, scroll, full
  keyboard including modifiers and shortcuts
- **Clipboard** send/receive (text, 32 KB max), can be turned off
- **View-only mode**, multi-monitor display picker, fullscreen
- **One controller at a time**, visible session banner, instant Stop
- **Encrypted end to end**: signaling uses X25519 + the pairing code as a
  pre-shared key + AES-256-GCM; video/input run over WebRTC DTLS. The code
  is never sent in the clear.
- **No silent control**: every session needs the code (or a trusted token
  from a previous accepted pairing) *and* an Accept on the device being
  controlled. There is no unattended mode.

## Honest limits

- **Local network only.** Controlling a device over the internet / from
  outside your home is not in this version — that's what makes it free and
  private (no servers at all).
- **iPhone/iPad cannot be controlled** — Apple blocks that for normal apps.
  Android is not supported in this version.
- **Windows** login and UAC secure screens cannot be controlled remotely.
  Allow Pairvelo through Windows Firewall on private networks when asked.
- **macOS** needs Screen Recording + Accessibility permission to share and
  be controlled (the gear button → Permissions & help in the app opens the
  right pages).
- **Linux**: X11 works directly. On Wayland your desktop shows its own
  screen-picker, and input control depends on compositor support — some
  compositors (e.g. GNOME) block it, and the session stays view-only.
- Guest Wi-Fi / router "AP isolation" can block device-to-device traffic.

## Build from source

Requirements: Node.js 20+, Rust (stable), and on Linux the usual Electron
build libraries.

```bash
npm install
npm run build:helper   # builds the Rust input helper into helper/dist/
npm test               # unit + integration tests
npm start              # run the app
npm run dist:linux     # or dist:win / dist:mac
```

The native input helper (`helper/`, Rust + [enigo](https://crates.io/crates/enigo))
accepts a fixed command set over newline-JSON on stdin; every network message
is strictly validated in the app and again in the helper.

## License

MIT — free for everyone. See [LICENSE](LICENSE).
