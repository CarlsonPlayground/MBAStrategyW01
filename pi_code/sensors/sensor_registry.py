"""
Sensor Registry — builds and manages all sensors for this Pi
based on the config file. Add new sensor types here.
"""
import logging
from .base_sensor import BaseSensor, SensorReading
from .co2_sensor import CO2Sensor
from .soil_moisture import SoilMoistureSensor
from .temperature import TemperatureSensor, HumiditySensor
from .water_quality import WaterQualitySensor, PHSensor

logger = logging.getLogger(__name__)


class SensorRegistry:
    """
    Reads the sensors: section of config.yaml and instantiates
    the correct sensor class for each enabled sensor.
    """

    def __init__(self, sensor_config: dict):
        self._config = sensor_config
        self._sensors: list[BaseSensor] = []
        self._build()

    def _build(self):
        cfg = self._config

        # CO2
        co2_cfg = cfg.get("co2", {})
        if co2_cfg.get("enabled", False):
            s = CO2Sensor(co2_cfg)
            if s.setup():
                self._sensors.append(s)
            else:
                logger.error("CO2 sensor failed to initialise — skipping")

        # Soil moisture
        sm_cfg = cfg.get("soil_moisture", {})
        if sm_cfg.get("enabled", False):
            s = SoilMoistureSensor(sm_cfg)
            if s.setup():
                self._sensors.append(s)
            else:
                logger.error("Soil moisture sensor failed to initialise — skipping")

        # Temperature + humidity (single hardware device, two readings)
        t_cfg = cfg.get("temperature", {})
        if t_cfg.get("enabled", False):
            temp = TemperatureSensor(t_cfg)
            if temp.setup():
                self._sensors.append(temp)
                # Humidity piggybacks on the same sensor
                hum = HumiditySensor(t_cfg, temp)
                hum.setup()
                self._sensors.append(hum)
            else:
                logger.error("Temperature/humidity sensor failed to initialise — skipping")

        # Water quality (ORP/chlorine)
        wq_cfg = cfg.get("water_quality", {})
        if wq_cfg.get("enabled", False):
            s = WaterQualitySensor(wq_cfg)
            if s.setup():
                self._sensors.append(s)
            else:
                logger.error("Water quality sensor failed to initialise — skipping")

        # pH
        ph_cfg = cfg.get("ph", {})
        if ph_cfg.get("enabled", False):
            s = PHSensor(ph_cfg)
            if s.setup():
                self._sensors.append(s)
            else:
                logger.error("pH sensor failed to initialise — skipping")

        logger.info(f"Registry built: {[s.sensor_type for s in self._sensors]}")

    def read_all(self) -> list[SensorReading]:
        """Read every sensor and return a list of SensorReadings."""
        results = []
        for sensor in self._sensors:
            try:
                reading = sensor.read()
                results.append(reading)
            except Exception as e:
                logger.error(f"Unhandled error reading {sensor.sensor_type}: {e}")
        return results

    @property
    def sensor_types(self) -> list[str]:
        return [s.sensor_type for s in self._sensors]
