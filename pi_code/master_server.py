#!/usr/bin/env python3
"""
master_server.py — runs ONLY on the designated master Pi (Pi 1).

Responsibilities:
  • MQTT subscriber — receives readings from all sensor nodes
  • SQLite writes — persists every reading with trial-phase tagging
  • Flask web server — serves the dashboard UI and REST API
  • Socket.IO — pushes live data to the browser
  • APScheduler — pulse irrigation schedule execution + heartbeat monitoring
  • Google Sheets sync — batches rows to Apps Script webhook
  • ntfy.sh alerts — phone notifications for threshold, deviation, and offline events

New in this version:
  • Pump calibration (time + volume → flow rate in inches)
  • ET-based weekly irrigation planning (ETc → 7-day pulse schedule)
  • Pulse irrigation execution with actual-vs-plan logging
  • Trial phase management (setup / crop / transition labels)
  • Plan deviation alerts (ntfy.sh + event log)
  • Health-check endpoints for all subsystems

Usage:
  python3 master_server.py --config /path/to/config.yaml
"""
import argparse
import json
import logging
import signal
import smtplib
import sys
import threading
import time
from datetime import datetime, timezone
from email.mime.text import MIMEText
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
from irrigation import ETPlanBuilder, PulseScheduler

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[
        logging.StreamHandler(sys.stdout),
        logging.FileHandler("/tmp/master_server.log"),
    ],
)
logger = logging.getLogger("master_server")

TOPIC_ALL_SENSORS       = "sensors/#"
TOPIC_ALL_HEARTBEATS    = "status/+/heartbeat"
TOPIC_ALL_PUMP_STATUS   = "status/+/pump"
TOPIC_PUMP_CMD          = "commands/pump"

app = Flask(__name__, template_folder="templates", static_folder="static")
app.config["SECRET_KEY"] = "backyardtrial"
socketio = SocketIO(app, cors_allowed_origins="*", async_mode="eventlet")

BUCKET_IDS = ["bucket1", "bucket2", "bucket3"]


