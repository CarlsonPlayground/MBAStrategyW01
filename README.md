# Backyard Bucket Trial System

A complete IoT system for a 3-bucket crop comparison trial using Raspberry Pis, with real-time sensor monitoring, automated irrigation, Google Sheets logging, and a live web dashboard.

---

## System Overview

```
                Wi-Fi (home network)
                        │
       ┌────────────────┼────────────────┐
       │                │                │
  ┌────▼────┐      ┌────▼────┐      ┌────▼────┐
  │  Pi 1   │      │  Pi 2   │      │  Pi 3   │
  │ MASTER  │      │ Node 2  │      │ Node 3  │
  │         │      │         │      │         │
  │Bucket 1 │      │Bucket 2 │      │Bucket 3 │
  │ sensors │      │ sensors │      │ sensors │
  │  pump   │      │  pump   │      │  pump   │
  └────┬────┘      └─────────┘      └─────────┘
       │
  ┌────▼────────────────────────────────┐
  │  Pi 1 also runs:                    │
  │  • MQTT broker (mosquitto)          │
  │  • Flask web dashboard              │
  │  • SQLite database                  │
  │  • Google Sheets sync               │
  │  • ntfy.sh push alerts              │
  └─────────────────────────────────────┘
       │
  ┌────▼──────────┐    ┌─────────────────┐
  │ Your browser  │    │  Google Sheets  │
  │ phone/laptop  │    │  (auto-updated) │
  └───────────────┘    └─────────────────┘
```

---

## Hardware You Need (per bucket/Pi)

| Item | Purpose |
|------|---------|
| Raspberry Pi (any model with GPIO) | Main controller |
| MH-Z19B CO₂ sensor | CO₂ measurement |
| Capacitive soil moisture sensor | Soil moisture |
| ADS1115 16-bit ADC | Analog sensor conversion (I2C) |
| DHT22 sensor | Temperature + humidity |
| ORP probe + signal board | Water/bleach oxidation level |
| 5V relay module | Pump control |
| 12V submersible pump + tubing | Irrigation |
| Power supply | Pi + sensors + pump |

> **Tip:** Add new sensors anytime — edit `config.yaml` and add a sensor class in `pi_code/sensors/`.

---

## Quick Start

### Step 1 — Set up all three Pis

Clone this repo on each Pi (or copy the folder via USB):

```bash
git clone <repo-url> bucket-trial
cd bucket-trial
sudo ./setup/install.sh
```

The script will:
- Install system packages (Python, I2C tools, mosquitto client)
- Enable I2C and serial on the Pi
- Create a Python virtual environment
- Copy files to `/home/pi/bucket-trial/`
- Install the `sensor-node` systemd service

### Step 2 — Set up the master Pi (Pi 1 only)

```bash
sudo ./setup/install_master.sh
```

This additionally installs:
- **mosquitto** MQTT broker (the hub all Pis talk through)
- **master-server** systemd service (Flask dashboard + cloud sync)
- **Tailscale** (optional, for remote access from your phone/anywhere)

### Step 3 — Configure each Pi

Edit `/home/pi/bucket-trial/config/config.yaml` **on each Pi**:

```yaml
node:
  role: "master"       # Change to "node2" or "node3" on other Pis
  bucket_id: "bucket1" # Change to "bucket2" or "bucket3"
  name: "Bucket 1 - Control"

mqtt:
  broker_host: "192.168.1.100"  # ← Master Pi's local IP (find with: hostname -I)

sensors:
  co2:
    enabled: true
    type: "mhz19b"        # or "scd30", or "mock" to test without hardware
  soil_moisture:
    enabled: true
  temperature:
    enabled: true
  water_quality:
    enabled: true
  # etc.

pump:
  gpio_pin: 17  # ← GPIO pin connected to relay IN
```

### Step 4 — Wire up sensors and relay

| Sensor | Connection |
|--------|-----------|
| MH-Z19B CO₂ | UART — TX→Pi RX, RX→Pi TX, 5V, GND |
| ADS1115 | I2C — SDA→GPIO2, SCL→GPIO3, 3.3V, GND |
| Soil moisture | ADS1115 channel 0 |
| ORP probe board | ADS1115 channel 1 |
| DHT22 | Data→GPIO4, 3.3V, GND (10kΩ pull-up) |
| Relay IN | GPIO17 (or whatever you set in config) |
| Relay power | 5V from Pi or external supply |

### Step 5 — Start everything

**On each sensor Pi (Pi 2, Pi 3):**
```bash
sudo systemctl start sensor-node
sudo systemctl status sensor-node
```

**On master Pi (Pi 1):**
```bash
sudo systemctl start mosquitto
sudo systemctl start sensor-node    # Pi 1 also reads its own sensors
sudo systemctl start master-server  # Web dashboard
```

**Open the dashboard** in any browser on your network:
```
http://<master-pi-IP>:5000
```

