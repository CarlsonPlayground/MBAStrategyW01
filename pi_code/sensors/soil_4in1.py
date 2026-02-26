"""
4-in-1 Soil Sensor — Temperature, Humidity, pH, EC via RS485 Modbus.

Supports the common Chinese RS485 soil probes (CWT-SOIL-THPEC and similar).
All sensors can share one RS485 bus; each has a unique Modbus address.

Registers (Modbus holding registers, starting at 0x0000):
  0x0000 — Soil humidity       (raw / 10  → %)
  0x0001 — Soil temperature    (raw / 10  → °C, subtract 40 to get signed)
  0x0002 — Soil EC             (raw       → µS/cm, convert to mS/cm ÷1000)
  0x0003 — Soil pH             (raw / 10  → pH units)

Configure via config.yaml:
  bed_4in1:
    enabled: true
    type: rs485_modbus          # or "mock"
    uart_port: /dev/ttyUSB0
    baudrate: 9600
    modbus_address: 1           # device address on the bus (1–255)
"""
import logging
import random
from datetime import datetime, timezone
from .base_sensor import BaseSensor, SensorReading

logger = logging.getLogger(__name__)

# Register map
REG_HUMIDITY    = 0x0000
REG_TEMPERATURE = 0x0001
REG_EC          = 0x0002
REG_PH          = 0x0003


class Soil4in1Sensor(BaseSensor):
    """
    Compound sensor — read() returns a list of 4 SensorReadings:
    [bed_humidity, bed_temp, bed_ec, bed_ph]
    """
    sensor_type = "soil_4in1"   # informational; actual types are in readings
    unit = "compound"

    def __init__(self, config: dict):
        super().__init__(config)
        self._type    = config.get("type", "mock")
        self._port    = config.get("uart_port", "/dev/ttyUSB0")
        self._baud    = config.get("baudrate", 9600)
        self._addr    = config.get("modbus_address", 1)
        self._client  = None

    def setup(self) -> bool:
        try:
            if self._type == "rs485_modbus":
                from pymodbus.client.sync import ModbusSerialClient
                self._client = ModbusSerialClient(
                    method="rtu",
                    port=self._port,
                    baudrate=self._baud,
                    bytesize=8,
                    parity="N",
                    stopbits=1,
                    timeout=1,
                )
                if not self._client.connect():
                    raise RuntimeError(f"Could not connect to {self._port}")
                logger.info(f"Soil 4-in-1 Modbus ready on {self._port} addr={self._addr}")
                self._initialized = True
            elif self._type == "mock":
                logger.warning("Soil 4-in-1 using MOCK data")
                self._initialized = True
            else:
                logger.error(f"Unknown soil 4-in-1 type: {self._type}")
                return False
            return True
        except Exception as e:
            logger.error(f"Soil 4-in-1 setup failed: {e}")
            return False

    def read(self) -> list[SensorReading]:   # type: ignore[override]
        """Returns list of 4 SensorReadings."""
        if not self._initialized:
            err = "Sensor not initialised"
            return [
                SensorReading("bed_humidity", 0.0, "%",    error=err),
                SensorReading("bed_temp",     0.0, "°C",   error=err),
                SensorReading("bed_ec",       0.0, "mS/cm",error=err),
                SensorReading("bed_ph",       0.0, "pH",   error=err),
            ]

        if self._type == "rs485_modbus":
            return self._read_modbus()
        else:
            return self._read_mock()

    def _read_modbus(self) -> list[SensorReading]:
        try:
            rr = self._client.read_holding_registers(
                address=REG_HUMIDITY,
                count=4,
                unit=self._addr,
            )
            if rr.isError():
                raise RuntimeError(f"Modbus error: {rr}")
            regs = rr.registers  # [humidity, temperature, EC, pH]

            humidity = regs[0] / 10.0
            # Temperature is stored as unsigned, subtract 40 for signed value
            temp_raw = regs[1]
            temperature = (temp_raw - 400) / 10.0 if temp_raw > 400 else temp_raw / 10.0
            ec_uscm  = float(regs[2])
            ec_mscm  = round(ec_uscm / 1000.0, 3)
            ph       = regs[3] / 10.0

            return [
                SensorReading("bed_humidity", round(humidity, 1),    "%",     raw=regs[0]),
                SensorReading("bed_temp",     round(temperature, 1), "°C",    raw=regs[1]),
                SensorReading("bed_ec",       ec_mscm,               "mS/cm", raw=regs[2]),
                SensorReading("bed_ph",       round(ph, 2),          "pH",    raw=regs[3]),
            ]
        except Exception as e:
            logger.error(f"Soil 4-in-1 Modbus read failed: {e}")
            err = str(e)
            return [
                SensorReading("bed_humidity", 0.0, "%",    error=err),
                SensorReading("bed_temp",     0.0, "°C",   error=err),
                SensorReading("bed_ec",       0.0, "mS/cm",error=err),
                SensorReading("bed_ph",       0.0, "pH",   error=err),
            ]

    def _read_mock(self) -> list[SensorReading]:
        return [
            SensorReading("bed_humidity", round(55 + random.gauss(0, 5), 1),    "%"),
            SensorReading("bed_temp",     round(20 + random.gauss(0, 0.5), 1),  "°C"),
            SensorReading("bed_ec",       round(1.5 + random.gauss(0, 0.2), 3), "mS/cm"),
            SensorReading("bed_ph",       round(6.5 + random.gauss(0, 0.2), 2), "pH"),
        ]

    def cleanup(self):
        if self._client:
            try:
                self._client.close()
            except Exception:
                pass
