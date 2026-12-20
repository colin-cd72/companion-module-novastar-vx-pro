# Novastar VX Pro

Bitfocus Companion module for **Novastar VX Pro-series** LED video processors (VX400 / VX600 / VX1000 / VX2000 Pro). Controls the device via its embedded Unico HTTP API on port 19999.

Tested on VX400 Pro (firmware V1.3.0, Unico V2.2.B1). Other VX Pro models likely work — reports welcome.

## Setup

1. Add a new **Novastar VX Pro** connection.
2. Fill in **Device IP** (e.g. `10.201.100.80`). Everything else can stay at defaults.
3. Save. The module logs in as `admin` (default password `123456`) and fetches the preset and screen lists automatically.

| Field | Default | Notes |
|---|---|---|
| Device IP | *(required)* | The processor's LAN address |
| Unico port | `19999` | Almost always 19999 |
| Username | `admin` | Default Unico admin |
| Password (base64) | `MTIzNDU2` | Base64 of `123456` (the default) |
| State poll interval | `5` s | How often state is read from the device |
| Default device SN | *(auto)* | Device used when an action's Device option is "Default device". Blank = the device at the IP above, else the first one |

## Actions

- **Recall preset** — dropdown of live presets from the device
- **FTB (Fade to Black)** — On / Off / Toggle, per-screen or all, with fade time
- **Freeze** — On / Off / Toggle, per-screen or all
- **Standby** — On / Off / Toggle for the whole device (output goes black while in standby)
- **Set brightness** — 0–100%, per-screen or all
- **Layer on/off** — On / Off / Toggle for one layer
- **Layer source** — put an input on a layer
- **Take (preview to program)** — Cut or Fade, per-screen or all. Only works when the screen has a preview (PGM-edit off in the web UI)
- **Refresh preset, screen and input lists** — manual re-fetch

## Feedbacks (button color reflects state)

- **FTB is active** — red when FTB is on (pick a screen, or "Any screen")
- **Freeze is active** — blue when Freeze is on (pick a screen, or "Any screen")
- **Standby is active** — orange when the device is in standby
- **Preset is active** — green on the button of the preset that is on program
- **Layer is on** — green when the layer is open
- **Layer shows input** — when the layer's source is the chosen input

State is read from the device every few seconds (**State poll interval**, default 5 s), so changes made from the Unico web UI or a console show up as well.

## Variables

- `device_name`, `device_sn` — from the device
- `preset_count`, `screen_count`
- `ftb_state`, `freeze_state`, `standby_state` — `on` / `off`
- `active_preset` — name of the preset on program
- `brightness` — screen brightness percent, read from the device

## Built-in preset templates (drag-and-drop)

Pre-built button templates appear under **Presets** in Companion:
- One button per preset defined on the device (with active-state feedback)
- FTB Toggle / On / Off (all screens)
- Freeze Toggle (all screens)
- Standby Toggle / On / Off
- Take (Fade) / Cut (all screens)
- Brightness 25% / 50% / 75% / 100%

## Several processors

Every processor in the Unico device list is controlled. Each action and feedback has a **Device** option (default: the default device). Presets, screens, layers and inputs of all devices are listed, labelled `[Device]` when there is more than one, and always go to their own device. With several devices there are also per-device variables `dev_<SN>_…`.

## Known limitations

- State is polled, not pushed: changes made elsewhere show up within one poll interval.
- **Take** does nothing while the screen is in PGM-edit mode (no preview to take).
- **Layer source** does not pre-check the device's processing resources the way the web UI does; a switch the device refuses shows up as an error in the log.
- **Several processors** has only been tested with a single device in the list.

## Reporting issues

Please include the Companion log (Log tab) and the exact action + preset / screen involved. Repo: [github.com/colin-cd72/companion-module-novastar-vx-pro](https://github.com/colin-cd72/companion-module-novastar-vx-pro).
