# steam-native-notifications

Millennium plugin + local helper daemon that forward Steam/Millennium
notifications to native desktop notifications (`notify-send`) and suppress
the in-client toast (tray feed and sounds preserved).

Design, mechanism, and limitations: [docs/design.md](docs/design.md).

## Commands

- Install (helper systemd service + plugin build):
  `./scripts/install.sh` (then restart Steam)
- Build/install plugin only: `npm install && npm run build`
- Dev (logs from frontend/backend merge here; reloads Steam UI on change):
  `npm run dev`
- Smoke tests (helper contract, pops test notifications): `./scripts/smoke-test.sh`
- Per-type tests (every handled type pops natively): plugin settings page
  button "Run per-type tests", or `window.__SNN__.runTypeTests()` in DevTools
- Helper only: `cargo run --release --manifest-path helper/Cargo.toml`
  (std-only Rust binary; listens on 127.0.0.1:18099; logs via stdout/journal when under systemd)

Runtime logs: frontend/backend under `npm run dev`; Millennium core in
`~/.local/share/Steam/logs/console-linux.txt`; helper via
`journalctl --user -u steam-native-notifications-helper`.

Plugin settings page (Steam > Settings > ... or via Millennium QAM) has
suppress/forward toggles and test buttons (no on/off toggle: disabling
the plugin in Millennium is the master switch). Manual test hook in Steam
DevTools console: `window.__SNN__.testMillenniumToast()`.
