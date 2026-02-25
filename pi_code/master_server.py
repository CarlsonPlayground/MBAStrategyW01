#!/usr/bin/env python3
"""
master_server.py — runs ONLY on the designated master Pi (Pi 1).

Responsibilities:
  • MQTT subscriber — receives readings from all 3 sensor nodes
  • SQLite writes — persists every reading
  • Flask web server — serves the dashboard UI and REST API
  • Socket.IO — pushes live data to the browser
  • APScheduler — handles automatic irrigation schedules
  • Google Sheets sync — batches rows to the Apps Script webhook
  • ntfy.sh alerts — pushes phone notifications when things go wrong

Usage:
  python3 master_server.py --config /path/to/config.yaml
"""
import argparse
import json
import logging
import signal
import sys
import threading
import time
from datetime import datetime, timezone
from typing import Optional

import paho.mqtt.client as mqtt
import requests
import yaml
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from flask import Flask, jsonify, render_template, request
from flask_socketio import SocketIO, emit

from database import Database
from cloud import SheetsSyncer

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[
        logging.StreamHandler(sys.stdout),
        logging.FileHandler("/tmp/master_server.log"),
    ],
)
logger = logging.getLogger("master_server")

# MQTT topics (mirror sensor_node.py)
TOPIC_ALL_SENSORS  = "sensors/#"
TOPIC_ALL_HEARTBEATS = "status/+/heartbeat"
TOPIC_ALL_PUMP_STATUS = "status/+/pump"
TOPIC_PUMP_CMD = "commands/pump"

# Flask app
app = Flask(__name__, template_folder="templates", static_folder="static")
app.config["SECRET_KEY"] = "backyardtrial"
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="eventlet")


