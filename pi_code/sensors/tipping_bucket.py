"""
Tipping Bucket Drainage Sensor — counts GPIO pulses from a tipping-bucket
flow meter and records the timestamp of each tip.

Each tip = one bucket volume of water drained.
Configure volume_per_tip_ml in config.yaml.

read() returns the number of tips accumulated since the last call.
The full list of tip timestamps is accessible via consume_tips() so the
sensor_node can immediately publish each tip event for precise timing.
"""
import logging
import threading
from collections import deque
from datetime import datetime, timezone
from .base_sensor import BaseSensor, SensorReading

logger = logging.getLogger(__name__)


class TippingBucketSensor(BaseSensor):
    sensor_type = "drainage_tips"
    unit = "tips"

    def __init__(self, config: dict):
        super().__init__(config)
        self._gpio_pin         = config.get("gpio_pin", 23)
        self._volume_per_tip   = config.get("volume_per_tip_ml", 10.0)
        self._bounce_ms        = config.get("bounce_ms", 200)
        self._tip_timestamps: deque = deque(maxlen=500)
        self._lock             = threading.Lock()
        self._button           = None
        self._mock             = False

    @property
    def volume_per_tip_ml(self) -> float:
        return self._volume_per_tip

    def setup(self) -> bool:
        try:
            from gpiozero import Button
            self._button = Button(
                self._gpio_pin,
                pull_up=True,
                bounce_time=self._bounce_ms / 1000.0,
            )
            self._button.when_pressed = self._on_tip
            logger.info(f"Tipping bucket on GPIO {self._gpio_pin} ready ({self._volume_per_tip} ml/tip)")
            self._initialized = True
            return True
        except Exception as e:
            logger.warning(f"Tipping bucket GPIO unavailable ({e}) — running in MOCK mode")
            self._mock        = True
            self._initialized = True
            return True

    def _on_tip(self):
        """Called by gpiozero interrupt on each tip."""
        ts = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self._tip_timestamps.append(ts)

    def consume_tips(self) -> list[str]:
        """Return and clear all pending tip timestamps (ISO strings)."""
        with self._lock:
            tips = list(self._tip_timestamps)
            self._tip_timestamps.clear()
        return tips

    def read(self) -> SensorReading:
        """
        Returns the count of tips since last read.
        Also empties the internal buffer.
        """
        if not self._initialized:
            return self._error_reading("Sensor not initialised")
        tips = self.consume_tips()
        count = float(len(tips))
        return SensorReading(
            sensor_type=self.sensor_type,
            value=count,
            unit=self.unit,
            raw=self._volume_per_tip,   # store calibration in raw field
        )
