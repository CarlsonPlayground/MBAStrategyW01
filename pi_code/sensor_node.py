#!/usr/bin/env python3
"""
sensor_node.py — runs on ALL Raspberry Pis.

Each Pi:
  1. Loads config.yaml to know which treatments it manages.
  2. For each treatment: reads all sensors at the configured interval.
  3. Publishes readings to MQTT with treatment_id + sensor_position.
  4. Listens for valve commands from the master.
  5. Immediately publishes each tipping-bucket tip event (precise timing).
  6. Sends a heartbeat every 30 s so the master knows it's alive.

Usage:
  python3 sensor_node.py --config /path/to/config.yaml
"""
import argparse
import json
import logging
import signal
import sys
import time
import threading
from datetime import datetime, timezone

import paho.mqtt.client as mqtt
import yaml

from sensors import SensorRegistry
from sensors.tipping_bucket import TippingBucketSensor
from valves import ValveController

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[
        logging.StreamHandler(sys.stdout),
        logging.FileHandler("/tmp/sensor_node.log"),
    ],
)
logger = logging.getLogger("sensor_node")

# ── Sensor → position mapping ───────────────────────────────────
SENSOR_POSITION = {
    "inlet_ph":        "inlet",
    "bed_humidity":    "bed",
    "bed_temp":        "bed",
    "bed_ec":          "bed",
    "bed_ph":          "bed",
    "drainage_tips":   "drainage",
}

# ── MQTT topic templates ─────────────────────────────────────────
TOPIC_SENSOR    = "sensors/{treatment_id}/{sensor_type}"
TOPIC_HEARTBEAT = "status/{treatment_id}/heartbeat"
TOPIC_VALVE_CMD = "commands/valve/{treatment_id}"
TOPIC_VALVE_STATUS = "status/{treatment_id}/valve"
TOPIC_TIP_EVENT = "events/{treatment_id}/drainage_tip"


class TreatmentNode:
    """Manages sensors + valve for one treatment."""

    def __init__(self, treatment_cfg: dict, publish_fn):
        self.treatment_id  = treatment_cfg["id"]
        self.name          = treatment_cfg.get("name", self.treatment_id)
        self._publish      = publish_fn

        self.registry = SensorRegistry(treatment_cfg.get("sensors", {}))

        valve_cfg = treatment_cfg.get("valve", {})
        self.valve = ValveController(valve_cfg) if valve_cfg.get("enabled") else None
        if self.valve:
            self.valve.setup()

        self._setup_tip_callbacks()

    def _setup_tip_callbacks(self):
        """Wire tipping-bucket sensors to publish immediately on each tip."""
        for tb in self.registry.get_tipping_buckets():
            original_on_tip = tb._on_tip

            def _immediate_publish(ts_fn=tb._tip_timestamps, tid=self.treatment_id):
                ts = datetime.now(timezone.utc).isoformat()
                # Store timestamp (original behaviour preserved by read())
                import threading
                with tb._lock:
                    tb._tip_timestamps.append(ts)
                # Immediate MQTT publish
                payload = {
                    "treatment_id":     tid,
                    "sensor_type":      "drainage_tips",
                    "sensor_position":  "drainage",
                    "event":            "tip",
                    "timestamp":        ts,
                    "volume_ml":        tb.volume_per_tip_ml,
                }
                topic = TOPIC_TIP_EVENT.format(treatment_id=tid)
                self._publish(topic, json.dumps(payload), qos=1)

            tb._on_tip = _immediate_publish

    def handle_valve_command(self, payload: dict):
        action = payload.get("action")
        if not self.valve:
            logger.warning(f"{self.treatment_id}: no valve configured")
            return
        if action == "open":
            self.valve.open()
            self._publish_valve_status("open")
        elif action == "close":
            self.valve.close()
            self._publish_valve_status("closed")
        else:
            logger.warning(f"Unknown valve action: {action}")

    def _publish_valve_status(self, status: str):
        topic = TOPIC_VALVE_STATUS.format(treatment_id=self.treatment_id)
        payload = {
            "treatment_id": self.treatment_id,
            "status":       status,
            "timestamp":    datetime.now(timezone.utc).isoformat(),
        }
        self._publish(topic, json.dumps(payload), qos=1)

    @property
    def valve_open(self) -> bool:
        return self.valve.is_open if self.valve else False

    def read_sensors(self):
        return self.registry.read_all()

    def cleanup(self):
        if self.valve:
            self.valve.cleanup()


