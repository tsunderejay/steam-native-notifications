# steam-native-notifications

Route Steam / Millennium notifications to native Linux desktop notifications
(`org.freedesktop.Notifications`, e.g. via `notify-send`) instead of Steam's
in-client CEF toasts.

## Environment (initial findings, 2026-12-11)

- Steam: native Linux client (`/usr/bin/steam`), running under Hyprland / Omarchy.
- Millennium: `3.7.0-1` (`/usr/lib/millennium/libmillennium_x64.so`), config at
  `~/.config/millennium/config.json`. Plugins dir:
  `~/.local/share/millennium/plugins` (currently empty).
- Notification daemon: Quickshell owns `org.freedesktop.Notifications` on the
  user bus. `notify-send` 0.8.9 is available.

## Findings

- Valve does not use native notifications: Steam draws its own toasts inside
  the CEF web UI (`steamwebhelper`). Requested upstream in
  ValveSoftware/steam-for-linux#9226 (still open). There is no settings toggle
  to switch to libnotify.
- Millennium injects JS into `steamwebhelper` (see `--millennium-loopback-ipc-fds`
  in its cmdline) and its SDK exposes a `toaster`. Millennium/plugin toasts are
  tagged `millennium: true` and submitted via
  `window.NotificationStore.ProcessNotification(...)` — the same store Steam's
  own notifications use. That is the interception point.
- Existing related plugin: "Fullscreen Notifications Fix"
  (steambrew.app/plugin?id=84b2f76a6f1a) — only stops Steam hiding toasts when a
  fullscreen app is focused; it does not use native notifications.

## Proposed approach

A Millennium plugin:

1. Frontend (TypeScript, injected into Steam CEF) hooks
   `NotificationStore.ProcessNotification`, extracts title/body, forwards to
   the plugin backend, and suppresses the in-client toast (keeping Steam's
   notification feed / sounds intact if possible).
2. Backend (Lua) shells out to `notify-send` (or calls the D-Bus
   `Notify` method directly) so the notification is rendered by the desktop.

## Open questions

- Scope: all Steam notifications (friends, achievements, downloads, chat),
  Millennium/plugin toasts only, or a configurable subset?
- Text extraction: raw `ProcessNotification` payloads vary by type; may need
  to scrape the rendered toast instead.
- In-game overlay achievements are drawn by the overlay renderer, a separate
  path — probably out of scope.