class MasterServer:
    def __init__(self, config: dict):
        self.cfg        = config
        self.master_cfg = config.get("master", {})
        self.mqtt_cfg   = config.get("mqtt", {})

        db_path    = self.master_cfg.get("database_path", "/home/pi/buckets.db")
        self.db    = Database(db_path)

        self._heartbeats: dict  = {}
        self._heartbeat_lock    = threading.Lock()
        self._pump_running      = False

        # Google Sheets
        sheets_url   = self.master_cfg.get("sheets_webhook_url", "")
        self.syncer  = SheetsSyncer(sheets_url, self.db)

        self._ntfy_topic = self.master_cfg.get("ntfy_topic", "my-backyard-trial")
        self._alert_cfg  = self.master_cfg.get("alerts", {})
        self._pi_offline_secs = self._alert_cfg.get("pi_offline_seconds", 120)

        # Email config (loaded from settings DB, overridden by config.yaml)
        self._email_cfg: dict = self.master_cfg.get("email", {})

        # Scheduler
        self.scheduler = BackgroundScheduler()

        # Flow rates from DB calibrations (refreshed lazily)
        self._flow_rates: dict = {}
        self._refresh_flow_rates()

        # Pulse scheduler (integrates with APScheduler)
        self.pulse_sched = PulseScheduler(
            db=self.db,
            scheduler=self.scheduler,
            fire_pump=self._fire_pump_for_bucket,
            send_alert=self._send_alert,
            flow_rates=self._flow_rates,
        )

        # MQTT
        self.mqtt = mqtt.Client(client_id="master-server")
        self.mqtt.on_connect    = self._on_connect
        self.mqtt.on_message    = self._on_message
        self.mqtt.on_disconnect = self._on_disconnect

        self._setup_scheduler()
        app.master = self

    # ──────────────────────────────────────────────────────────────
    # Flow rates
    # ──────────────────────────────────────────────────────────────

    def _refresh_flow_rates(self):
        for bid in BUCKET_IDS:
            rate = self.db.get_active_flow_rate(bid)
            if rate:
                self._flow_rates[bid] = rate
        if self._flow_rates:
            self.pulse_sched.flow_rates = self._flow_rates if hasattr(self, "pulse_sched") else self._flow_rates

    def _avg_flow_rate(self) -> float:
        rates = list(self._flow_rates.values())
        if rates:
            return sum(rates) / len(rates)
        # fallback from config
        return self.master_cfg.get("irrigation_contactor", {}).get(
            "flow_rate_in_per_sec", 0.001
        )

    # ──────────────────────────────────────────────────────────────
    # Scheduler
    # ──────────────────────────────────────────────────────────────

    def _setup_scheduler(self):
        # Heartbeat monitor every 60 s
        self.scheduler.add_job(
            self._check_heartbeats, "interval", seconds=60, id="heartbeat_check"
        )
        # Legacy cron schedule (kept for simple manual use)
        self._reload_irrigation_schedule()
        # Sheets sync every 5 min
        self.scheduler.add_job(
            lambda: self.syncer.sync_now(), "interval", minutes=5, id="sheets_sync"
        )
        # Health check every 60 s
        self.scheduler.add_job(
            self._health_check, "interval", seconds=60, id="health_check"
        )
        # pH calibration due-date check daily at 8 AM
        self.scheduler.add_job(
            self._check_ph_calibrations_due, "cron", hour=8, minute=0,
            id="ph_cal_check"
        )

    def _reload_irrigation_schedule(self):
        irr = self.db.get_setting("irrigation", {})
        if self.scheduler.get_job("irrigation_cron"):
            self.scheduler.remove_job("irrigation_cron")
        if irr.get("enabled") and irr.get("schedule"):
            try:
                trigger   = CronTrigger.from_crontab(irr["schedule"])
                duration  = irr.get("duration_seconds", 30)
                self.scheduler.add_job(
                    lambda: self._fire_all_pumps(duration),
                    trigger, id="irrigation_cron"
                )
                logger.info(f"Cron irrigation: '{irr['schedule']}' for {duration}s")
            except Exception as e:
                logger.error(f"Bad irrigation schedule: {e}")

    # ──────────────────────────────────────────────────────────────
    # MQTT
    # ──────────────────────────────────────────────────────────────

    def _on_connect(self, client, userdata, flags, rc):
        if rc == 0:
            logger.info("Master connected to MQTT broker")
            client.subscribe(TOPIC_ALL_SENSORS)
            client.subscribe(TOPIC_ALL_HEARTBEATS)
            client.subscribe(TOPIC_ALL_PUMP_STATUS)
        else:
            logger.error(f"MQTT connect failed: rc={rc}")

    def _on_disconnect(self, client, userdata, rc):
        logger.warning(f"MQTT disconnected (rc={rc}) — reconnecting…")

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
        self._check_threshold(payload)
        socketio.emit("sensor_reading", payload)

    def _handle_heartbeat(self, payload: dict):
        bid = payload.get("bucket_id")
        if not bid:
            return
        with self._heartbeat_lock:
            self._heartbeats[bid] = time.time()
        socketio.emit("pi_status", {
            "bucket_id":        bid,
            "online":           True,
            "node_name":        payload.get("node_name"),
            "sensors":          payload.get("sensors", []),
            "pump_running":     payload.get("pump_running", False),
            "interval_seconds": payload.get("interval_seconds", 60),
            "timestamp":        payload.get("timestamp"),
        })

    def _handle_pump_status(self, payload: dict):
        socketio.emit("pump_event", payload)
        status = payload.get("status")
        bid    = payload.get("bucket_id")
        self.db.log_event("pump", f"Pump {status}", bucket_id=bid)

    # ──────────────────────────────────────────────────────────────
    # Heartbeat monitoring
    # ──────────────────────────────────────────────────────────────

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

    # ──────────────────────────────────────────────────────────────
    # Health check
    # ──────────────────────────────────────────────────────────────

    def _health_check(self):
        """
        Check that all expected systems are functioning and alert on issues.
        Checks: MQTT connection, active irrigation plan, sensor freshness.
        """
        issues = []

        # MQTT connected?
        if not self.mqtt.is_connected():
            issues.append("MQTT broker disconnected")

        # Sensors reported recently?
        now = time.time()
        with self._heartbeat_lock:
            snapshot = dict(self._heartbeats)
        for bid in BUCKET_IDS:
            last = snapshot.get(bid)
            if last and (now - last) > self._pi_offline_secs:
                issues.append(f"{bid} sensor node silent")

        # Active plan but no flow-rate calibration?
        plan = self.db.get_active_plan()
        if plan:
            for bid in BUCKET_IDS:
                if bid not in self._flow_rates:
                    issues.append(
                        f"No pump calibration for {bid} — flow rate unknown"
                    )

        if issues:
            for issue in issues:
                logger.warning(f"Health check: {issue}")
                self.db.log_event("health", issue)
            self._send_alert("HEALTH CHECK ISSUES:\n" + "\n".join(issues))

        # Push health summary over WebSocket
        socketio.emit("health_status", {
            "ok":     len(issues) == 0,
            "issues": issues,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        })

    # ──────────────────────────────────────────────────────────────
    # Threshold alerts
    # ──────────────────────────────────────────────────────────────

    def _check_threshold(self, reading: dict):
        st  = reading.get("sensor_type")
        val = reading.get("value", 0)
        bid = reading.get("bucket_id", "?")
        alert_map = {
            "co2":           ("co2_high_ppm",          lambda v, t: v > t, "CO2 HIGH"),
            "soil_moisture": ("soil_moisture_low_percent", lambda v, t: v < t, "Soil moisture LOW"),
            "temperature":   ("temperature_high_c",    lambda v, t: v > t, "Temperature HIGH"),
        }
        if st in alert_map:
            key, check, label = alert_map[st]
            threshold = self._alert_cfg.get(key)
            if threshold is not None and check(val, threshold):
                msg = f"{label} on {bid}: {val} (threshold {threshold})"
                logger.warning(msg)
                self._send_alert(f"ALERT: {msg}")

    # ──────────────────────────────────────────────────────────────
    # ntfy.sh + email + notification center
    # ──────────────────────────────────────────────────────────────

    def _send_alert(self, message: str, title: str = "Backyard Trial Alert",
                    category: str = "alert", priority: str = "high",
                    bucket_id: Optional[str] = None):
        """Push ntfy.sh notification, log to DB notification center, optionally email."""
        # ntfy.sh push
        if self._ntfy_topic:
            try:
                requests.post(
                    f"https://ntfy.sh/{self._ntfy_topic}",
                    data=message.encode("utf-8"),
                    headers={"Title": title, "Priority": priority},
                    timeout=5,
                )
            except Exception as e:
                logger.warning(f"ntfy alert failed: {e}")

        # Log to notification center
        try:
            notif = self.db.add_notification(
                title=title,
                message=message,
                category=category,
                priority=priority,
                bucket_id=bucket_id,
                phase_id=self.db._current_phase_id(),
            )
            socketio.emit("notification", notif)
        except Exception as e:
            logger.warning(f"Notification log failed: {e}")

        # Optionally send email
        email_cfg = self._get_email_cfg()
        if email_cfg.get("enabled") and priority == "high":
            self._send_email(title, message, email_cfg)

    def _get_email_cfg(self) -> dict:
        """Merge config.yaml email settings with DB-stored overrides."""
        db_email = self.db.get_setting("email_config", {}) or {}
        merged = {**self._email_cfg, **db_email}
        return merged

    def _send_email(self, subject: str, body: str, email_cfg: Optional[dict] = None):
        cfg = email_cfg or self._get_email_cfg()
        if not cfg.get("enabled"):
            return
        to_addr   = cfg.get("to_email")
        from_addr = cfg.get("from_email", to_addr)
        host      = cfg.get("smtp_host", "smtp.gmail.com")
        port      = int(cfg.get("smtp_port", 587))
        username  = cfg.get("username", from_addr)
        password  = cfg.get("password", "")
        if not to_addr or not password:
            logger.warning("Email not configured (missing to_email or password)")
            return
        try:
            msg = MIMEText(body)
            msg["Subject"] = f"[Backyard Trial] {subject}"
            msg["From"]    = from_addr
            msg["To"]      = to_addr
            with smtplib.SMTP(host, port, timeout=10) as smtp:
                smtp.starttls()
                smtp.login(username, password)
                smtp.send_message(msg)
            logger.info(f"Email sent: {subject}")
        except Exception as e:
            logger.warning(f"Email send failed: {e}")

    def _check_ph_calibrations_due(self):
        """Check if any pH probes are due for calibration and notify."""
        try:
            statuses = self.db.get_ph_calibration_status()
        except Exception:
            return
        for s in statuses:
            if s["status"] == "overdue":
                msg = (
                    f"pH probe '{s.get('probe_label') or s['probe_id']}' "
                    f"is OVERDUE for calibration "
                    f"(due {s.get('next_due_date', 'unknown')})"
                )
                self._send_alert(msg, title="pH Probe Overdue",
                                 category="reminder", priority="high")
            elif s["status"] == "due_soon":
                msg = (
                    f"pH probe '{s.get('probe_label') or s['probe_id']}' "
                    f"is due for calibration soon "
                    f"(due {s.get('next_due_date', 'unknown')})"
                )
                self._send_alert(msg, title="pH Calibration Due Soon",
                                 category="reminder", priority="normal")

    # ──────────────────────────────────────────────────────────────
    # Pump helpers
    # ──────────────────────────────────────────────────────────────

    def _fire_all_pumps(self, duration_seconds: int):
        logger.info(f"Firing all pumps for {duration_seconds}s")
        cmd = {"action": "start", "duration_seconds": duration_seconds}
        self.mqtt.publish(TOPIC_PUMP_CMD, json.dumps(cmd), qos=1)
        self.db.log_event("pump", f"Irrigation triggered: {duration_seconds}s")
        self._send_alert(f"Irrigation started: {duration_seconds}s")
        socketio.emit("pump_event", {
            "status": "all_started",
            "duration_seconds": duration_seconds,
        })

    def _fire_pump_for_bucket(self, bucket_id: str, duration_seconds: int):
        cmd = {
            "action": "start",
            "duration_seconds": duration_seconds,
            "bucket_id": bucket_id,
        }
        self.mqtt.publish(TOPIC_PUMP_CMD, json.dumps(cmd), qos=1)
        socketio.emit("pump_event", {
            "status": "started",
            "bucket_id": bucket_id,
            "duration_seconds": duration_seconds,
        })

    def _stop_all_pumps(self):
        logger.info("Stopping all pumps")
        cmd = {"action": "stop"}
        self.mqtt.publish(TOPIC_PUMP_CMD, json.dumps(cmd), qos=1)
        self.db.log_event("pump", "All pumps stopped manually")

    # ──────────────────────────────────────────────────────────────
    # Flask routes
    # ──────────────────────────────────────────────────────────────

    def register_routes(self):  # noqa: C901

        @app.route("/")
        def index():
            return render_template("index.html")

        # ── Sensor readings ─────────────────────────────────────

        @app.route("/api/readings")
        def api_readings():
            bucket_id   = request.args.get("bucket")
            sensor_type = request.args.get("sensor")
            hours       = int(request.args.get("hours", 24))
            limit       = int(request.args.get("limit", 1000))
            phase_id    = request.args.get("phase_id", type=int)
            rows = self.db.get_readings(bucket_id, sensor_type, hours, limit, phase_id)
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

        # ── Settings ────────────────────────────────────────────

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
            if "irrigation" in data:
                self._reload_irrigation_schedule()
            return jsonify({"status": "ok"})

        # ── Pump control ─────────────────────────────────────────

        @app.route("/api/pump/trigger", methods=["POST"])
        def api_pump_trigger():
            body     = request.get_json() or {}
            duration = int(body.get("duration_seconds", 30))
            self._fire_all_pumps(duration)
            return jsonify({"status": "ok", "duration_seconds": duration})

        @app.route("/api/pump/stop", methods=["POST"])
        def api_pump_stop():
            self._stop_all_pumps()
            return jsonify({"status": "ok"})

        # ── Pump calibration ─────────────────────────────────────

        @app.route("/api/pump/calibrate", methods=["POST"])
        def api_pump_calibrate():
            """
            Input: { bucket_id, duration_seconds, volume_inches, notes? }
            The user runs the pump for duration_seconds and measures how many
            inches of water collected from one dripper ring.
            """
            body = request.get_json() or {}
            bucket_id = body.get("bucket_id")
            duration  = float(body.get("duration_seconds", 0))
            volume    = float(body.get("volume_inches", 0))
            notes     = body.get("notes", "")

            if not bucket_id:
                return jsonify({"error": "bucket_id required"}), 400
            if duration <= 0:
                return jsonify({"error": "duration_seconds must be > 0"}), 400
            if volume <= 0:
                return jsonify({"error": "volume_inches must be > 0"}), 400

            cal = self.db.add_pump_calibration(bucket_id, duration, volume, notes)
            self._refresh_flow_rates()
            self.pulse_sched.flow_rates = self._flow_rates

            self.db.log_event(
                "calibration",
                f"Pump calibration {bucket_id}: {volume}in in {duration}s "
                f"→ {cal['flow_rate_in_per_sec']:.6f} in/s",
            )
            return jsonify({
                "status": "ok",
                "flow_rate_in_per_sec": cal["flow_rate_in_per_sec"],
                "flow_rate_in_per_min": round(cal["flow_rate_in_per_sec"] * 60, 5),
                **cal,
            })

        @app.route("/api/pump/calibrations")
        def api_pump_calibrations():
            bucket_id = request.args.get("bucket")
            rows = self.db.get_pump_calibrations(bucket_id)
            return jsonify(rows)

        @app.route("/api/pump/flow_rate")
        def api_pump_flow_rate():
            """Return current active flow rates for all buckets."""
            self._refresh_flow_rates()
            rates = {}
            for bid in BUCKET_IDS:
                rate = self._flow_rates.get(bid)
                rates[bid] = {
                    "flow_rate_in_per_sec": rate,
                    "flow_rate_in_per_min": round(rate * 60, 5) if rate else None,
                    "calibrated": rate is not None,
                }
            return jsonify(rates)

        # ── ET / weekly planning ──────────────────────────────────

        @app.route("/api/et/weekly", methods=["GET"])
        def api_et_get():
            rows = self.db.get_et_weekly()
            return jsonify(rows)

        @app.route("/api/et/weekly", methods=["POST"])
        def api_et_post():
            """
            Input: { week_start_date, et_inches, kc, crop_name?, notes? }
            week_start_date is the Monday of the target week (ISO: YYYY-MM-DD).
            """
            body = request.get_json() or {}
            week = body.get("week_start_date")
            et   = float(body.get("et_inches", 0))
            kc   = float(body.get("kc", 1.0))
            crop = body.get("crop_name")
            notes = body.get("notes", "")

            if not week:
                return jsonify({"error": "week_start_date required"}), 400
            if et <= 0:
                return jsonify({"error": "et_inches must be > 0"}), 400

            entry = self.db.add_et_weekly(week, et, kc, crop, notes)
            return jsonify({"status": "ok", **entry})

        # ── Irrigation plan ───────────────────────────────────────

        @app.route("/api/irrigation/plan", methods=["GET"])
        def api_plan_list():
            plans = self.db.get_irrigation_plans()
            return jsonify(plans)

        @app.route("/api/irrigation/plan/active", methods=["GET"])
        def api_plan_active():
            plan = self.db.get_active_plan()
            return jsonify(plan or {})

        @app.route("/api/irrigation/plan", methods=["POST"])
        def api_plan_create():
            """
            Build a new weekly plan from ETc + pulse parameters.

            Input: {
              week_start_date,        # Monday ISO date
              et_inches,              # reference ET for the week (inches)
              kc,                     # crop coefficient (ETc = et × kc)
              crop_name?,
              pulse_duration_seconds, # seconds per pulse
              pulse_interval_minutes, # minimum gap between pulses
              irrigation_days?,       # list e.g. ["mon","tue",...] default all 7
              application_efficiency?,# 0–1, default 0.9
              notes?
            }
            """
            body = request.get_json() or {}
            week     = body.get("week_start_date")
            et_in    = float(body.get("et_inches", 0))
            kc       = float(body.get("kc", 1.0))
            crop     = body.get("crop_name")
            pulse_dur = int(body.get("pulse_duration_seconds", 30))
            pulse_int = int(body.get("pulse_interval_minutes", 60))
            irr_days  = body.get("irrigation_days")
            eff       = float(body.get("application_efficiency", 0.9))
            notes     = body.get("notes", "")

            if not week:
                return jsonify({"error": "week_start_date required"}), 400
            if et_in <= 0:
                return jsonify({"error": "et_inches must be > 0"}), 400
            if pulse_dur <= 0:
                return jsonify({"error": "pulse_duration_seconds must be > 0"}), 400

            avg_rate = self._avg_flow_rate()
            if avg_rate <= 0:
                return jsonify({
                    "error": "No pump calibration on file. "
                             "Run a calibration first (/api/pump/calibrate)."
                }), 400

            etc_inches = round(et_in * kc, 4)
            try:
                builder = ETPlanBuilder(avg_rate, eff)
                plan_json = builder.build(etc_inches, pulse_dur, pulse_int, irr_days)
            except ValueError as e:
                return jsonify({"error": str(e)}), 400

            summary = plan_json.pop("__summary__", {})
            pulses_per_day = summary.get("pulses_per_day", 1)

            plan = self.db.create_irrigation_plan(
                week_start_date=week,
                etc_inches=etc_inches,
                pulse_duration_seconds=pulse_dur,
                pulse_interval_minutes=pulse_int,
                pulses_per_day=pulses_per_day,
                plan_json=plan_json,
                crop_name=crop,
                notes=notes,
            )

            # Reload pulse scheduler with new plan
            self.pulse_sched.reload_plan()
            self.db.log_event(
                "plan",
                f"New irrigation plan #{plan['id']} created for week {week} "
                f"({etc_inches:.3f} in ETc, {pulses_per_day} pulses/day × {pulse_dur}s)",
            )
            self._send_alert(
                f"📋 New irrigation plan for week of {week}: "
                f"{etc_inches:.3f}in ETc, {pulses_per_day} pulses/day"
            )
            return jsonify({"status": "ok", "plan": plan, "summary": summary})

        @app.route("/api/irrigation/plan/<int:plan_id>", methods=["GET"])
        def api_plan_get(plan_id: int):
            plan = self.db.get_irrigation_plan(plan_id)
            if not plan:
                return jsonify({"error": "Not found"}), 404
            return jsonify(plan)

        @app.route("/api/irrigation/plan/<int:plan_id>", methods=["PUT"])
        def api_plan_update(plan_id: int):
            """Adjust a plan mid-week (change pulse duration, schedule, etc.)."""
            body = request.get_json() or {}
            ok = self.db.update_irrigation_plan(plan_id, body)
            if not ok:
                return jsonify({"error": "Nothing to update or plan not found"}), 400
            self.pulse_sched.reload_plan()
            self.db.log_event("plan", f"Plan #{plan_id} modified: {list(body.keys())}")
            return jsonify({"status": "ok"})

        @app.route("/api/irrigation/plan/<int:plan_id>/verify", methods=["GET"])
        def api_plan_verify(plan_id: int):
            """Compare actual irrigation events to the plan."""
            result = self.db.get_plan_verification(plan_id)
            return jsonify(result)

        @app.route("/api/irrigation/plan/<int:plan_id>/skip", methods=["POST"])
        def api_plan_skip(plan_id: int):
            """Mark a pulse as skipped."""
            body     = request.get_json() or {}
            day_key  = body.get("day")
            pulse_no = int(body.get("pulse_number", 1))
            reason   = body.get("reason", "")
            if not day_key:
                return jsonify({"error": "day required"}), 400
            event = self.pulse_sched.skip_pulse(plan_id, day_key, pulse_no, reason)
            return jsonify({"status": "ok", "event": event})

        @app.route("/api/irrigation/pulse", methods=["POST"])
        def api_manual_pulse():
            """
            Fire a single manual pulse for a bucket, logged against the
            active plan if there is one.
            """
            body     = request.get_json() or {}
            bucket   = body.get("bucket_id", "bucket1")
            duration = int(body.get("duration_seconds", 30))
            plan     = self.db.get_active_plan()
            plan_id  = plan["id"] if plan else None
            event    = self.pulse_sched.fire_manual_pulse(bucket, duration, plan_id)
            return jsonify({"status": "ok", "event": event})

        @app.route("/api/irrigation/events", methods=["GET"])
        def api_irrigation_events():
            plan_id = request.args.get("plan_id", type=int)
            rows    = self.db.get_irrigation_events(plan_id=plan_id)
            return jsonify(rows)

        # ── Trial phases ──────────────────────────────────────────

        @app.route("/api/trial/phases", methods=["GET"])
        def api_phases_list():
            return jsonify(self.db.get_trial_phases())

        @app.route("/api/trial/phases/current", methods=["GET"])
        def api_phases_current():
            return jsonify(self.db.get_current_phase() or {})

        @app.route("/api/trial/phases", methods=["POST"])
        def api_phases_create():
            """
            Start a new trial phase (closes any open phase).
            Input: { phase_name, phase_type, crop_name?, notes? }
            phase_type: "setup" | "crop" | "transition" | "other"
            """
            body = request.get_json() or {}
            name = body.get("phase_name")
            ptype = body.get("phase_type", "other")
            crop  = body.get("crop_name")
            notes = body.get("notes", "")
            if not name:
                return jsonify({"error": "phase_name required"}), 400
            phase = self.db.create_trial_phase(name, ptype, crop, notes)
            self.db.log_event(
                "phase",
                f"New phase: '{name}' ({ptype})"
                + (f" — {crop}" if crop else ""),
            )
            socketio.emit("phase_change", phase)
            return jsonify({"status": "ok", "phase": phase})

        @app.route("/api/trial/phases/<int:phase_id>", methods=["PUT"])
        def api_phases_update(phase_id: int):
            body = request.get_json() or {}
            ok = self.db.update_trial_phase(phase_id, body)
            return jsonify({"status": "ok" if ok else "no change"})

        @app.route("/api/trial/phases/<int:phase_id>/close", methods=["POST"])
        def api_phases_close(phase_id: int):
            self.db.close_trial_phase(phase_id)
            self.db.log_event("phase", f"Phase #{phase_id} closed")
            return jsonify({"status": "ok"})

        # ── Events / health ────────────────────────────────────────

        @app.route("/api/events")
        def api_events():
            rows = self.db.get_events(limit=200)
            return jsonify(rows)

        @app.route("/api/health")
        def api_health():
            """System health: MQTT, sensor freshness, calibration status."""
            now = time.time()
            with self._heartbeat_lock:
                snapshot = dict(self._heartbeats)
            issues = []
            sensors_ok = {}
            for bid in BUCKET_IDS:
                last = snapshot.get(bid)
                if last is None:
                    sensors_ok[bid] = {"status": "never_seen"}
                elif (now - last) > self._pi_offline_secs:
                    sensors_ok[bid] = {
                        "status": "offline",
                        "last_seen_ago": int(now - last),
                    }
                    issues.append(f"{bid} offline")
                else:
                    sensors_ok[bid] = {
                        "status": "online",
                        "last_seen_ago": int(now - last),
                    }

            calibrations = {}
            for bid in BUCKET_IDS:
                rate = self._flow_rates.get(bid)
                calibrations[bid] = {
                    "calibrated": rate is not None,
                    "flow_rate_in_per_sec": rate,
                }

            active_plan = self.db.get_active_plan()
            current_phase = self.db.get_current_phase()

            return jsonify({
                "ok":            len(issues) == 0,
                "issues":        issues,
                "mqtt_connected": self.mqtt.is_connected(),
                "sensors":       sensors_ok,
                "calibrations":  calibrations,
                "active_plan":   active_plan,
                "current_phase": current_phase,
                "timestamp":     datetime.now(timezone.utc).isoformat(),
            })

        # ── Analysis ──────────────────────────────────────────────

        @app.route("/api/stats/by-phase", methods=["GET"])
        def api_stats_by_phase():
            rows = self.db.get_stats_by_phase()
            return jsonify(rows)

        @app.route("/api/phases/<int:phase_id>/readings", methods=["GET"])
        def api_phase_readings(phase_id: int):
            sensor   = request.args.get("sensor")
            bucket   = request.args.get("bucket")
            limit    = int(request.args.get("limit", 5000))
            rows = self.db.get_readings_for_phase(phase_id, sensor, bucket, limit)
            return jsonify(rows)

        @app.route("/api/irrigation/by-phase", methods=["GET"])
        def api_irrigation_by_phase():
            rows = self.db.get_irrigation_by_phase()
            return jsonify(rows)

        # ── Notifications ─────────────────────────────────────────

        @app.route("/api/notifications", methods=["GET"])
        def api_notifications_list():
            unread_only = request.args.get("unread") == "1"
            limit       = int(request.args.get("limit", 50))
            rows = self.db.get_notifications(unread_only=unread_only, limit=limit)
            return jsonify(rows)

        @app.route("/api/notifications/unread-count", methods=["GET"])
        def api_notifications_unread_count():
            return jsonify({"count": self.db.get_unread_count()})

        @app.route("/api/notifications", methods=["POST"])
        def api_notifications_create():
            body = request.get_json() or {}
            notif = self.db.add_notification(
                title=body.get("title", "Manual notification"),
                message=body.get("message", ""),
                category=body.get("category", "info"),
                priority=body.get("priority", "normal"),
                bucket_id=body.get("bucket_id"),
            )
            socketio.emit("notification", notif)
            return jsonify({"status": "ok", **notif})

        @app.route("/api/notifications/<int:nid>/read", methods=["PATCH","POST"])
        def api_notifications_read(nid: int):
            self.db.mark_notification_read(nid)
            return jsonify({"status": "ok"})

        @app.route("/api/notifications/read-all", methods=["POST"])
        def api_notifications_read_all():
            count = self.db.mark_all_notifications_read()
            return jsonify({"status": "ok", "marked": count})

        @app.route("/api/notifications/<int:nid>", methods=["DELETE"])
        def api_notifications_delete(nid: int):
            self.db.delete_notification(nid)
            return jsonify({"status": "ok"})

        # ── pH calibrations ───────────────────────────────────────

        @app.route("/api/ph/calibrations", methods=["GET"])
        def api_ph_cal_list():
            probe_id = request.args.get("probe")
            rows = self.db.get_ph_calibrations(probe_id=probe_id)
            return jsonify(rows)

        @app.route("/api/ph/calibrations", methods=["POST"])
        def api_ph_cal_add():
            body = request.get_json() or {}
            probe_id = body.get("probe_id")
            if not probe_id:
                return jsonify({"error": "probe_id required"}), 400
            cal = self.db.add_ph_calibration(
                probe_id=probe_id,
                probe_label=body.get("probe_label", probe_id),
                calibrated_by=body.get("calibrated_by", ""),
                calibration_method=body.get("calibration_method", "2-point"),
                notes=body.get("notes", ""),
                next_due_weeks=int(body.get("next_due_weeks", 7)),
            )
            self.db.log_event(
                "calibration",
                f"pH probe '{probe_id}' calibrated — next due {cal['next_due_date']}"
            )
            # Create a reminder notification
            self.db.add_notification(
                title="pH Probe Calibrated",
                message=(
                    f"Probe '{body.get('probe_label', probe_id)}' calibrated "
                    f"({body.get('calibration_method','2-point')}). "
                    f"Next due: {cal['next_due_date']}."
                ),
                category="info",
                priority="low",
            )
            return jsonify({"status": "ok", **cal})

        @app.route("/api/ph/calibrations/status", methods=["GET"])
        def api_ph_cal_status():
            rows = self.db.get_ph_calibration_status()
            return jsonify(rows)

        # ── Email config ──────────────────────────────────────────

        @app.route("/api/email/config", methods=["GET"])
        def api_email_config_get():
            cfg = self._get_email_cfg()
            # Never return password in API response
            safe = {k: v for k, v in cfg.items() if k != "password"}
            safe["password"] = "***" if cfg.get("password") else ""
            return jsonify(safe)

        @app.route("/api/email/config", methods=["POST"])
        def api_email_config_set():
            body = request.get_json() or {}
            # Merge with existing (preserve password if not re-supplied)
            existing = self.db.get_setting("email_config", {}) or {}
            if body.get("password") in ("", "***", None):
                body.pop("password", None)
            merged = {**existing, **body}
            self.db.set_setting("email_config", merged)
            return jsonify({"status": "ok"})

        @app.route("/api/email/test", methods=["POST"])
        def api_email_test():
            cfg = self._get_email_cfg()
            if not cfg.get("enabled"):
                return jsonify({"error": "Email not enabled"}), 400
            try:
                self._send_email(
                    "Test Email", "This is a test from Backyard Trial Dashboard.", cfg
                )
                return jsonify({"status": "ok", "message": "Test email sent"})
            except Exception as e:
                return jsonify({"error": str(e)}), 500

        # ── Misc ───────────────────────────────────────────────────

        @app.route("/api/sync", methods=["POST"])
        def api_sync():
            result = self.syncer.sync_now()
            return jsonify(result)

        @app.route("/api/interval", methods=["POST"])
        def api_set_interval():
            body     = request.get_json() or {}
            interval = int(body.get("interval_seconds", 60))
            self.db.set_setting("collection_interval_seconds", interval)
            cmd = {"action": "set_interval", "interval_seconds": interval}
            self.mqtt.publish("commands/settings", json.dumps(cmd), qos=1)
            return jsonify({"status": "ok", "interval_seconds": interval})

    # ──────────────────────────────────────────────────────────────
    # Main
    # ──────────────────────────────────────────────────────────────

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

        self.scheduler.shutdown()
        self.syncer.stop()
        self.mqtt.loop_stop()
        self.mqtt.disconnect()


def main():
    parser = argparse.ArgumentParser(
        description="Backyard Bucket Trial — Master Server"
    )
    parser.add_argument(
        "--config", default="/home/pi/bucket-trial/config/config.yaml"
    )
    args = parser.parse_args()

    with open(args.config) as f:
        cfg = yaml.safe_load(f)

    server = MasterServer(cfg)
    server.run()


if __name__ == "__main__":
    main()
