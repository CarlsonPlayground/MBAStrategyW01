"""
Pump Controller — drives a single relay via GPIO.

Most relay modules are "active low" meaning:
  GPIO LOW  → relay ON  → pump running
  GPIO HIGH → relay OFF → pump stopped

Set active_low: false in config if your relay is active high.
"""
import logging
import threading
import time

logger = logging.getLogger(__name__)


class PumpController:

    def __init__(self, config: dict):
        self._pin = config.get("gpio_pin", 17)
        self._active_low = config.get("active_low", True)
        self._max_duration = config.get("max_duration_seconds", 300)
        self._running = False
        self._timer: threading.Timer | None = None
        self._gpio = None
        self._mock = False

    def setup(self) -> bool:
        try:
            from gpiozero import OutputDevice
            # active_high=True means device turns on when GPIO goes HIGH
            self._gpio = OutputDevice(self._pin, active_high=not self._active_low, initial_value=False)
            logger.info(f"Pump relay on GPIO {self._pin} ready (active_low={self._active_low})")
            return True
        except Exception as e:
            logger.warning(f"GPIO unavailable ({e}) — pump running in MOCK mode")
            self._mock = True
            return True   # non-fatal: allows running on non-Pi hardware

    @property
    def is_running(self) -> bool:
        return self._running

    def start(self, duration_seconds: int, on_stop=None):
        """
        Activate the pump for duration_seconds, then stop automatically.
        on_stop: optional callback called when pump stops.
        """
        if self._running:
            logger.warning("Pump already running — ignoring start request")
            return

        duration = min(int(duration_seconds), self._max_duration)
        logger.info(f"Pump ON for {duration}s")
        self._running = True

        if not self._mock:
            self._gpio.on()

        def _stop():
            self.stop()
            if on_stop:
                on_stop()

        self._timer = threading.Timer(duration, _stop)
        self._timer.daemon = True
        self._timer.start()

    def stop(self):
        """Stop the pump immediately."""
        if self._timer:
            self._timer.cancel()
            self._timer = None
        if not self._mock and self._gpio:
            self._gpio.off()
        if self._running:
            logger.info("Pump OFF")
        self._running = False

    def cleanup(self):
        self.stop()
        if not self._mock and self._gpio:
            self._gpio.close()
