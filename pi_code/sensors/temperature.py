"""
Temperature + Humidity Sensor (DHT22 / DHT11)
Returns two readings: temperature (°C) and relative humidity (%).
"""
import logging
import random
from .base_sensor import BaseSensor, SensorReading

logger = logging.getLogger(__name__)


class TemperatureSensor(BaseSensor):
    """Reads temperature AND humidity — call read_all() to get both."""
    sensor_type = "temperature"
    unit = "°C"

    def __init__(self, config: dict):
        super().__init__(config)
        self._type = config.get("type", "mock")
        self._pin = config.get("gpio_pin", 4)
        self._dht = None

    def setup(self) -> bool:
        try:
            if self._type in ("dht22", "dht11"):
                import board
                import adafruit_dht
                pin = getattr(board, f"D{self._pin}")
                cls = adafruit_dht.DHT22 if self._type == "dht22" else adafruit_dht.DHT11
                self._dht = cls(pin)
                logger.info(f"{self._type.upper()} on GPIO {self._pin} ready")
                self._initialized = True
            elif self._type == "mock":
                logger.warning("Temperature sensor using MOCK data")
                self._initialized = True
            else:
                logger.error(f"Unknown temperature sensor type: {self._type}")
                return False
            return True
        except Exception as e:
            logger.error(f"Temperature sensor setup failed: {e}")
            return False

    def read(self) -> SensorReading:
        """Returns temperature reading."""
        readings = self.read_all()
        return readings[0]

    def read_all(self) -> list:
        """Returns [temperature_reading, humidity_reading]."""
        if not self._initialized:
            err = self._error_reading("Sensor not initialised")
            return [err, err]
        try:
            if self._type in ("dht22", "dht11"):
                temp = self._dht.temperature
                hum = self._dht.humidity
                if temp is None or hum is None:
                    e = self._error_reading("DHT returned None")
                    return [e, e]
                temp_r = SensorReading(sensor_type="temperature", value=round(temp, 1), unit="°C")
                hum_r = SensorReading(sensor_type="humidity", value=round(hum, 1), unit="%")
                return [temp_r, hum_r]
            else:
                temp = round(20 + random.gauss(0, 2), 1)
                hum = round(60 + random.gauss(0, 5), 1)
                return [
                    SensorReading(sensor_type="temperature", value=temp, unit="°C"),
                    SensorReading(sensor_type="humidity", value=hum, unit="%"),
                ]
        except Exception as e:
            err = self._error_reading(str(e))
            return [err, err]


class HumiditySensor(BaseSensor):
    """Thin wrapper so humidity appears as its own sensor in the registry."""
    sensor_type = "humidity"
    unit = "%"

    def __init__(self, config: dict, temp_sensor: TemperatureSensor):
        super().__init__(config)
        self._temp_sensor = temp_sensor
        self._initialized = True  # piggybacks on TemperatureSensor

    def setup(self) -> bool:
        self._initialized = True
        return True

    def read(self) -> SensorReading:
        _, hum = self._temp_sensor.read_all()
        return hum
