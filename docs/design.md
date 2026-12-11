# Design notes

How Steam Native Notifications works, and the constraints that shaped it.
All findings verified live against Steam (build 1794536281) + Millennium
3.7.0 on Hyprland/Omarchy, 2026-12-11.

## Why this exists

Valve's client draws its own toast notifications inside the CEF web UI; it
does not use `org.freedesktop.Notifications` on any platform (upstream:
ValveSoftware/steam-for-linux#9226, still open). There is no settings toggle
for native notifications. Millennium injects JS into `steamwebhelper`, which
gives a plugin a hook into that UI.

## Mechanism

1. **Served-JS patch, not runtime wrapping.** `NotificationStore` is a MobX
   singleton whose `ProcessNotification` is a bound action: read-only and
   non-configurable on both instance and prototype, so the usual
   `obj.method = wrapper` / `defineProperty` tricks (and the SDK patcher's
   plain assignment) fail. Instead, the Lua backend declares a Starlight
   served-JS patch (`backend/main.lua`) that injects a call at the top of
   the method body in `sp.js`:
   `ProcessNotification(a,b,c){a=(window.PLUGIN_LIST[id]?.onProcessNotification?.(a,b,c)===true?{...a,showToast:!1}:a); ...}`
   The patch anchors on the `"Reduced UI"` string unique to that method.
   If a Steam update renames things, the patch simply won't match (toasts
   then behave stock; check for `unhandled payload` logs in dev mode).
2. **Suppression without losing feed/sound.** In `ProcessNotification`, the
   tray/feed (`fnTray`) is updated *before* any toast gating, and sound is
   played in the `else` branch when no toast is shown
   (`BShowToast` honours `settings.showToast`). Cloning settings with
   `showToast:false` therefore suppresses only the popup. Suppression is
   gated on helper health (boot probe + last forward result): if the helper
   is believed down, handled notifications keep their in-client toast
   instead of vanishing. Cloning matters:
   for client notifications the settings object is the shared `dt[eType]`
   table entry -- mutating it would break every later notification.
3. **Extraction.** One hook covers Millennium/plugin toasts (plain
   `{title, body}`, tagged `millennium:true`) and Steam's own notifications.
   Every type Steam renders as a desktop toast is handled (client
   `eSource=1` protobuf types and server `eSource=2` types; numeric maps
   from steamui modules 15696/38790). Intentionally unhandled (Steam shows
   no toast for these either): client 25/0 (null components), server 23
   (feed-only), server 0/1/7 (reserved placeholders), and non-declined
   family purchase responses (19, action != 1). Anything else unhandled is
   logged (`unhandled payload ...`) and keeps its in-client toast.
   Strings are localized at runtime via Steam's locale module with
   hardcoded English fallbacks (see `L()` in `frontend/index.tsx`).
