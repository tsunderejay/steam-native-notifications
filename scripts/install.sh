#!/usr/bin/env bash
# Install the helper daemon (systemd user service, Rust binary) and
# build/install the Millennium plugin. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p ~/.local/share/steam-native-notifications ~/.config/systemd/user

cargo build --release --manifest-path helper/Cargo.toml
# Stop first: cp cannot overwrite a running executable.
systemctl --user stop steam-native-notifications-helper.service 2>/dev/null || true
cp helper/target/release/steam-native-notifications-helper \
   ~/.local/share/steam-native-notifications/helper

cat > ~/.config/systemd/user/steam-native-notifications-helper.service <<'EOF'
[Unit]
Description=Steam Native Notifications helper (notify-send bridge)
After=graphical-session.target

[Service]
ExecStart=%h/.local/share/steam-native-notifications/helper
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable steam-native-notifications-helper.service
systemctl --user restart steam-native-notifications-helper.service

npm install
npm run build

echo "Installed. Restart Steam so the plugin frontend loads."
