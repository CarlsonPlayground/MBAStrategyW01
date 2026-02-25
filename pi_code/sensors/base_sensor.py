"""
Base class for all sensors.
Every sensor returns a SensorReading dataclass with consistent fields.
"""
from dataclasses import dataclass, field
from datetime import datetime
from typing import Optional
import logging

logger = logging.getLogger(__name__)


@dataclass
class SensorReading:
    sensor_type: str
    value: float
    unit: str
    timestamp: datetime = field(default_factory=datetime.utcnow)
    raw: Optional[float] = None      # Raw ADC / serial value before conversion
    error: Optional[str] = None      # Set if reading failed

    def is_valid(self) -> bool:
        return self.error is None

    def to_dict(self) -> dict:
        return {
            "sensor_type": self.sensor_type,
            "value": round(self.value, 3),
            "unit": self.unit,
            "timestamp": self.timestamp.isoformat(),
            "raw": self.raw,
            "error": self.error,
        }


class BaseSensor:
    """All sensors inherit from this."""

    sensor_type: str = "unknown"
    unit: str = ""

    def __init__(self, config: dict):
        self.config = config
        self.enabled = config.get("enabled", True)
        self._initialized = False

    def setup(self) -> bool:
        """One-time hardware initialisation. Return True on success."""
        raise NotImplementedError

    def read(self) -> SensorReading:
        """Read and return current sensor value."""
        raise NotImplementedError

    def _error_reading(self, message: str) -> SensorReading:
        logger.warning(f"[{self.sensor_type}] {message}")
        return SensorReading(
            sensor_type=self.sensor_type,
            value=0.0,
            unit=self.unit,
            error=message,
        )
