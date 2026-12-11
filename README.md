# Steam Native Notifications

Route Steam and Millennium notifications to **native desktop notifications**
instead of Steam's in-client CEF toasts. The in-client popup is suppressed;
Steam's notification feed (bell) and sounds are preserved. Notifications
arrive with the correct title/body, the sender's avatar or the game's art as
the icon where available, critical urgency where Steam marks them critical,
and a click action that opens the related Steam page.

> **Authorship:** this project was written by an AI coding assistant
> (Muse Ember via OpenCode), directed and verified live by the repository
> owner. Design decisions, dead ends, and verification evidence are recorded
> in [docs/design.md](docs/design.md).

## Why

Valve's client draws its own toast notifications inside its web UI and does
not use the OS notification system on any platform (upstream request:
ValveSoftware/steam-for-linux#9226). There is no settings toggle for native
notifications. This project supplies one via [Millennium](https://steambrew.app)
(Starlight plugins) plus a small local helper daemon.

## Features

- Every type Steam renders as a desktop toast is forwarded (friends,
  chat, achievements, downloads, wishlist/trade/gift alerts, family
  requests, recordings, system/battery/controller events, …). Types Steam
  itself never toasts (feed-only/reserved) stay feed-only.
- Images: friend avatars, achievement icons, and app artwork are downloaded
  once, cached, and shown as the notification icon. On any failure — or
  when no image applies — the Steam logo is used.
- Click actions: clicking a notification opens the related profile, app
  page, trade offers, help ticket, etc. (where Steam's payload carries a
  sensible target).
- Urgency: Steam-critical notifications (low battery, system update, …)
  arrive with critical urgency; others use your daemon's defaults.
- Localization: text is rendered through Steam's own locale module at
  runtime, with hardcoded English fallbacks.
- Safe degradation: if the helper daemon is unreachable, notifications keep
  their in-client Steam toast instead of disappearing, and if a Steam
  update breaks the injection patch, Steam behaves stock again.

## Requirements

- Steam (Linux) with [Millennium](https://steambrew.app) 3.x (Starlight
  plugins)
- `notify-send` (libnotify) and a notification daemon implementing
  `org.freedesktop.Notifications` — any such daemon should work; the
  helper sends via D-Bus `Notify` (`gdbus`) with a `notify-send`
  fallback, and the daemon renders the result (icon repaint-on-replace
  and action support vary by daemon, see Limitations)
- Rust (cargo) to build the helper; Node.js/npm to build the plugin
- `systemd --user` for the helper service

## Tested setup

Developed and verified on my own machine — this is the setup the plugin
was tested on, not a requirement (see [docs/design.md](docs/design.md)
for the verification notes):

- Omarchy 4.6.0-1 on Hyprland 0.57.2
- Omarchy shell (Quickshell) as the `org.freedesktop.Notifications`
  daemon, with `notify-send` 0.8.9 / `gdbus` for sending
- Steam (Linux) with Millennium 3.7.0 (Starlight plugins); Steam build
  1794536281 at verification time (2026-12-11)

## Install

```sh
git clone <this-repo> steam-native-notifications   # or update an existing checkout
cd steam-native-notifications
./scripts/install.sh
```

`install.sh` is idempotent. It:

1. builds the Rust helper (`cargo build --release`) and installs the binary
   to `~/.local/share/steam-native-notifications/helper`;
2. writes and enables the systemd **user** service
   `steam-native-notifications-helper` (starts on login, restarts on
   failure) and (re)starts it;
3. runs `npm install` and `npm run build`, installing the plugin bundle
   into Millennium's plugins directory and enabling it in
   `~/.config/millennium/config.json`.

Then **restart Steam** so the plugin frontend loads. Millennium must be the
loader Steam starts with (e.g. the Arch `millennium` package / your usual
launch wrapper) — the plugin does not change how Steam itself is launched.

Verify it works:

```sh
systemctl --user status steam-native-notifications-helper
./scripts/smoke-test.sh        # contract tests; pops a few test notifications
```

In Steam, open the plugin's settings page (Millennium menu → Plugins →
**Steam Native Notifications**) and click **Run per-type tests** to fire one
synthetic notification per handled type (~70 seconds of popups) and eyeball
the results.

### Manual install (what the script does)

```sh
cargo build --release --manifest-path helper/Cargo.toml
cp helper/target/release/steam-native-notifications-helper \
   ~/.local/share/steam-native-notifications/helper
# create ~/.config/systemd/user/steam-native-notifications-helper.service
#   ExecStart=%h/.local/share/steam-native-notifications/helper
#   WantedBy=default.target
systemctl --user daemon-reload
systemctl --user enable --now steam-native-notifications-helper.service
npm install && npm run build
```

## How it works

```
Steam client (native)
  └─ steamwebhelper (CEF)
       └─ sp.js  NotificationStore.ProcessNotification
            │  served-JS patch injects a hook call at method entry
            ▼
     Plugin frontend (TypeScript, in Steam UI)
       extracts title/body/image/action/urgency per type,
       resolves names/tokens asynchronously,
       claims dedupe in localStorage,
       returns "suppress" → settings cloned with showToast:false
            │  POST http://127.0.0.1:18099/notify  {title,body,image?,urgency?,actionUrl?}
            ▼
     Rust helper (systemd user service)
       Origin/capacity checks → image cache (ureq/rustls, bounded wait)
       → D-Bus Notify (gdbus) or notify-send fallback
       → gdbus monitor thread opens action URLs via xdg-open
            ▼
     Your notification daemon renders natively
```

Key points (full detail in [docs/design.md](docs/design.md)):

- **Patching, not wrapping.** `ProcessNotification` is a MobX bound action
  (read-only/non-configurable), so the Lua backend declares a Starlight
  served-JS patch that injects the hook at the method's entry in `sp.js`.
  Returning `true` makes the patch clone the settings with
  `showToast:false`; Steam's own code then still records the notification
  in the bell feed and plays the sound, but shows no toast.
- **Extraction.** Client notifications arrive as protobuf-shaped objects;
  server notifications as a type enum plus JSON `body_data`. Both are mapped
  to title/body using Steam's own locale strings where they exist. Friend
  and app names (and avatar/app-art URLs) resolve asynchronously via
  Steam's stores, polled for up to ~6s because they may still be loading.
- **Images.** The image URL is sent to the helper, which caches it under
  `~/.cache/steam-native-notifications/icons/` (hash-named, size/type
  checked) and passes it as both the notification icon and the
  `image-path` hint — some notification daemons derive the displayed
  picture from that hint and discard absolute-path icons. Uncached
  images get an 800 ms bounded wait; on timeout the Steam logo is used
  immediately and the download finishes in the background to warm the
  cache. Concurrent
  downloads of the same image are coalesced into one fetch, failed
  downloads are suppressed for 10 minutes, and cache writes are atomic
  (temp file + rename).
- **Dedupe.** Steam replays server notifications into every window realm;
  forwards are claimed by notification id in `localStorage` (24h window)
  so each notification pops exactly once.
- **Why a helper at all?** The Steam CEF renderer is sandboxed and cannot
  run host commands or speak D-Bus notifications itself. Millennium's
  backend RPC was the natural alternative but proved broken in this
  environment (every call failed with “failed to send RPC to child”,
  retested clean) — see design.md. The helper is the proven path.

## Configuration

There is no config file. Settings live in the plugin settings page and
persist in Steam's `localStorage` (`__snn_settings_v1`) across restarts.
There is no in-plugin on/off switch: disabling the plugin in Millennium
is the master switch (it unloads the frontend and the served-JS patch
entirely, returning Steam to stock toasts):

| Setting | Effect |
|---|---|
| Forward Millennium toasts from payload | Millennium/plugin toasts (exact title/body) |
| Suppress in-client toast (keep feed/sound) | Hide Steam popup for handled types |

Fixed constants (change requires editing source + rebuild):

- Helper port: `18099` (`helper/src/main.rs`, and the fetch URL in
  `frontend/index.tsx`)
- Icon cache: `$XDG_CACHE_HOME/steam-native-notifications/icons/`
  (default `~/.cache/...`), 2 MiB per image, 50 MiB total cap with
  oldest-first eviction; failed downloads are not retried for 10 minutes

Service management:

```sh
systemctl --user status steam-native-notifications-helper
systemctl --user restart steam-native-notifications-helper
journalctl --user -u steam-native-notifications-helper   # helper log
```

## Usage notes

- **Clicking** a notification with an action opens its URL in your browser
  (friend profile, app page, trade offers, …). Notifications without a
  sensible target have no action.
- **Critical** notifications (low battery, system updates, cloud errors)
  use critical urgency — your daemon may keep them persistent.
- Test buttons in the settings page fire a native test popup and a
  Millennium-style toast through the full pipeline. In Steam DevTools:
  `window.__SNN__.runTypeTests()`, `__SNN__.testNative(title, body, image?)`.

## Development

```sh
npm install
npm run dev     # watch mode: rebuilds, reloads Steam UI, streams plugin logs
npm run build   # one-off build + install into Millennium plugins dir
cargo run --release --manifest-path helper/Cargo.toml   # helper in foreground
./scripts/smoke-test.sh                                  # helper contract tests
```

Logs: frontend/backend plugin logs appear in the `npm run dev` terminal
(they are not persisted to files in normal operation); Millennium core
logs go to `~/.local/share/Steam/logs/console-linux.txt` (look for
`PATCHER` patch-application lines and `Successfully loaded`); helper logs
go to the systemd journal.

Project layout:

```
backend/main.lua        served-JS patch declaration + load/unload logging
frontend/index.tsx      hook, extraction tables, name/image resolution,
                        localization, dedupe, settings UI, type tests
helper/src/main.rs      loopback HTTP server, D-Bus/notify-send sending,
                        image download+cache, action monitor thread
helper/Cargo.toml       ureq (rustls) + release profile
scripts/install.sh      installs service + builds/installs plugin
scripts/smoke-test.sh   helper contract tests (pops test notifications)
docs/design.md          design decisions, mechanism, limitations, verification
```

See [AGENTS.md](AGENTS.md) for the command cheat-sheet.

## Troubleshooting

- **No native popups, Steam toasts still show:** helper health gate is
  doing its job — check `systemctl --user status
  steam-native-notifications-helper` and `journalctl --user -u
  steam-native-notifications-helper`. A failed forward also logs
  `helper forward failed` in dev mode.
- **No popups at all:** confirm the plugin is enabled and loaded
  (`Successfully loaded 'com.jamie.steam-native-notifications'` in
  `console-linux.txt`, `PATCHER ... 1 patch(es)` lines), and that Steam was
  restarted after install.
- **Icons missing / Steam logo everywhere:** check
  `~/.cache/steam-native-notifications/icons/` grows after notifications
  with art; some daemons derive the picture only from the `image-path`
  hint (supported here) or ignore file-path icons entirely.
- **Click does nothing:** requires daemon `ActionInvoked` support.
  Helper binds the action only when Steam's payload yielded a usable URL.
- **After a Steam update everything reverted to stock toasts:** the
  served-JS patch anchor probably stopped matching. Run `npm run dev` and
  look for missing `payload` handling / `unhandled payload` lines, then
  update the patch anchor in `backend/main.lua` (and enum maps in
  `frontend/index.tsx` if numbering changed).
- **Port already in use:** something else owns `127.0.0.1:18099`
  (`ss -ltnp | grep 18099`); change the port in both `helper/src/main.rs`
  and `frontend/index.tsx`, rebuild, reinstall.

## Security model

The helper binds loopback only and rejects any `POST /notify` whose
`Origin` is present and not `https://steamloopback.host` (checked before
the body is read; browser cross-origin callers must also pass a CORS
preflight that is only answered for 
that origin). Requests are capped (64 KiB headers/body, 32 concurrent
connections, timeouts), subprocesses are argv-only (no shell), image and
action URLs must be `https://`, downloads are size- and content-type-
checked and stored under hash names. Residual accepted risks: local
processes can forge the Origin header (they already have your session and
could call `notify-send` directly); any script in the Steam UI origin
shares the trust domain; notification text is logged to the journal.
Details in [docs/design.md](docs/design.md) → Security notes.
Dependency audits: `cd helper && cargo audit` (0 advisories),
`npm audit` (0 vulnerabilities) at time of writing.

## Limitations

- Types Steam itself never toasts stay feed-only: client 25/0 (null
  components), server 23 (peer-content upload), server 0/1/7 (reserved),
  and non-declined family purchase responses.
- Generic fallbacks where payloads lack resolvable data: inventory item
  name, screenshot app name, requested-game artwork (name resolves via
  package lookup), hardware device name, broadcast friends/public
  distinction (heuristic), comment title variants.
- GamePad/Big Picture UI mode is untested; templates are desktop-oriented.
- Localization falls back to hardcoded English when Steam's locale module
  shape changes or a key is missing.
- In-game overlay achievements use a separate Steam path and are
  unaffected.

## License

MIT — see [LICENSE](LICENSE).

---

Not affiliated with Valve or Millennium/SteamBrew.
Uses undocumented Steam-internal APIs; may break on Steam client updates.
