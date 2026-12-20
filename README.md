# companion-module-novastar-vx-pro

Bitfocus Companion module for **Novastar VX Pro-series** LED video processors — controls the device via its embedded Unico HTTP API on port 19999.

Tested on **VX400 Pro** (firmware V1.3.0, Unico V2.2.B1). Likely works on **VX600 Pro / VX1000 Pro / VX2000 Pro** since they share the Unico stack, but this is unverified — reports welcome.

## Features

**Actions**
- **Recall preset** — dropdown of live presets fetched from the device
- **FTB (Fade to Black)** — On / Off / Toggle, per-screen or all, with fade time
- **Freeze** — On / Off / Toggle, per-screen or all
- **Standby** — On / Off / Toggle for the whole device (output goes black while in standby)
- **Set brightness** — 0–100%, per-screen or all
- **Layer on/off** — On / Off / Toggle for one layer (dropdown of the device's layers)
- **Layer source** — put an input on a layer (dropdowns of layers and inputs)
- **Take (preview to program)** — Cut or Fade, per-screen or all
- **Refresh preset, screen and input lists** — manual re-fetch

**Feedbacks** (button color reflects state)
- `FTB is active` — red when FTB is on (per screen, or any screen)
- `Freeze is active` — blue when Freeze is on (per screen, or any screen)
- `Standby is active` — orange when the device is in standby
- `Preset is active` — green on the button of the preset that is on program
- `Layer is on` — green when the layer is open
- `Layer shows input` — when the layer's source is the chosen input

All feedbacks follow the device's real state: the module polls it (default every 5 s), so changes made from the Unico web UI or a console show up too.

**Variables**
- `$(VX_Pro:device_name)` — friendly device name from Unico
- `$(VX_Pro:device_sn)` — device serial number
- `$(VX_Pro:preset_count)` / `$(VX_Pro:screen_count)`
- `$(VX_Pro:ftb_state)` / `$(VX_Pro:freeze_state)` / `$(VX_Pro:standby_state)` — `on` / `off`
- `$(VX_Pro:active_preset)` — name of the preset on program
- `$(VX_Pro:brightness)` — screen brightness percent, read from the device

**Built-in preset templates** (drag from the Presets panel)
- Preset buttons — one per preset defined on the device, with active-state feedback
- FTB Toggle / On / Off (all screens)
- Freeze Toggle (all screens)
- Standby Toggle / On / Off
- Take (Fade) / Cut (all screens)
- Brightness 25% / 50% / 75% / 100%

## Configuration

| Field | Default | Notes |
|---|---|---|
| Device IP | *(required)* | e.g. `10.201.100.80` |
| Unico port | `19999` | Almost always 19999 |
| Username | `admin` | Default Unico admin user |
| Password (base64) | `MTIzNDU2` | = `"123456"`. Default admin password |
| State poll interval | `5` s | How often state is read from the device (1–300 s) |
| Default device SN | *(auto)* | The device used when an action's Device option is "Default device". Blank = the device at the IP above, else the first in `/ucenter/device-list` |

## Installing (developer / pre-release)

This module isn't in the Bitfocus module store yet. To install manually:

1. Download the latest `novastar-vx-pro-*.tgz` from the [Releases page](https://github.com/colin-cd72/companion-module-novastar-vx-pro/releases).
2. In Companion (v5.1+) go to **Modules** → **Import module package** → pick the tarball.
3. Under **Connections**, click **+ Add connection** → search for `Novastar VX Pro` → add it.
4. Set the **Device IP** field and Save. Preset list populates automatically.

## Building from source

```bash
npm install
npm run build          # bundles src/ → pkg/
npm run pack           # produces novastar-vx-pro.tgz for Companion import
```

The build uses `esbuild` directly (see `build.mjs`) and produces the layout Companion expects: `main.js` at root, `companion/manifest.json`, and a minimal `package.json`.

## Several processors

The Unico server on one processor can list other processors in its device list (`/ucenter/device-list`). The module logs in to each one (same username and password), using that device's IP and HTTP port in the proxy headers, and polls each separately (`nodeId` is always 1, as in the web UI).

- Every action and feedback has a **Device** option. *Default device* = the configured default SN, or the device at the configured IP, or the first one listed.
- Preset, screen, layer and input dropdowns list the items of all devices, labelled `[Device name]` when there is more than one. A picked item always goes to the device it belongs to; the Device option decides where "All screens" and Standby go.
- Variables: the plain ones (`ftb_state`, `active_preset`, …) follow the default device; with several devices each one also gets `dev_<SN>_ftb_state` etc.
- Added or removed a processor? Run the *Refresh* action or save the connection again.

## State polling

The web UI gets live updates over the binary WebSocket described below. This module polls the REST API instead (same data, much simpler, nothing to subscribe): every *State poll interval* seconds it reads `node/detail` (standby), `screen/list-detail` (FTB, freeze, brightness) and `preset` (`currentRegion` has bit 2 set for the preset on program; bit 4 = preview). If a call fails it logs in again and retries once; if the device is unreachable the connection shows an error and recovers on its own.

## How it works — protocol notes

The VX Pro doesn't expose an official public API. Everything here was reverse-engineered from the Unico web UI running on the device at port 19999.

- The web UI is a single-page app (`unico`, versioned V2.2.B1 as of Feb 2026)
- Most JSON REST endpoints live under `/unico/v1/…`; the ones under `/ucenter/…` don't need auth. Others require a JWT from `POST /unico/v1/system/auth/login`.
- Auth'd endpoints need four **lowercase** proxy headers: `ip: <device-ip>`, `port: 8088`, `protocol: http`, `clienttype: 0`. Without those, endpoints return `请在headers中传入你要代理的IP` (`"please pass the IP you want to proxy in headers"`).
- The device also runs a WebSocket at `ws://<host>:19999/unico/v1/ucenter/ws` using a binary NOVA-framed protocol (magic `4E4F5641` + 22-byte header + TLV payloads, CRC-16 reflected CCITT). This module doesn't use the WebSocket — the REST API covers everything currently implemented.

Key endpoints in use:

| Method | Path | Auth | Body / Purpose |
|---|---|---|---|
| POST | `/unico/v1/system/auth/login` | proxy headers | `{username, password}` → returns JWT |
| GET | `/unico/v1/ucenter/device-list?clientType=0` | none | List devices (SN, name, IP) |
| GET | `/unico/v1/ucenter/screen/normal-screen?projectId=defaultProject-vx` | none | List screens (guid, name) |
| GET | `/unico/v1/preset` | proxy + token | Preset list (guid, serial, name, sourceRegion, currentRegion) |
| POST | `/unico/v1/ucenter/preset/apply` | none | Recall preset by guid |
| POST | `/unico/v1/ucenter/screen/ftb` | none | Fade to black |
| POST | `/unico/v1/ucenter/screen/freeze` | none | Freeze |
| POST | `/unico/v1/ucenter/cabinet/brightness` | none | Set brightness (ratio 0–10000) |
| PUT | `/unico/v1/node/standby-mode` | proxy + token | `{nodeId: 1, enable: 0\|1}` — device standby on/off |
| GET | `/unico/v1/node/detail?nodeId=1` | proxy + token | Device detail; `status: 35` = in standby |
| GET | `/unico/v1/screen/list-detail` | proxy + token | Per-screen state: `ftb.enable`, `freeze`, `adjustment.brightness` |
| GET | `/unico/v1/layers/list-detail` | proxy + token | Layers: `layerId`, `enable`, `source.general`, `layerIdObj` (screen, PGM 2 / PVW 4) |
| GET | `/unico/v1/interface/list-detail` | proxy + token | Connectors; video inputs have `connectorInfo.interfaceType: 2` |
| PUT | `/unico/v1/ucenter/layers/switch` | proxy + token | `[{layerId, enable: 0\|1, sn}]` — layer on/off |
| PUT | `/unico/v1/layers/source` | proxy + token | `[{sn, layerId, source: {general: {sourceId, sourceType: 2}}}]` — input on a layer |
| POST | `/unico/v1/ucenter/screen/take` | proxy + token | `[{screenId, screenGuid, screenName, direction: 0, effectSelect: 1, switchEffect: {type: 0 cut\|1 fade, time}, swapEnable: 0}]` — PVW to PGM |

## Limitations

- State is polled, not pushed: a change made elsewhere shows up within one poll interval.
- **Take** only does something when the screen has a preview (PGM-edit mode off in the web UI). With PGM-edit on, layer changes go straight to program and there is nothing to take.
- **Layer source** sends the switch straight away. The web UI first asks the device whether the new source fits the layer's processing resources and shows a warning if not; this module skips that check, so a switch the device can't do comes back as an error in the log.
- **Several processors** has only been tested with one device in the list. A layer's source must be an input on the same device (cross-device inputs are not supported).

## License

MIT. See [LICENSE](LICENSE).
