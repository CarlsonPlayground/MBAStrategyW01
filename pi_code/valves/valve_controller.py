"""
Valve Controller — drives a single solenoid valve via GPIO relay.

Most relay modules are "active low" meaning:
  GPIO LOW  → relay ON  → valve open
  GPIO HIGH → relay OFF → valve closed

Set active_low: false in config if your relay is active high.
"""
import logging

logger = logging.getLogger(__name__)


class ValveController:

    def __init__(self, config: dict):
        self._pin         = config.get("gpio_pin", 17)
        self._active_low  = config.get("active_low", True)
        self._gpio        = None
        self._mock        = False
        self._open        = False

    def setup(self) -> bool:
        try:
            from gpiozero import OutputDevice
            self._gpio = OutputDevice(
                self._pin,
                active_high=not self._active_low,
                initial_value=False,
            )
            logger.info(f"Valve relay on GPIO {self._pin} ready (active_low={self._active_low})")
            return True
        except Exception as e:
            logger.warning(f"GPIO unavailable ({e}) — valve running in MOCK mode")
            self._mock = True
            return True   # non-fatal: allows running on non-Pi hardware

    @property
    def is_open(self) -> bool:
        return self._open

    def open(self):
        """Open the valve (relay ON)."""
        if not self._mock and self._gpio:
            self._gpio.on()
        self._open = True
        logger.info(f"Valve GPIO {self._pin} → OPEN")

    def close(self):
        """Close the valve (relay OFF)."""
        if not self._mock and self._gpio:
            self._gpio.off()
        self._open = False
        logger.info(f"Valve GPIO {self._pin} → CLOSED")

    def cleanup(self):
        self.close()
        if not self._mock and self._gpio:
            self._gpio.close()
