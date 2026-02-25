#!/usr/bin/env python3
"""
sensor_node.py — runs on ALL THREE Raspberry Pis.

Each Pi:
  1. Loads config.yaml to know its bucket ID and which sensors it has.
  2. Reads all sensors at the configured interval.
  3. Publishes readings to the MQTT broker (running on master Pi).
  4. Listens for pump commands from the master and fires its relay.
  5. Sends a heartbeat every 30 seconds so the master knows it's alive.

Usage:
  python3 sensor_node.py --config /path/to/config.yaml
"""
import argparse
import json
import logging
import signal
import sys
import time
from datetime import datetime, timezone

import paho.mqtt.client as mqtt
import yaml

from sensors import SensorRegistry
from pumps import PumpController

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[
        logging.StreamHandler(sys.stdout),
        logging.FileHandler("/tmp/sensor_node.log"),
    ],
)
logger = logging.getLogger("sensor_node")

# MQTT topics
TOPIC_SENSOR_DATA = "sensors/{bucket_id}/{sensor_type}"
TOPIC_HEARTBEAT   = "status/{bucket_id}/heartbeat"
TOPIC_PUMP_CMD    = "commands/pump"          # master broadcasts here
TOPIC_PUMP_STATUS = "status/{bucket_id}/pump"


class SensorNode:
    def __init__(self, config: dict):
        self.cfg = config
        self.node_cfg  = config["node"]
        self.mqtt_cfg  = config["mqtt"]
        self.pump_cfg  = config.get("pump", {})
        self.coll_cfg  = config.get("collection", {})
        self.sensor_cfg = config.get("sensors", {})

        self.bucket_id = self.node_cfg["bucket_id"]
        self.role      = self.node_cfg.get("role", "node")
        self.node_name = self.node_cfg.get("name", self.bucket_id)

        self.interval   = self.coll_cfg.get("interval_seconds", 60)
        self.hb_interval = self.coll_cfg.get("heartbeat_interval_seconds", 30)

        self._running = False
        self._last_read = 0.0
        self._last_hb = 0.0

        # Sensor registry
        self.registry = SensorRegistry(self.sensor_cfg)

        # Pump
        self.pump = PumpController(self.pump_cfg)
        self.pump.setup()

        # MQTT client
        self.client = mqtt.Client(client_id=f"node-{self.bucket_id}")
        self.client.on_connect    = self._on_connect
        self.client.on_message    = self._on_message
        self.client.on_disconnect = self._on_disconnect

    # ------------------------------------------------------------------
    # MQTT callbacks
    # ------------------------------------------------------------------

    def _on_connect(self, client, userdata, flags, rc):
        if rc == 0:
            logger.info(f"Connected to MQTT broker as {self.bucket_id}")
            # Subscribe to pump commands
            client.subscribe(TOPIC_PUMP_CMD)
        else:
            logger.error(f"MQTT connect failed with code {rc}")

    def _on_disconnect(self, client, userdata, rc):
        logger.warning(f"MQTT disconnected (rc={rc}) — will auto-reconnect")

    def _on_message(self, client, userdata, msg):
        try:
            payload = json.loads(msg.payload.decode())
        except Exception:
            logger.warning(f"Bad message on {msg.topic}: {msg.payload}")
            return

        if msg.topic == TOPIC_PUMP_CMD:
            self._handle_pump_command(payload)

    def _handle_pump_command(self, payload: dict):
        action   = payload.get("action")
        duration = payload.get("duration_seconds", 30)

        if action == "start":
            logger.info(f"Pump command: START {duration}s")
            self.pump.start(
                duration_seconds=duration,
                on_stop=lambda: self._publish_pump_status("stopped"),
            )
            self._publish_pump_status("running")

        elif action == "stop":
            logger.info("Pump command: STOP")
            self.pump.stop()
            self._publish_pump_status("stopped")

    # ------------------------------------------------------------------
    # Publishing
    # ------------------------------------------------------------------

    def _publish_sensor(self, reading):
        topic = TOPIC_SENSOR_DATA.format(
            bucket_id=self.bucket_id,
            sensor_type=reading.sensor_type,
        )
        payload = {
            "bucket_id": self.bucket_id,
            "node_name": self.node_name,
            **reading.to_dict(),
        }
        self.client.publish(topic, json.dumps(payload), qos=1, retain=False)

    def _publish_heartbeat(self):
        topic = TOPIC_HEARTBEAT.format(bucket_id=self.bucket_id)
        payload = {
            "bucket_id": self.bucket_id,
            "node_name": self.node_name,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "interval_seconds": self.interval,
            "sensors": self.registry.sensor_types,
            "pump_running": self.pump.is_running,
        }
        self.client.publish(topic, json.dumps(payload), qos=1, retain=True)

    def _publish_pump_status(self, status: str):
        topic = TOPIC_PUMP_STATUS.format(bucket_id=self.bucket_id)
        payload = {
            "bucket_id": self.bucket_id,
            "status": status,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        self.client.publish(topic, json.dumps(payload), qos=1)

    # ------------------------------------------------------------------
    # Main loop
    # ------------------------------------------------------------------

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

        logger.info(f"Sensor node running. Bucket={self.bucket_id}, interval={self.interval}s")

        while self._running:
            now = time.time()

            # Heartbeat
            if now - self._last_hb >= self.hb_interval:
                self._publish_heartbeat()
                self._last_hb = now

            # Sensor readings
            if now - self._last_read >= self.interval:
                readings = self.registry.read_all()
                for r in readings:
                    self._publish_sensor(r)
                    if r.is_valid():
                        logger.info(f"  {r.sensor_type}: {r.value} {r.unit}")
                    else:
                        logger.warning(f"  {r.sensor_type}: ERROR — {r.error}")
                self._last_read = now

            time.sleep(1)

        # Clean shutdown
        self.pump.cleanup()
        self.client.loop_stop()
        self.client.disconnect()
        logger.info("Sensor node stopped")


# ------------------------------------------------------------------
# Entry point
# ------------------------------------------------------------------

def load_config(path: str) -> dict:
    with open(path) as f:
        return yaml.safe_load(f)


def main():
    parser = argparse.ArgumentParser(description="Backyard Bucket Trial — Sensor Node")
    parser.add_argument("--config", default="/home/pi/bucket-trial/config/config.yaml")
    args = parser.parse_args()

    cfg = load_config(args.config)
    node = SensorNode(cfg)
    node.run()


if __name__ == "__main__":
    main()
