"""
EC Sensor — Electrical Conductivity via ADS1115 analog input.

The probe outputs a voltage proportional to the conductivity of the solution.
Calibrate with two known EC reference solutions (e.g. 1.413 mS/cm and 2.76 mS/cm).

Two-point calibration:
  low_voltage:  voltage reading in low-EC reference solution
  low_ec:       known EC of that solution (mS/cm)
  high_voltage: voltage reading in high-EC reference solution
  high_ec:      known EC of that solution (mS/cm)
"""
import logging
import random
from .base_sensor import BaseSensor, SensorReading

logger = logging.getLogger(__name__)


class ECSensor(BaseSensor):
    sensor_type = "bed_ec"
    unit = "mS/cm"

    def __init__(self, config: dict):
        super().__init__(config)
        # Allow config to override sensor_type (e.g. "inlet_ec")
        if "sensor_type" in config:
            self.sensor_type = config["sensor_type"]
        self._type       = config.get("type", "mock")
        self._channel    = config.get("channel", 2)
        self._low_v      = config.get("low_voltage",  1.0)
        self._low_ec     = config.get("low_ec",  1.413)
        self._high_v     = config.get("high_voltage", 2.0)
        self._high_ec    = config.get("high_ec", 2.76)
        self._ads_chan   = None

    def setup(self) -> bool:
        try:
            if self._type == "ec_analog":
                import board, busio
                import adafruit_ads1x15.ads1115 as ADS
                from adafruit_ads1x15.analog_in import AnalogIn
                addr = self.config.get("i2c_address", 0x48)
                i2c  = busio.I2C(board.SCL, board.SDA)
                ads  = ADS.ADS1115(i2c, address=addr)
                ch_map = [ADS.P0, ADS.P1, ADS.P2, ADS.P3]
                self._ads_chan = AnalogIn(ads, ch_map[self._channel])
                logger.info(f"EC sensor ({self.sensor_type}) ready on channel {self._channel}")
                self._initialized = True
            elif self._type == "mock":
                logger.warning(f"EC sensor ({self.sensor_type}) using MOCK data")
                self._initialized = True
            else:
                logger.error(f"Unknown EC sensor type: {self._type}")
                return False
            return True
        except Exception as e:
            logger.error(f"EC sensor setup failed: {e}")
            return False

    def read(self) -> SensorReading:
        if not self._initialized:
            return self._error_reading("Sensor not initialised")
        try:
            if self._type == "ec_analog":
                v = self._ads_chan.voltage
                # Linear interpolation between two calibration points
                slope = (self._high_ec - self._low_ec) / (self._high_v - self._low_v)
                ec = self._low_ec + slope * (v - self._low_v)
                ec = max(0.0, ec)
                return SensorReading(
                    sensor_type=self.sensor_type, value=round(ec, 2),
                    unit=self.unit, raw=v,
                )
            else:
                ec = round(1.5 + random.gauss(0, 0.2), 2)
                return SensorReading(sensor_type=self.sensor_type, value=ec, unit=self.unit)
        except Exception as e:
            return self._error_reading(str(e))
