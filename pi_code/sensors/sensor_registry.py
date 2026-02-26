"""
Sensor Registry — builds and manages sensors for one treatment.

Sensor types for this system:
  inlet_ph               — pH probe in the incoming water line
  bed_humidity           — soil humidity from 4-in-1 probe
  bed_temp               — soil temperature from 4-in-1 probe
  bed_ec                 — soil EC from 4-in-1 probe
  bed_ph                 — soil pH from 4-in-1 probe
  drainage_tips          — tipping-bucket pulse count

The 4-in-1 soil sensor is a compound sensor: one hardware device
returns four separate SensorReadings.  read_all() handles both
single-reading and multi-reading sensors.
"""
import logging
from .base_sensor import BaseSensor, SensorReading
from .water_quality import PHSensor
from .soil_4in1 import Soil4in1Sensor
from .tipping_bucket import TippingBucketSensor

logger = logging.getLogger(__name__)


class SensorRegistry:
    """
    Reads the sensors: section of a treatment config block and
    instantiates the correct sensor class for each enabled sensor.
    """

    def __init__(self, sensor_config: dict):
        self._config   = sensor_config
        self._sensors: list[BaseSensor] = []
        self._build()

    def _build(self):
        cfg = self._config

        # Inlet pH probe
        inlet_cfg = cfg.get("inlet_ph", {})
        if inlet_cfg.get("enabled", False):
            # Pass sensor_type override so readings are labelled "inlet_ph"
            s = PHSensor({**inlet_cfg, "sensor_type": "inlet_ph"})
            if s.setup():
                self._sensors.append(s)
            else:
                logger.error("Inlet pH sensor failed to initialise — skipping")

        # 4-in-1 soil sensor (bed humidity, temp, EC, pH)
        bed_cfg = cfg.get("bed_4in1", {})
        if bed_cfg.get("enabled", False):
            s = Soil4in1Sensor(bed_cfg)
            if s.setup():
                self._sensors.append(s)
            else:
                logger.error("Bed 4-in-1 sensor failed to initialise — skipping")

        # Drainage tipping bucket
        drain_cfg = cfg.get("drainage_tipping_bucket", {})
        if drain_cfg.get("enabled", False):
            s = TippingBucketSensor(drain_cfg)
            if s.setup():
                self._sensors.append(s)
            else:
                logger.error("Drainage tipping bucket failed to initialise — skipping")

        types = self.sensor_types
        logger.info(f"Registry built: {types}")

    def read_all(self) -> list[SensorReading]:
        """Read every sensor and return a flat list of SensorReadings."""
        results: list[SensorReading] = []
        for sensor in self._sensors:
            try:
                reading = sensor.read()
                # Compound sensors (e.g. Soil4in1Sensor) return a list
                if isinstance(reading, list):
                    results.extend(reading)
                else:
                    results.append(reading)
            except Exception as e:
                logger.error(f"Unhandled error reading {sensor.sensor_type}: {e}")
        return results

    @property
    def sensor_types(self) -> list[str]:
        types: list[str] = []
        for s in self._sensors:
            if isinstance(s, Soil4in1Sensor):
                types.extend(["bed_humidity", "bed_temp", "bed_ec", "bed_ph"])
            else:
                types.append(s.sensor_type)
        return types

    def get_tipping_buckets(self) -> list[TippingBucketSensor]:
        """Return any tipping-bucket sensors (for immediate-publish support)."""
        return [s for s in self._sensors if isinstance(s, TippingBucketSensor)]