4. **Name + image resolution.** Friend names via
   `window.friendStore.GetFriendState` (accountID), app names via the
   app-overview module (`display_name`) with an `appDetailsStore`
   (`RequestAppDetails` + `strDisplayName`) fallback for unowned apps.
   Resolution is token-based (`{{friend:..}}`, `{{app:..}}`,
   `{{avatar:..}}`, `{{appimg:..}}`, `{{controller:..}}`, `{{pkg:..}}`/
   `{{bundle:..}}) and polled for up
   to ~2s because stores may still be loading when the hook runs (app and
   package lookups that exhaust their background polling are
   negative-cached for 5 minutes, after which token resolution settles on
   the fallback immediately instead of polling). Images:
   friend avatars (`persona.avatar_url_medium`), achievement `image_url`,
   and app headers (overview fields, else the verified CDN pattern
   `cdn.cloudflare.steamstatic.com/steam/apps/<appid>/header.jpg`) are
   passed to the helper and sent as both the app icon and the
   `image-path` hint (Omarchy's shell derives the displayed picture from
   that hint and discards absolute-path appIcons; without it, path icons
   never render there). Cached images are used immediately; uncached
   ones get a bounded 800ms download wait before a single send (the
   download continues in the background to warm the cache on timeout).
   Concurrent downloads of the same URL are coalesced to one fetch,
   failures are negative-cached for 10 minutes (a dead URL otherwise costs
   the bounded wait on every notification), cache files are written
   atomically (temp + rename), and the cache is capped at 50 MiB with
   oldest-first eviction.
   An earlier two-phase variant (send with the Steam logo, swap the icon
   in via `replaces_id`) was dropped: Quickshell accepts `replaces_id`
   without repainting the icon. Failures keep the Steam logo.
5. **Cross-realm dedupe.** Steam replays server notifications into every
   window realm (each with its own JS state), so forwards are claimed in
   `localStorage` by notification id (settle-and-recheck, 24h window).
   Expired claim keys are swept at most once an hour per realm (they would
   otherwise accumulate forever), and the claim runs concurrently with
   text finalization so its settle delay overlaps name resolution.
6. **Transport.** `POST http://127.0.0.1:18099/notify` to the helper daemon
   (`helper/`, Rust binary run as a systemd user service; std-only HTTP
   plus `ureq`/rustls for image downloads). Sends go over D-Bus via
   `gdbus call ... Notifications.Notify` (falling back to `notify-send`),
   which carries urgency hints (critical for Steam `bCritical` types) and
   a `default` action when the extraction has a URL (friend profile, app
   page, trade offers, help ticket, ...). Connections are HTTP/1.1
   keep-alive (early errors that leave a body unread still close), and
   `GET /health` backs the frontend's boot + 30s-periodic helper probe, so
   the suppression gate tracks helper death/restart without waiting for
   the next notification to fail. A `gdbus monitor` thread watches
   `ActionInvoked` and opens the URL with `xdg-open`. The Millennium
   backend RPC proved unusable here:
   every call failed with "failed to send RPC to child" (retested clean,
   no watch mode, via a self-reporting verdict probe), so the Lua backend
   now only declares the served-JS patch and has no RPC surface. The CEF
   `Notification()` API is likewise permission-gated (`default`) and
   silently dropped. Hence the helper daemon is currently necessary.
7. **No DOM path.** Desktop toasts render in a separate popup window where
   the plugin frontend does not load (verified: no boot logs for popup
   targets), so rendered-DOM scraping cannot work; payload extraction above
   is the only path.

## Security notes

Trust boundary: the helper listens on `127.0.0.1:18099` only and accepts
`POST /notify` solely from `Origin: https://steamloopback.host` (checked
before the body is read; cross-origin callers must also pass the CORS
preflight, which is only answered for that origin). Requests are capped
(64 KiB headers and body, 32 concurrent connections, 5s read timeouts).
All subprocesses (`gdbus`, `notify-send`, `xdg-open`) are argv arrays --
no shell anywhere -- and the image/action URLs are restricted to
`https://`. Downloaded icons are size-capped (2 MiB), content-type
checked (`image/*`), and stored under hash names in the icon cache.

Accepted residual risks: any local process can forge that Origin header
and POST (but a process running as the user could call `notify-send`
directly, so this adds no privilege); every script running in the Steam
UI origin (Millennium plugins, Steam pages) shares the same trust domain
and could trigger notifications; notification text is logged to the
systemd journal (same sensitivity as notification-daemon history).

## Limitations / not handled

- Generic fallbacks where payloads lack resolvable data: inventory item
  name (needs transport-level inventory metadata fetch), screenshot app
  name (no handle->app API on `screenshotStore`; probed), hardware-update
  device name, broadcast-permission friends/public distinction
  (heuristic), comment title variants. Requested-game names resolve via
  `StoreItemCache` package/bundle lookups; controller names best-effort
  via `ControllerStore`. See the intentional exceptions in point 3.
- In-game overlay achievements/notifications use a separate path
  (`AddAppOverlayNotification`) and are unaffected.
- GamePad/Big Picture UI mode is untested; templates are desktop-oriented.
- Localization: Steam's locale module is used at runtime with hardcoded
  English fallbacks per key (see `L()`); settings toggles persist in
  `localStorage` across restarts (per-realm state syncs on next reload).

## Verification performed

- `starlight pack` builds; plugin loads (`Successfully loaded` in
  `~/.local/share/Steam/logs/console-linux.txt`).
- Watch-mode (`npm run dev`) logs show the hook firing for a real server
  notification (wishlist sale, app 1943950 "Escape the Backrooms"): native
  notification via helper with resolved app name, no duplicate forwards
  across realms, in-client toast suppressed for handled types.
- Helper smoke-tested directly (`curl` POST -> D-Bus notification, with
  `notify-send` fallback path unchanged).
- `scripts/smoke-test.sh`: 9 contract checks pass (normal/bad-origin/method/
  oversize/image/steam-action/bounded-wait/critical-action).
- Per-type synthetic tests (plugin settings button or
  `window.__SNN__.runTypeTests()`) fire every handled type through the real
  hook so each pops natively on the machine for visual checking.
- Dependency audits clean: `cargo audit` (in `helper/`) reports 0
  advisories across 52 crates after the ureq 2→3 migration (the old
  rustls 0.21 stack had 7 RUSTSEC advisories); `npm audit` reports 0
  vulnerabilities.
- Image path verified: POST with an app-header URL downloads to
  `~/.cache/steam-native-notifications/icons/`, passes the cached file as
  icon (journal shows `icon=<path>`); unreachable/no image falls back to
  `icon=steam`. Bounded-wait send verified: uncached image arrives within
  the 800ms budget and the single send already carries the real icon.
- Performance changes verified live: keep-alive serves two POSTs plus
  `/health` on one connection; a slow-failing image URL costs 815ms on the
  first POST and ~5ms once failure-cached; cache eviction removes oldest
  files until under the 50 MiB cap; helper POST latency overall is ~4ms
  median (no-image), which is why the `gdbus` subprocess send was kept
  over a persistent D-Bus dependency.
