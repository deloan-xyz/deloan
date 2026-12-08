#!/usr/bin/env bash
# Install (or update) the Deloan pool watcher on this box.
#
# Code is COPIED to /opt/deloan-watch so the service never runs from the dev
# checkout. It runs as a systemd DynamicUser (no login, no home, nothing else it
# can read); systemd reads the root-only /etc/deloan/notify.env before
# dropping privileges. State and history: /var/lib/deloan-watch.
set -euo pipefail
SRC=$(cd "$(dirname "$0")/.." && pwd)
DST=/opt/deloan-watch
[ -f /etc/deloan/notify.env ] || { echo "missing /etc/deloan/notify.env" >&2; exit 1; }

install -d -m 0755 "$DST" "$DST/sim"
install -m 0755 "$SRC/ops/depthwatch.py" "$DST/"
install -m 0644 "$SRC/ops/notify.py" "$DST/"
install -m 0644 "$SRC/ops/cex.py" "$DST/"
for f in chain.py engine.py scenarios.py v3pool.py; do install -m 0644 "$SRC/sim/$f" "$DST/sim/"; done
# "-dirty" marks code installed from a tree with uncommitted changes.
git -C "$SRC" describe --always --dirty > "$DST/VERSION"

cat > /etc/systemd/system/deloan-watch.service <<UNIT
[Unit]
Description=Deloan: watch the gnoland-1 wugnot/GNS pool, alert on Telegram + email
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
DynamicUser=yes
StateDirectory=deloan-watch
EnvironmentFile=/etc/deloan/notify.env
Environment=RPC=${WATCH_RPC:-https://rpc.gno.land}
Environment=STATE_DIR=/var/lib/deloan-watch
Environment=CAP_M1_GNS=225000
Environment=CAP_M2_GNOT=35000
Environment=LAUNCHED=0
# The markets' pool liquidity floor (docs/ORACLE.md). Automatic freeze stays
# off until a guardian key is set up: GUARDIAN_KEY, MARKETS_PKG, GNOKEY_HOME.
Environment=MIN_LIQUIDITY=1600000000000000
ExecStart=/usr/bin/python3 $DST/depthwatch.py
Nice=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
# A runaway run is killed here instead of pressing on the node and the site.
MemoryMax=256M
TimeoutStartSec=300
UNIT

cat > /etc/systemd/system/deloan-watch.timer <<UNIT
[Unit]
Description=Deloan pool watcher, every 15 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=15min
RandomizedDelaySec=60

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now deloan-watch.timer
echo "installed $(cat "$DST/VERSION") to $DST"
