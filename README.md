# dsh-yscreen

![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg) ![Version](https://img.shields.io/badge/version-v1.6.2-blue.svg) ![Android 12+](https://img.shields.io/badge/Android-12%2B-green.svg) ![Shizuku required](https://img.shields.io/badge/Shizuku-required-orange.svg)

![dsh-yscreen banner](https://raw.githubusercontent.com/xhlq-x/dsh-yscreen/main/docs/dsh-yscreen-banner_1_sjxz.png)

English | [简体中文](README.zh-CN.md)

Android 12+ background virtual display plugin for **DeepSeek Harness (DSH)**. It lets an AI operate apps on a secondary virtual display — **without taking over the phone's main screen and without Android 14's display APIs**.

Powered by **Shizuku** (`uid=2000` shell daemon `Vs12Daemon` v7 on `127.0.0.1:18260`) plus a resident accessibility service `UiDump` v9 (`127.0.0.1:18261`).

> Topic: `dsh-plugin` · License: MIT

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

## Highlights

1. **Tree-First (10x+ token savings)**
   - `UiDump` emits compact accessibility nodes (short class names, omitted falsy fields, `viewId`/`scrollable`/`selected`/`checked`, display-native center coordinates `@x,y`, package name).
   - `open` / `tap` / `tap_text` / `swipe` / `key` / `batch` return a compact text node tree by default (e.g. ~450 chars ≈ 150 tokens for a Settings page) instead of a screenshot.
   - Automatic screenshot fallback only when the tree is empty/sparse (canvas/WebView) or a step fails. `screenshot:true` or `vscreen_screen` always returns an image.
   - Node version snapshots are tracked **per `displayId`**, so multiple slots/agents don't invalidate each other's caches.

2. **Fewer steps, no blind sleeps**
   - Re-opening an already-open app reuses the existing virtual-display task (skips the ~2.6s pendingIntent cold launch).
   - Coordinate taps prefer accessibility `tapAt` (`ACTION_CLICK` on the innermost clickable node, refusing editable fields so the soft keyboard never pops onto the main screen).
   - `vscreen_batch` supports `expect` (auto-wait for text after an action), `thenText` (immediately tap a follow-up button), `back:true` (safe back), and `waitForText` with `gone:true`. Server-side `waitText` polls in-process every 130ms.

## Prerequisites

- Android 12+ device (tested in a proot-based DSH mobile environment).
- **Shizuku** installed and running, with shell authorization granted to the DSH Android Shell channel (`android_shell`).
- Node.js >= 18, DSH with `@deepseek-ai/dsh` (tested against DSH `0.3.0-rc.2`).
- Optional: DSH native image library (`sharp`, resolved from host DSH if present) for image resizing.
- No root required. Shizuku shell access (`uid=2000`) is enough, and the main screen is never taken over (`displayId<=0` is refused in both JS and Java layers).
- Battery/compatibility: the virtual display auto-releases after 3 minutes idle. Some apps block secondary displays or use secure windows (screenshots may come back black; the accessibility tree usually still works). OEM ROM background limits vary — keep Shizuku running.

## Install

From GitHub (no build step required; prebuilt dex files are included):

```sh
dsh plugin --profile web add github:xhlq-x/dsh-yscreen
```

Local directory (development):

```sh
dsh plugin --profile web add /path/to/dsh-yscreen
```

The package declares `dsh.bundle.patch` (`cordis.patch.yml`), which inserts the plugin row `vscreen12` automatically.

## Tools (11)

| Tool | Description |
|---|---|
| `vscreen_open` | Open an app on the virtual display (reuses running tasks, returns compact tree by default) |
| `vscreen_screen` | Explicit screenshot (always image + compact tree) |
| `vscreen_tap` | Tap by coordinates (`coordSpace:"display"` for tree `@x,y` coordinates) |
| `vscreen_tap_text` | Tap by text / `setText` (supports Chinese) / `scrollTo` |
| `vscreen_batch` | Multi-step sequences with `expect` / `thenText` linkage; screenshot on failure |
| `vscreen_swipe` | Swipe on a virtual display slot |
| `vscreen_key` | `code:4` safe back (keys that would target the main screen are blocked) |
| `vscreen_exec` | Run shell commands as `uid=2000` via daemon |
| `vscreen_status` | Daemon/UI service status and slot info |
| `vscreen_stop` | Release virtual displays and stop slot apps |
| `vscreen_clean` | Clean plugin-managed temporary screenshots / attachments |

## Configuration (Environment Variables)

| Variable | Default | Purpose |
|---|---|---|
| `VSCREEN12_UI_SERVICE` | `1` | Set `0` to disable the resident `UiDump` service |
| `VSCREEN12_UI_PORT` | `18261` | Loopback port for `UiDump` |
| `VSCREEN12_PORT` | `18260` | Loopback port for `Vs12Daemon` |
| `VSCREEN12_DIRECT_CLICK` | `1` | Set `0` to disable direct accessibility clicks |
| `VSCREEN12_TREE_OPEN_WAIT_MS` | `1500` | Max wait for UI tree readiness on cold `vscreen_open` |
| `VSCREEN12_TOKEN_FILE` | `$DSH_HOME/dsh-go/vscreen12-token` | Private token file path (0600) |
| `VSCREEN12_STAGE_DIR` | `/sdcard/Download/DSH-Go/vscreen12-plugin` | Shared-storage staging dir (dex SHA-256 verified) |

## Security

- Both daemons bind to `127.0.0.1` and authenticate requests with an `X-Token` header. The token lives only in the app's private directory (0600), never in plaintext on `/sdcard`.
- Main display (`displayId=0`) operations and global keys (`HOME`, power, volume, `Enter`) are blocked on both the JS and Java layers to protect your foreground screen.
- Bundled `.dex` files are SHA-256 verified before being copied into `/data/local/tmp/vs12/` (0700, `shell`-owned).
- See [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) for the full trust boundary — **`vscreen_exec` grants `uid=2000` shell capability; anyone holding the token controls the shell daemon**.

## Development & Rebuilding DEX

Sources are in `daemon/Vs12Daemon.java` and `daemon/UiDump.java` (`package dsh`).

```bash
# Run offline unit tests (9/9)
npm test

# Rebuild uiautomator-dump.dex (download r8-9.6.3.jar separately from Google Maven)
javac -source 8 -target 8 -bootclasspath /path/to/android-23/android.jar \
  -cp /path/to/android-23/android.jar -d /tmp/uidump-classes daemon/UiDump.java
java -cp r8-9.6.3.jar com.android.tools.r8.D8 --release --min-api 23 \
  --lib /path/to/android-23/android.jar --output /tmp/uidump-dex $(find /tmp/uidump-classes -name '*.class')
cp /tmp/uidump-dex/classes.dex daemon/uiautomator-dump.dex
```
