# steam-native-notifications

Forward Steam and Millennium notifications to native Linux desktop
notifications instead of Steam's in-client CEF toasts. The in-client toast
is suppressed; Steam's notification feed (bell) and sounds are preserved.

How it works (served-JS patch hook, payload extraction, helper daemon):
[docs/design.md](docs/design.md).

## Quickstart

Requires: Steam with Millennium (Starlight plugins), `gdbus` (glib2;
`notify-send`/libnotify as fallback), Rust (cargo, to build the helper),
Node/npm.

```sh
./scripts/install.sh   # installs helper (systemd --user) + builds/installs plugin
# restart Steam so the plugin frontend loads
```

Helper listens on `127.0.0.1:18099` and turns plugin POSTs into native
notifications over D-Bus, so whatever notification daemon you run
(Quickshell, Mako, Dunst, ...) renders them — with click actions and
urgency levels.

## Development

```sh
npm install
npm run dev    # watch mode: rebuilds, reloads Steam UI, streams plugin logs
npm run build  # one-off build + install into Millennium plugins dir
cargo run --release --manifest-path helper/Cargo.toml   # helper only (127.0.0.1:18099)
```

See [AGENTS.md](AGENTS.md) for commands and log locations.
