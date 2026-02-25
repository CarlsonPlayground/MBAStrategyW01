#!/bin/bash
# =============================================================
# Backyard Bucket Trial — MASTER Pi Additional Setup
# Run this AFTER install.sh, on Pi 1 only
#
# Installs:
#   • mosquitto MQTT broker
#   • master-server systemd service (Flask dashboard)
#   • Optional: Tailscale for remote access
# =============================================================
set -e

INSTALL_DIR="/home/pi/bucket-trial"

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║  Backyard Bucket Trial — Master Setup        ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

# --- MQTT Broker ---
echo "→ Installing and starting mosquitto MQTT broker..."
apt-get install -y -q mosquitto
systemctl enable mosquitto
systemctl start mosquitto
echo "  Mosquitto running on port 1883"

# --- Master server systemd service ---
echo "→ Installing master-server systemd service..."
cat > /etc/systemd/system/master-server.service << EOF
[Unit]
Description=Backyard Bucket Trial — Master Server (Dashboard)
After=network-online.target mosquitto.service
Wants=network-online.target

[Service]
User=pi
WorkingDirectory=$INSTALL_DIR
ExecStart=$INSTALL_DIR/venv/bin/python3 master_server.py --config $INSTALL_DIR/config/config.yaml
Restart=on-failure
RestartSec=10
StandardOutput=append:$INSTALL_DIR/logs/master_server.log
StandardError=append:$INSTALL_DIR/logs/master_server.log

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable master-server.service

echo ""
echo "→ Finding this Pi's local IP address..."
LOCAL_IP=$(hostname -I | awk '{print $1}')
echo "  Local IP: $LOCAL_IP"
echo ""
echo "  Dashboard will be at: http://$LOCAL_IP:5000"
echo ""

# --- Tailscale (optional remote access) ---
echo "─────────────────────────────────────────────"
echo "  OPTIONAL: Tailscale remote access"
echo "  Free, no port forwarding needed."
echo "  Lets you access the dashboard from anywhere."
echo "─────────────────────────────────────────────"
read -p "Install Tailscale for remote access? [y/N] " install_ts
if [[ "$install_ts" =~ ^[Yy]$ ]]; then
  curl -fsSL https://tailscale.com/install.sh | sh
  tailscale up
  TS_IP=$(tailscale ip -4 2>/dev/null || echo "run 'tailscale ip -4' after reboot")
  echo ""
  echo "  Tailscale IP: $TS_IP"
  echo "  Remote dashboard: http://$TS_IP:5000"
fi

echo ""
echo "→ Start services now:"
echo "  sudo systemctl start sensor-node"
echo "  sudo systemctl start master-server"
echo ""
echo "→ View logs:"
echo "  sudo journalctl -u master-server -f"
echo "  sudo journalctl -u sensor-node -f"
echo ""
echo "✓ Master setup complete!"
