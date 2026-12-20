# Changelog

## Unreleased
- Add action: `Standby` (On / Off / Toggle) via `PUT /unico/v1/node/standby-mode`
- Add feedback `Standby is active` and variable `standby_state`; seeded and polled from `GET /unico/v1/node/detail` (`status` 35 = standby)
- Add preset buttons: Standby Toggle / On / Off
- Fix "Presets ... reference feedback definitions that do not exist" warning on connect: feedbacks are now defined before preset buttons
- Read device state by polling (config `State poll interval`, default 5 s) instead of trusting the last command sent:
  FTB and Freeze from `GET /unico/v1/screen/list-detail`, the preset on program from `GET /unico/v1/preset` (`currentRegion` PGM bit),
  standby from `GET /unico/v1/node/detail`, brightness from the screen's `adjustment.brightness`. One poll replaces the separate 20 s standby poll.
- `FTB is active` / `Freeze is active` feedbacks get a Screen option (default "Any screen"); FTB / Freeze Toggle now toggles from the selected screen's real state
- Add action `Layer on/off` (On / Off / Toggle) via `PUT /unico/v1/ucenter/layers/switch`
- Add action `Layer source` (put an input on a layer) via `PUT /unico/v1/layers/source`
- Add action `Take (preview to program)` with Cut or Fade via `POST /unico/v1/ucenter/screen/take`, plus Take / Cut preset buttons
- Add feedbacks `Layer is on` and `Layer shows input`; layer and input dropdowns are filled from `GET /unico/v1/layers/list-detail` and `GET /unico/v1/interface/list-detail`, layer state is polled
- `Refresh preset list` action now also reloads screens and inputs
- Multi-controller support: every processor in the Unico device list gets its own login, proxy headers, polling and state.
  Actions and feedbacks have a **Device** option (default: the connection's default device). Presets, screens, layers and inputs
  from all devices are listed (labelled `[Device]` when there is more than one) and always go to the device they belong to.
  With several devices, per-device variables `dev_<SN>_*` are added; the plain variables follow the default device.
  The connection status shows a warning when a non-default device is unreachable.
- Upgrade script: saved actions and feedbacks get `device` = default device, and FTB / Freeze feedbacks `screen` = any screen, so existing buttons keep working
- `Refresh` action re-reads the device list too and reconnects if devices were added or removed
- Log in again automatically when an authenticated call fails (expired token, device reboot); retry the connection every 10 s while the device is unreachable

## 1.0.1
- Switch to `@companion-module/tools@^2.7.2` for build and validation (standard bitfocus tooling)
- `npm run check` runs `companion-module-check` (passes clean)
- No functional changes vs 1.0.0

## 1.0.0
- First stable release, submitted to the Bitfocus module store
- Add `companion/HELP.md`
- No functional changes vs 0.6.0

## 0.6.0
- Add feedbacks: `FTB is active`, `Freeze is active`, `Preset is active` (button color reflects state)
- New variables: `active_preset`, `brightness`
- Built-in preset button templates (drag-and-drop) now include their feedback

## 0.5.0
- Add action: `Freeze` (On / Off / Toggle, per-screen or all)
- Add action: `Set brightness` (0–100%, per-screen or all)
- Add drag-and-drop templates: Freeze Toggle, Brightness 25/50/75/100

## 0.4.0
- Add action: `FTB (Fade to Black)` with mode dropdown (On / Off / Toggle) and fade time
- Auto-fetch screens list; screen picker in FTB action (individual or "All screens")
- Add drag-and-drop templates: FTB Toggle / On / Off

## 0.3.0
- Auto-discover presets after login; `Recall preset` dropdown is now populated live
- Automatic re-login retry on token expiry
- Add `Refresh preset list` action

## 0.2.0
- Simplified auth-free preset recall using device SN from `/ucenter/device-list`

## 0.1.0
- Initial: `Recall preset` action with manual GUID list