class SensorNode:
    def __init__(self, config: dict):
        self.cfg        = config
        self.mqtt_cfg   = config["mqtt"]
        self.coll_cfg   = config.get("collection", {})

        self.node_name  = config["node"].get("name", "unnamed")
        self.role       = config["node"].get("role", "node")

        self.interval    = self.coll_cfg.get("interval_seconds", 60)
        self.hb_interval = self.coll_cfg.get("heartbeat_interval_seconds", 30)

        self._running   = False
        self._last_read = 0.0
        self._last_hb   = 0.0

        # MQTT client
        self.client = mqtt.Client(client_id=f"node-{self.node_name.replace(' ', '_')}")
        self.client.on_connect    = self._on_connect
        self.client.on_message    = self._on_message
        self.client.on_disconnect = self._on_disconnect

        # Build treatment nodes (after client exists so they can use _publish)
        self.treatments: list[TreatmentNode] = []
        for t_cfg in config.get("treatments", []):
            t = TreatmentNode(t_cfg, self._publish)
            self.treatments.append(t)

        if not self.treatments:
            logger.warning("No treatments configured — this node will only send heartbeats")

    # ── MQTT helpers ─────────────────────────────────────────────

    def _publish(self, topic: str, payload: str, qos: int = 1, retain: bool = False):
        self.client.publish(topic, payload, qos=qos, retain=retain)

    # ── MQTT callbacks ───────────────────────────────────────────

    def _on_connect(self, client, userdata, flags, rc):
        if rc == 0:
            logger.info(f"Connected to MQTT broker as '{self.node_name}'")
            # Subscribe to valve commands for each treatment
            for t in self.treatments:
                topic = TOPIC_VALVE_CMD.format(treatment_id=t.treatment_id)
                client.subscribe(topic)
                logger.info(f"  Subscribed: {topic}")
        else:
            logger.error(f"MQTT connect failed (rc={rc})")

    def _on_disconnect(self, client, userdata, rc):
        logger.warning(f"MQTT disconnected (rc={rc}) — will auto-reconnect")

    def _on_message(self, client, userdata, msg):
        try:
            payload = json.loads(msg.payload.decode())
        except Exception:
            logger.warning(f"Bad MQTT message on {msg.topic}")
            return

        # Route valve commands to the matching treatment
        if msg.topic.startswith("commands/valve/"):
            treatment_id = msg.topic.split("/")[-1]
            for t in self.treatments:
                if t.treatment_id == treatment_id:
                    t.handle_valve_command(payload)

    # ── Publishing ───────────────────────────────────────────────

    def _publish_sensor(self, treatment: TreatmentNode, reading):
        topic = TOPIC_SENSOR.format(
            treatment_id=treatment.treatment_id,
            sensor_type=reading.sensor_type,
        )
        payload = {
            "treatment_id":    treatment.treatment_id,
            "treatment_name":  treatment.name,
            "sensor_type":     reading.sensor_type,
            "sensor_position": SENSOR_POSITION.get(reading.sensor_type, "unknown"),
            **reading.to_dict(),
        }
        self._publish(topic, json.dumps(payload))

    def _publish_heartbeat(self):
        all_treatment_ids = [t.treatment_id for t in self.treatments]
        all_sensor_types  = []
        for t in self.treatments:
            all_sensor_types.extend(t.registry.sensor_types)

        # One heartbeat per treatment
        for t in self.treatments:
            topic = TOPIC_HEARTBEAT.format(treatment_id=t.treatment_id)
            payload = {
                "treatment_id":   t.treatment_id,
                "treatment_name": t.name,
                "node_name":      self.node_name,
                "timestamp":      datetime.now(timezone.utc).isoformat(),
                "interval_seconds": self.interval,
                "sensors":        t.registry.sensor_types,
                "valve_open":     t.valve_open,
            }
            self._publish(topic, json.dumps(payload), retain=True)

    # ── Main loop ────────────────────────────────────────────────

    def run(self):
        broker = self.mqtt_cfg["broker_host"]
        port   = self.mqtt_cfg.get("broker_port", 1883)
        logger.info(f"Connecting to broker {broker}:{port} ...")

        self.client.connect_async(broker, port, keepalive=self.mqtt_cfg.get("keepalive", 60))
        self.client.loop_start()

        self._running = True

        def _shutdown(signum, frame):
            logger.info("Shutdown signal received")
            self._running = False

        signal.signal(signal.SIGTERM, _shutdown)
        signal.signal(signal.SIGINT, _shutdown)

        treatment_ids = [t.treatment_id for t in self.treatments]
        logger.info(f"Node running. Treatments={treatment_ids}, interval={self.interval}s")

        while self._running:
            now = time.time()

            if now - self._last_hb >= self.hb_interval:
                self._publish_heartbeat()
                self._last_hb = now

            if now - self._last_read >= self.interval:
                for t in self.treatments:
                    readings = t.read_sensors()
                    for r in readings:
                        self._publish_sensor(t, r)
                        if r.is_valid():
                            logger.info(f"  [{t.treatment_id}] {r.sensor_type}: {r.value} {r.unit}")
                        else:
                            logger.warning(f"  [{t.treatment_id}] {r.sensor_type}: ERROR — {r.error}")
                self._last_read = now

            time.sleep(1)

        # Clean shutdown
        for t in self.treatments:
            t.cleanup()
        self.client.loop_stop()
        self.client.disconnect()
        logger.info("Sensor node stopped")


# ── Entry point ──────────────────────────────────────────────────

def load_config(path: str) -> dict:
    with open(path) as f:
        return yaml.safe_load(f)


def main():
    parser = argparse.ArgumentParser(description="Backyard Bed Trial — Sensor Node")
    parser.add_argument("--config", default="/home/pi/bed-trial/config/config.yaml")
    args = parser.parse_args()

    cfg  = load_config(args.config)
    node = SensorNode(cfg)
    node.run()


if __name__ == "__main__":
    main()
