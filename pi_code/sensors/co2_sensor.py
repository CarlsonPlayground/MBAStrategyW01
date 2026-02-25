"""
CO2 Sensors

Supported types:
  mhz19b  — MH-Z19B via UART serial
  scd30   — Sensirion SCD30 via I2C
  mock    — Returns fake data (dev/test without hardware)
"""
import logging
import random
from .base_sensor import BaseSensor, SensorReading

logger = logging.getLogger(__name__)


class CO2Sensor(BaseSensor):
    sensor_type = "co2"
    unit = "ppm"

    def __init__(self, config: dict):
        super().__init__(config)
        self._sensor_type = config.get("type", "mock")
        self._serial = None
        self._scd30 = None

    def setup(self) -> bool:
        t = self._sensor_type
        try:
            if t == "mhz19b":
                import serial
                port = self.config.get("uart_port", "/dev/ttyS0")
                self._serial = serial.Serial(port, baudrate=9600, timeout=2)
                logger.info(f"MH-Z19B opened on {port}")
                self._initialized = True

            elif t == "scd30":
                import board, busio
                import adafruit_scd30
                i2c = busio.I2C(board.SCL, board.SDA)
                self._scd30 = adafruit_scd30.SCD30(i2c)
                logger.info("SCD30 initialised")
                self._initialized = True

            elif t == "mock":
                logger.warning("CO2 sensor using MOCK data")
                self._initialized = True

            else:
                logger.error(f"Unknown CO2 sensor type: {t}")
                return False

            return True
        except Exception as e:
            logger.error(f"CO2 sensor setup failed: {e}")
            return False

    def read(self) -> SensorReading:
        if not self._initialized:
            return self._error_reading("Sensor not initialised")

        try:
            if self._sensor_type == "mhz19b":
                return self._read_mhz19b()
            elif self._sensor_type == "scd30":
                return self._read_scd30()
            else:
                return self._read_mock()
        except Exception as e:
            return self._error_reading(str(e))

    def _read_mhz19b(self) -> SensorReading:
        # MH-Z19B read command: 0xFF 0x01 0x86 0x00*6 0x79
        cmd = bytes([0xFF, 0x01, 0x86, 0x00, 0x00, 0x00, 0x00, 0x00, 0x79])
        self._serial.write(cmd)
        resp = self._serial.read(9)
        if len(resp) < 9 or resp[0] != 0xFF or resp[1] != 0x86:
            return self._error_reading("Bad response from MH-Z19B")
        ppm = (resp[2] << 8) | resp[3]
        return SensorReading(sensor_type=self.sensor_type, value=float(ppm), unit=self.unit, raw=float(ppm))

    def _read_scd30(self) -> SensorReading:
        import time
        for _ in range(10):
            if self._scd30.data_available:
                ppm = self._scd30.CO2
                return SensorReading(sensor_type=self.sensor_type, value=float(ppm), unit=self.unit, raw=float(ppm))
            time.sleep(0.5)
        return self._error_reading("SCD30 data not available")

    def _read_mock(self) -> SensorReading:
        ppm = round(400 + random.gauss(0, 50), 1)
        return SensorReading(sensor_type=self.sensor_type, value=max(300.0, ppm), unit=self.unit)
