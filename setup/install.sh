#!/bin/bash
# =============================================================
# Backyard Bucket Trial — Setup Script
# Run this on ALL THREE Raspberry Pis
#
# Usage:
#   chmod +x install.sh
#   sudo ./install.sh
# =============================================================
set -e

INSTALL_DIR="/home/pi/bucket-trial"
REPO_SRC="$(cd "$(dirname "$0")/.." && pwd)"

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║  Backyard Bucket Trial — Node Setup          ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

# --- System packages ---
echo "→ Installing system packages..."
apt-get update -q
apt-get install -y -q \
  python3-pip python3-venv \
  libgpiod2 \
  i2c-tools \
  mosquitto-clients \
  git

# Enable I2C and serial interfaces (required for ADS1115, CO2 sensors)
echo "→ Enabling I2C and serial interfaces..."
raspi-config nonint do_i2c 0
raspi-config nonint do_serial_hw 0
raspi-config nonint do_serial_cons 1   # disable serial console (keep hardware)

# --- Project directory ---
echo "→ Creating install directory at $INSTALL_DIR ..."
mkdir -p "$INSTALL_DIR"/{config,logs}
cp -r "$REPO_SRC/pi_code/"* "$INSTALL_DIR/"
cp "$REPO_SRC/config/config.yaml" "$INSTALL_DIR/config/config.yaml"

# --- Python virtual environment ---
echo "→ Creating Python virtual environment..."
python3 -m venv "$INSTALL_DIR/venv"
"$INSTALL_DIR/venv/bin/pip" install --upgrade pip -q
"$INSTALL_DIR/venv/bin/pip" install -r "$INSTALL_DIR/requirements.txt" -q

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║  IMPORTANT — Edit your config before         ║"
echo "║  starting the service!                       ║"
echo "╚══════════════════════════════════════════════╝"
echo ""
echo "  Edit: $INSTALL_DIR/config/config.yaml"
echo ""
echo "  Key settings to change:"
echo "    node.role        → 'master', 'node2', or 'node3'"
echo "    node.bucket_id   → 'bucket1', 'bucket2', or 'bucket3'"
echo "    mqtt.broker_host → IP address of your master Pi"
echo "    sensors.*        → enable/disable each sensor"
echo "    pump.gpio_pin    → GPIO pin connected to relay"
echo ""

read -p "Open config in nano now? [y/N] " open_cfg
if [[ "$open_cfg" =~ ^[Yy]$ ]]; then
  nano "$INSTALL_DIR/config/config.yaml"
fi

# --- systemd sensor-node service ---
echo "→ Installing sensor-node systemd service..."
cat > /etc/systemd/system/sensor-node.service << EOF
[Unit]
Description=Backyard Bucket Trial — Sensor Node
After=network-online.target
Wants=network-online.target

[Service]
User=pi
WorkingDirectory=$INSTALL_DIR
ExecStart=$INSTALL_DIR/venv/bin/python3 sensor_node.py --config $INSTALL_DIR/config/config.yaml
Restart=on-failure
RestartSec=10
StandardOutput=append:$INSTALL_DIR/logs/sensor_node.log
StandardError=append:$INSTALL_DIR/logs/sensor_node.log

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable sensor-node.service

echo ""
echo "→ Sensor node installed and enabled."
echo "  Start it now:  sudo systemctl start sensor-node"
echo "  View logs:     sudo journalctl -u sensor-node -f"
echo ""
echo "✓ Node setup complete!"
