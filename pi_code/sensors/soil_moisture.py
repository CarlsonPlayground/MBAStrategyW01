"""
Soil Moisture Sensor

Capacitive sensor wired through ADS1115 ADC (I2C).
Returns 0–100% (0 = bone dry, 100 = saturated).
"""
import logging
import random
from .base_sensor import BaseSensor, SensorReading

logger = logging.getLogger(__name__)


class SoilMoistureSensor(BaseSensor):
    sensor_type = "soil_moisture"
    unit = "%"

    def __init__(self, config: dict):
        super().__init__(config)
        self._type = config.get("type", "mock")
        self._ads = None
        self._channel = config.get("channel", 0)
        self._dry = config.get("dry_value", 17000)
        self._wet = config.get("wet_value", 8000)

    def setup(self) -> bool:
        try:
            if self._type == "ads1115":
                import board, busio
                import adafruit_ads1x15.ads1115 as ADS
                from adafruit_ads1x15.analog_in import AnalogIn
                addr = self.config.get("i2c_address", 0x48)
                i2c = busio.I2C(board.SCL, board.SDA)
                ads = ADS.ADS1115(i2c, address=addr)
                ch_map = [ADS.P0, ADS.P1, ADS.P2, ADS.P3]
                self._ads_chan = AnalogIn(ads, ch_map[self._channel])
                logger.info("ADS1115 soil moisture ready")
                self._initialized = True
            elif self._type == "mock":
                logger.warning("Soil moisture using MOCK data")
                self._initialized = True
            else:
                logger.error(f"Unknown soil moisture type: {self._type}")
                return False
            return True
        except Exception as e:
            logger.error(f"Soil moisture setup failed: {e}")
            return False

    def read(self) -> SensorReading:
        if not self._initialized:
            return self._error_reading("Sensor not initialised")
        try:
            if self._type == "ads1115":
                raw = self._ads_chan.value
                # Map raw ADC value to 0-100% (inverted: high raw = dry)
                pct = (self._dry - raw) / (self._dry - self._wet) * 100.0
                pct = max(0.0, min(100.0, pct))
                return SensorReading(
                    sensor_type=self.sensor_type, value=round(pct, 1),
                    unit=self.unit, raw=float(raw)
                )
            else:
                pct = round(random.uniform(30, 80), 1)
                return SensorReading(sensor_type=self.sensor_type, value=pct, unit=self.unit)
        except Exception as e:
            return self._error_reading(str(e))
