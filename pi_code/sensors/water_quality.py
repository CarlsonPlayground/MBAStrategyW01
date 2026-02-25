"""
Water Quality Sensors

orp_analog — ORP (oxidation-reduction potential) probe via ADS1115.
             High ORP = more oxidiser (bleach/chlorine) present.
             Typical pool range: 650–750 mV.

ph_analog  — pH probe via ADS1115.

mock       — Simulated data.
"""
import logging
import random
from .base_sensor import BaseSensor, SensorReading

logger = logging.getLogger(__name__)


class WaterQualitySensor(BaseSensor):
    sensor_type = "water_quality_orp"
    unit = "mV"

    def __init__(self, config: dict):
        super().__init__(config)
        self._type = config.get("type", "mock")
        self._channel = config.get("channel", 1)
        self._offset = config.get("offset_mv", 0.0)
        self._ads_chan = None

    def setup(self) -> bool:
        try:
            if self._type == "orp_analog":
                import board, busio
                import adafruit_ads1x15.ads1115 as ADS
                from adafruit_ads1x15.analog_in import AnalogIn
                addr = self.config.get("i2c_address", 0x48)
                i2c = busio.I2C(board.SCL, board.SDA)
                ads = ADS.ADS1115(i2c, address=addr)
                ch_map = [ADS.P0, ADS.P1, ADS.P2, ADS.P3]
                self._ads_chan = AnalogIn(ads, ch_map[self._channel])
                logger.info("ORP water quality sensor ready")
                self._initialized = True
            elif self._type == "mock":
                logger.warning("Water quality sensor using MOCK data")
                self._initialized = True
            else:
                logger.error(f"Unknown water quality type: {self._type}")
                return False
            return True
        except Exception as e:
            logger.error(f"Water quality setup failed: {e}")
            return False

    def read(self) -> SensorReading:
        if not self._initialized:
            return self._error_reading("Sensor not initialised")
        try:
            if self._type == "orp_analog":
                # ADS1115 voltage in volts, convert to mV with offset
                voltage_v = self._ads_chan.voltage
                orp_mv = (voltage_v * 1000.0) + self._offset
                return SensorReading(
                    sensor_type=self.sensor_type, value=round(orp_mv, 1),
                    unit=self.unit, raw=voltage_v
                )
            else:
                mv = round(700 + random.gauss(0, 20), 1)
                return SensorReading(sensor_type=self.sensor_type, value=mv, unit=self.unit)
        except Exception as e:
            return self._error_reading(str(e))


class PHSensor(BaseSensor):
    sensor_type = "ph"
    unit = "pH"

    def __init__(self, config: dict):
        super().__init__(config)
        self._type = config.get("type", "mock")
        self._channel = config.get("channel", 2)
        self._neutral_v = config.get("neutral_voltage", 2.5)
        self._acid_v = config.get("acid_voltage", 2.032)
        self._ads_chan = None

    def setup(self) -> bool:
        try:
            if self._type == "ph_analog":
                import board, busio
                import adafruit_ads1x15.ads1115 as ADS
                from adafruit_ads1x15.analog_in import AnalogIn
                addr = self.config.get("i2c_address", 0x48)
                i2c = busio.I2C(board.SCL, board.SDA)
                ads = ADS.ADS1115(i2c, address=addr)
                ch_map = [ADS.P0, ADS.P1, ADS.P2, ADS.P3]
                self._ads_chan = AnalogIn(ads, ch_map[self._channel])
                logger.info("pH sensor ready")
                self._initialized = True
            elif self._type == "mock":
                logger.warning("pH sensor using MOCK data")
                self._initialized = True
            else:
                return False
            return True
        except Exception as e:
            logger.error(f"pH sensor setup failed: {e}")
            return False

    def read(self) -> SensorReading:
        if not self._initialized:
            return self._error_reading("Sensor not initialised")
        try:
            if self._type == "ph_analog":
                v = self._ads_chan.voltage
                # Linear interpolation: 7.0 at neutral_v, 4.0 at acid_v
                slope = (7.0 - 4.0) / (self._neutral_v - self._acid_v)
                ph = 7.0 + slope * (v - self._neutral_v)
                ph = max(0.0, min(14.0, ph))
                return SensorReading(sensor_type=self.sensor_type, value=round(ph, 2), unit=self.unit, raw=v)
            else:
                ph = round(7.0 + random.gauss(0, 0.3), 2)
                return SensorReading(sensor_type=self.sensor_type, value=ph, unit=self.unit)
        except Exception as e:
            return self._error_reading(str(e))