class MasterServer:
    def __init__(self, config: dict):
        self.cfg = config
        self.master_cfg = config.get("master", {})
        self.mqtt_cfg   = config.get("mqtt", {})

        db_path = self.master_cfg.get("database_path", "/home/pi/buckets.db")
        self.db = Database(db_path)

        # Track heartbeats: {bucket_id: last_seen_timestamp}
        self._heartbeats: dict = {}
        self._heartbeat_lock = threading.Lock()

        # Track current pump state
        self._pump_running = False
        self._pump_duration = 30

        # Google Sheets
        sheets_url = self.master_cfg.get("sheets_webhook_url", "")
        self.syncer = SheetsSyncer(sheets_url, self.db)

        # ntfy topic
        self._ntfy_topic = self.master_cfg.get("ntfy_topic", "my-backyard-trial")

        # Alert config
        self._alert_cfg = self.master_cfg.get("alerts", {})
        self._pi_offline_secs = self._alert_cfg.get("pi_offline_seconds", 120)

        # MQTT client
        self.mqtt = mqtt.Client(client_id="master-server")
        self.mqtt.on_connect    = self._on_connect
        self.mqtt.on_message    = self._on_message
        self.mqtt.on_disconnect = self._on_disconnect

        # Scheduler
        self.scheduler = BackgroundScheduler()
        self._setup_scheduler()

        # Store reference on app so routes can access it
        app.master = self

    # ------------------------------------------------------------------
    # Scheduler
    # ------------------------------------------------------------------

    def _setup_scheduler(self):
        # Monitor Pi heartbeats every 60s
        self.scheduler.add_job(self._check_heartbeats, "interval", seconds=60, id="heartbeat_check")

        # Irrigation schedule (read from DB settings, reloaded dynamically)
        self._reload_irrigation_schedule()

        # Sheets sync every 5 minutes
        self.scheduler.add_job(lambda: self.syncer.sync_now(), "interval", minutes=5, id="sheets_sync")

    def _reload_irrigation_schedule(self):
        irr = self.db.get_setting("irrigation", {})
        if self.scheduler.get_job("irrigation"):
            self.scheduler.remove_job("irrigation")

        if irr.get("enabled") and irr.get("schedule"):
            try:
                trigger = CronTrigger.from_crontab(irr["schedule"])
                duration = irr.get("duration_seconds", 30)
                self.scheduler.add_job(
                    lambda: self._fire_all_pumps(duration),
                    trigger, id="irrigation"
                )
                logger.info(f"Irrigation scheduled: '{irr['schedule']}' for {duration}s")
            except Exception as e:
                logger.error(f"Bad irrigation schedule: {e}")

    # ------------------------------------------------------------------
    # MQTT
    # ------------------------------------------------------------------

    def _on_connect(self, client, userdata, flags, rc):
        if rc == 0:
            logger.info("Master connected to MQTT broker")
            client.subscribe(TOPIC_ALL_SENSORS)
            client.subscribe(TOPIC_ALL_HEARTBEATS)
            client.subscribe(TOPIC_ALL_PUMP_STATUS)
        else:
            logger.error(f"MQTT connect failed: rc={rc}")

    def _on_disconnect(self, client, userdata, rc):
        logger.warning(f"MQTT disconnected (rc={rc}) — reconnecting ...")

    def _on_message(self, client, userdata, msg):
        try:
            payload = json.loads(msg.payload.decode())
        except Exception:
            return

        topic = msg.topic

        if topic.startswith("sensors/"):
            self._handle_sensor_reading(payload)
        elif "/heartbeat" in topic:
            self._handle_heartbeat(payload)
        elif "/pump" in topic:
            self._handle_pump_status(payload)

    def _handle_sensor_reading(self, payload: dict):
        try:
            self.db.insert_reading(payload)
        except Exception as e:
            logger.error(f"DB write error: {e}")

        # Check thresholds
        self._check_threshold(payload)

        # Push to dashboard via WebSocket
        socketio.emit("sensor_reading", payload)

    def _handle_heartbeat(self, payload: dict):
        bid = payload.get("bucket_id")
        if not bid:
            return
        with self._heartbeat_lock:
            self._heartbeats[bid] = time.time()
        socketio.emit("pi_status", {
            "bucket_id": bid,
            "online": True,
            "node_name": payload.get("node_name"),
            "sensors": payload.get("sensors", []),
            "pump_running": payload.get("pump_running", False),
            "interval_seconds": payload.get("interval_seconds", 60),
            "timestamp": payload.get("timestamp"),
        })

    def _handle_pump_status(self, payload: dict):
        socketio.emit("pump_event", payload)
        status = payload.get("status")
        bid    = payload.get("bucket_id")
        self.db.log_event("pump", f"Pump {status}", bucket_id=bid)

    # ------------------------------------------------------------------
    # Heartbeat monitoring
    # ------------------------------------------------------------------

    def _check_heartbeats(self):
        now = time.time()
        with self._heartbeat_lock:
            snapshot = dict(self._heartbeats)

        for bid, last_seen in snapshot.items():
            age = now - last_seen
            if age > self._pi_offline_secs:
                msg = f"{bid} Pi appears OFFLINE (last seen {int(age)}s ago)"
                logger.warning(msg)
                self.db.log_event("alert", msg, bucket_id=bid)
                self._send_alert(f"ALERT: {msg}")
                socketio.emit("pi_status", {"bucket_id": bid, "online": False})

    # ------------------------------------------------------------------
    # Threshold alerts
    # ------------------------------------------------------------------

    def _check_threshold(self, reading: dict):
        st  = reading.get("sensor_type")
        val = reading.get("value", 0)
        bid = reading.get("bucket_id", "?")

        alert_map = {
            "co2":         ("co2_high_ppm",          lambda v, t: v > t, "CO2 HIGH"),
            "soil_moisture": ("soil_moisture_low_percent", lambda v, t: v < t, "Soil moisture LOW"),
            "temperature": ("temperature_high_c",    lambda v, t: v > t, "Temperature HIGH"),
        }

        if st in alert_map:
            key, check, label = alert_map[st]
            threshold = self._alert_cfg.get(key)
            if threshold is not None and check(val, threshold):
                msg = f"{label} on {bid}: {val} (threshold {threshold})"
                logger.warning(msg)
                self._send_alert(f"ALERT: {msg}")

    # ------------------------------------------------------------------
    # ntfy.sh push notifications
    # ------------------------------------------------------------------

    def _send_alert(self, message: str):
        if not self._ntfy_topic:
            return
        try:
            requests.post(
                f"https://ntfy.sh/{self._ntfy_topic}",
                data=message.encode("utf-8"),
                headers={"Title": "Backyard Trial Alert", "Priority": "high"},
                timeout=5,
            )
        except Exception as e:
            logger.warning(f"ntfy alert failed: {e}")

    # ------------------------------------------------------------------
    # Pump control
    # ------------------------------------------------------------------

    def _fire_all_pumps(self, duration_seconds: int):
        logger.info(f"Firing all pumps for {duration_seconds}s")
        cmd = {"action": "start", "duration_seconds": duration_seconds}
        self.mqtt.publish(TOPIC_PUMP_CMD, json.dumps(cmd), qos=1)
        self.db.log_event("pump", f"Irrigation triggered: {duration_seconds}s")
        self._send_alert(f"Irrigation started: {duration_seconds}s")
        socketio.emit("pump_event", {"status": "all_started", "duration_seconds": duration_seconds})

    def _stop_all_pumps(self):
        logger.info("Stopping all pumps")
        cmd = {"action": "stop"}
        self.mqtt.publish(TOPIC_PUMP_CMD, json.dumps(cmd), qos=1)
        self.db.log_event("pump", "All pumps stopped manually")

    # ------------------------------------------------------------------
    # Flask REST API
    # ------------------------------------------------------------------

    def register_routes(self):
        @app.route("/")
        def index():
            return render_template("index.html")

        @app.route("/api/readings")
        def api_readings():
            bucket_id   = request.args.get("bucket")
            sensor_type = request.args.get("sensor")
            hours       = int(request.args.get("hours", 24))
            limit       = int(request.args.get("limit", 1000))
            rows = self.db.get_readings(bucket_id, sensor_type, hours, limit)
            return jsonify(rows)

        @app.route("/api/latest")
        def api_latest():
            bucket_id = request.args.get("bucket")
            rows = self.db.get_latest_per_sensor(bucket_id)
            return jsonify(rows)

        @app.route("/api/status")
        def api_status():
            now = time.time()
            with self._heartbeat_lock:
                snapshot = dict(self._heartbeats)
            statuses = {
                bid: {
                    "online": (now - ts) < self._pi_offline_secs,
                    "last_seen_seconds_ago": int(now - ts),
                }
                for bid, ts in snapshot.items()
            }
            return jsonify(statuses)

        @app.route("/api/settings", methods=["GET"])
        def api_get_settings():
            return jsonify(self.db.get_all_settings())

        @app.route("/api/settings", methods=["POST"])
        def api_set_settings():
            data = request.get_json()
            if not data:
                return jsonify({"error": "No JSON body"}), 400
            for key, value in data.items():
                self.db.set_setting(key, value)
            # If irrigation settings changed, reload the schedule
            if "irrigation" in data:
                self._reload_irrigation_schedule()
            return jsonify({"status": "ok"})

        @app.route("/api/pump/trigger", methods=["POST"])
        def api_pump_trigger():
            body = request.get_json() or {}
            duration = int(body.get("duration_seconds", 30))
            self._fire_all_pumps(duration)
            return jsonify({"status": "ok", "duration_seconds": duration})

        @app.route("/api/pump/stop", methods=["POST"])
        def api_pump_stop():
            self._stop_all_pumps()
            return jsonify({"status": "ok"})

        @app.route("/api/events")
        def api_events():
            rows = self.db.get_events(limit=200)
            return jsonify(rows)

        @app.route("/api/sync", methods=["POST"])
        def api_sync():
            result = self.syncer.sync_now()
            return jsonify(result)

        @app.route("/api/interval", methods=["POST"])
        def api_set_interval():
            body = request.get_json() or {}
            interval = int(body.get("interval_seconds", 60))
            self.db.set_setting("collection_interval_seconds", interval)
            # Broadcast new interval to all nodes via MQTT
            cmd = {"action": "set_interval", "interval_seconds": interval}
            self.mqtt.publish("commands/settings", json.dumps(cmd), qos=1)
            return jsonify({"status": "ok", "interval_seconds": interval})

    # ------------------------------------------------------------------
    # Main
    # ------------------------------------------------------------------

    def run(self):
        broker = self.mqtt_cfg["broker_host"]
        port   = self.mqtt_cfg.get("broker_port", 1883)

        self.mqtt.connect_async(broker, port)
        self.mqtt.loop_start()

        self.syncer.start()
        self.scheduler.start()
        self.register_routes()

        host = self.master_cfg.get("web_host", "0.0.0.0")
        port = self.master_cfg.get("web_port", 5000)

        logger.info(f"Master server starting at http://{host}:{port}")
        socketio.run(app, host=host, port=port, allow_unsafe_werkzeug=True)

        # Shutdown
        self.scheduler.shutdown()
        self.syncer.stop()
        self.mqtt.loop_stop()
        self.mqtt.disconnect()


def main():
    parser = argparse.ArgumentParser(description="Backyard Bucket Trial — Master Server")
    parser.add_argument("--config", default="/home/pi/bucket-trial/config/config.yaml")
    args = parser.parse_args()

    with open(args.config) as f:
        cfg = yaml.safe_load(f)

    server = MasterServer(cfg)
    server.run()


if __name__ == "__main__":
    main()