---

## Dashboard Features

- **Live sensor readings** — each bucket column updates in real time
- **Out-of-range alerts** — cards highlight yellow/red when values are abnormal
- **3-bucket comparison charts** — overlay all 3 buckets on a single timeline
- **Pump control** — trigger all 3 pumps at once with a configurable duration
- **Emergency stop** — cut all pumps immediately
- **Sampling interval** — adjust how often data is collected from the dashboard
- **Automatic irrigation schedule** — cron-style scheduling (e.g. 7 AM + 6 PM daily)
- **Event log** — full history of pump events and alerts
- **Pi online/offline status** — dashboard shows if a Pi stops responding

---

## Google Sheets Integration (No API Key Needed)

1. Create a new Google Sheet
2. Go to **Extensions → Apps Script**
3. Paste the contents of `google_apps_script/Code.gs`
4. Click **Save**, then **Deploy → New deployment**
   - Type: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
5. Click **Deploy** → copy the URL it gives you
6. Open the dashboard → **Settings** tab → paste the URL
7. Click **Save** and then **Sync to Google Sheets**

Data is automatically synced every 5 minutes, or on-demand from the dashboard. Each sensor type gets its own sheet tab (CO2, soil_moisture, temperature, etc.).

---

## Push Alerts (Free, No Account Needed)

1. Install the **ntfy** app on your phone (iOS or Android — free)
2. In the app, subscribe to a unique topic name (e.g. `my-backyard-trial-2025`)
3. Open the dashboard → **Settings** → enter your topic name
4. Click **Save**

You'll get a push notification when:
- Any Pi goes offline (stops sending heartbeat)
- CO₂ exceeds the alert threshold
- Soil moisture drops below the alert threshold
- Temperature exceeds the alert threshold
- Irrigation is triggered

---

## Remote Access (Free, No Port Forwarding)

Install **Tailscale** on the master Pi and your phone/laptop:

```bash
# On master Pi (included in install_master.sh)
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
tailscale ip -4   # note this IP
```

Install the Tailscale app on your phone → sign in to the same account.

Access the dashboard from anywhere:
```
http://<tailscale-ip>:5000
```

---

## Adding New Sensors

1. Create a new file in `pi_code/sensors/your_sensor.py` inheriting from `BaseSensor`
2. Add it to `sensor_registry.py`
3. Add a config section in `config.yaml`
4. Add display metadata in `dashboard.js` `SENSOR_META`

The system is designed to be extended — you can add water temperature, light sensors, EC sensors, flow meters, etc. without changing the core architecture.

---

## File Structure

```
bucket-trial/
├── config/
│   └── config.yaml              # Main config (edit per Pi)
├── pi_code/
│   ├── sensor_node.py           # Runs on ALL 3 Pis
│   ├── master_server.py         # Runs on Pi 1 only
│   ├── database.py              # SQLite layer
│   ├── requirements.txt
│   ├── sensors/
│   │   ├── co2_sensor.py
│   │   ├── soil_moisture.py
│   │   ├── temperature.py
│   │   ├── water_quality.py
│   │   └── sensor_registry.py
│   ├── pumps/
│   │   └── pump_controller.py
│   ├── cloud/
│   │   └── sheets_sync.py
│   ├── templates/
│   │   └── index.html           # Dashboard HTML
│   └── static/
│       ├── css/style.css
│       └── js/
│           ├── dashboard.js
│           └── charts.js
├── google_apps_script/
│   └── Code.gs                  # Paste into Google Sheets
└── setup/
    ├── install.sh               # Run on all 3 Pis
    └── install_master.sh        # Run on Pi 1 only
```

---

## Troubleshooting

**Sensor node won't connect to MQTT:**
- Check `mqtt.broker_host` in config matches the master Pi's IP
- Run `hostname -I` on master Pi to get its IP
- Make sure mosquitto is running: `sudo systemctl status mosquitto`

**I2C sensor not detected:**
- Run `i2cdetect -y 1` to list connected I2C devices
- Check wiring (SDA→GPIO2, SCL→GPIO3)
- Make sure I2C is enabled: `sudo raspi-config` → Interface Options → I2C

**CO₂ sensor reads 0 or error:**
- Make sure serial console is disabled: `sudo raspi-config` → Interface Options → Serial Port → No (login shell), Yes (hardware)
- Check UART port in config: try `/dev/ttyAMA0` if `/dev/ttyS0` doesn't work

**Pump not responding:**
- Check `pump.gpio_pin` in config matches actual wiring
- Toggle `pump.active_low` (some relays fire on HIGH, some on LOW)
- Test relay with: `python3 -c "from gpiozero import OutputDevice; r = OutputDevice(17); r.on(); import time; time.sleep(2); r.off()"`

**Dashboard not loading:**
- Check master server is running: `sudo systemctl status master-server`
- Check logs: `sudo journalctl -u master-server -n 50`
