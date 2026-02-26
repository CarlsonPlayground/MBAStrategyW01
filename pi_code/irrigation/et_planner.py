"""
ET-based irrigation planner.

Inputs
------
  etc_inches            — weekly crop evapotranspiration (ETc = ET × Kc) in inches
  flow_rate_in_per_sec  — calibrated pump output in inches of water per second
  pulse_duration_sec    — how long each pulse runs (seconds)
  pulse_interval_min    — minimum gap between pulses (minutes)
  application_efficiency— fraction of applied water actually used (0–1)

Outputs
-------
  A weekly plan dict with per-day pulse counts + timing, e.g.:

  {
    "mon": {"pulses": 3, "inches_per_pulse": 0.04, "total_inches": 0.12,
            "times": ["07:00", "12:00", "17:00"]},
    "tue": { ... },
    ...
    "sun": { ... }
  }

Design notes
------------
  • We try to distribute ETc evenly across the 7 days.
  • Each day's target depth is divided into equal pulses.
  • Pulses are spread across the daylight window (6 am – 8 pm by default)
    to minimise evaporation and heat stress.
  • A minimum pulse must deliver ≥ min_pulse_inches to move water through
    the dripper emitters.  If the pulse_duration_sec × flow_rate is too
    small we bump the count and reduce frequency.
  • All arithmetic is in INCHES of water.
"""
from __future__ import annotations
import math
from typing import Optional

DAY_NAMES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
DAYLIGHT_START_H = 6    # 6 AM
DAYLIGHT_END_H   = 20   # 8 PM
MIN_PULSE_INCHES = 0.005  # smallest useful pulse (≈ 1/8 litre over typical 1 sqft bin)


class ETPlanBuilder:
    """
    Build a 7-day pulse irrigation plan from ETc and pump calibration.

    Parameters
    ----------
    flow_rate_in_per_sec : float
        Pump output in inches of water per second (from calibration).
    application_efficiency : float
        Fraction of applied water that counts toward ETc (default 0.90).
    """

    def __init__(
        self,
        flow_rate_in_per_sec: float,
        application_efficiency: float = 0.90,
    ):
        if flow_rate_in_per_sec <= 0:
            raise ValueError("flow_rate_in_per_sec must be > 0")
        self.flow_rate = flow_rate_in_per_sec
        self.efficiency = max(0.1, min(1.0, application_efficiency))

    # ──────────────────────────────────────────────────────────────

    def build(
        self,
        etc_inches: float,
        pulse_duration_sec: int,
        pulse_interval_min: int,
        days: Optional[list[str]] = None,
    ) -> dict:
        """
        Return a weekly plan dict.

        Parameters
        ----------
        etc_inches        : Weekly ETc target in inches.
        pulse_duration_sec: Duration of each pump run (seconds).
        pulse_interval_min: Minimum gap between pulses (minutes).
        days              : Which days to irrigate (default = all 7).
        """
        if days is None:
            days = DAY_NAMES[:]
        if not days:
            raise ValueError("At least one irrigation day required")

        # Gross application needed (account for losses)
        gross_inches = etc_inches / self.efficiency

        # Inches delivered per one pulse
        inches_per_pulse = self.flow_rate * pulse_duration_sec

        if inches_per_pulse < MIN_PULSE_INCHES:
            raise ValueError(
                f"Pulse too small: {inches_per_pulse:.5f} in < {MIN_PULSE_INCHES} in. "
                "Increase pulse_duration_sec or verify calibration."
            )

        # Daily target
        daily_target = gross_inches / len(days)

        # Number of pulses per day (round up)
        pulses_per_day = max(1, math.ceil(daily_target / inches_per_pulse))

        # Actual daily delivery (may slightly exceed target)
        actual_daily = pulses_per_day * inches_per_pulse

        # Spread pulse times across daylight window
        pulse_times = _spread_times(
            pulses_per_day, DAYLIGHT_START_H, DAYLIGHT_END_H, pulse_interval_min
        )

        plan: dict = {}
        for day_name in DAY_NAMES:
            if day_name in days:
                plan[day_name] = {
                    "pulses": pulses_per_day,
                    "inches_per_pulse": round(inches_per_pulse, 5),
                    "total_inches": round(actual_daily, 5),
                    "times": pulse_times,
                    "irrigate": True,
                }
            else:
                plan[day_name] = {
                    "pulses": 0,
                    "inches_per_pulse": 0,
                    "total_inches": 0,
                    "times": [],
                    "irrigate": False,
                }

        # Summary metadata attached at "__summary__" key (not a day name)
        plan["__summary__"] = {
            "etc_inches": round(etc_inches, 4),
            "gross_inches": round(gross_inches, 4),
            "total_applied_inches": round(actual_daily * len(days), 4),
            "days_irrigated": len(days),
            "pulses_per_day": pulses_per_day,
            "inches_per_pulse": round(inches_per_pulse, 5),
            "pulse_duration_sec": pulse_duration_sec,
            "pulse_interval_min": pulse_interval_min,
            "flow_rate_in_per_sec": self.flow_rate,
            "application_efficiency": self.efficiency,
        }

        return plan

    # ──────────────────────────────────────────────────────────────

    def seconds_for_depth(self, target_inches: float) -> int:
        """How many seconds of run-time to deliver target_inches?"""
        return math.ceil(target_inches / self.flow_rate)

    def depth_for_seconds(self, seconds: float) -> float:
        """How many inches does seconds of pump run deliver?"""
        return round(self.flow_rate * seconds, 5)

    @staticmethod
    def next_monday(from_date=None) -> str:
        """Return ISO date string of the next Monday (week-start)."""
        from datetime import date, timedelta
        d = from_date or date.today()
        days_ahead = 0 - d.weekday()  # Monday=0
        if days_ahead <= 0:
            days_ahead += 7
        return (d + timedelta(days=days_ahead)).isoformat()

    @staticmethod
    def this_monday(from_date=None) -> str:
        """Return ISO date string of the current week's Monday."""
        from datetime import date, timedelta
        d = from_date or date.today()
        return (d - timedelta(days=d.weekday())).isoformat()


# ──────────────────────────────────────────────────────────────────

def _spread_times(
    n: int,
    start_h: int,
    end_h: int,
    min_gap_min: int,
) -> list[str]:
    """
    Spread n pulses evenly across [start_h, end_h], respecting min_gap_min.
    Returns list of "HH:MM" strings.
    """
    if n == 0:
        return []
    if n == 1:
        mid_h = (start_h + end_h) // 2
        return [f"{mid_h:02d}:00"]

    window_min = (end_h - start_h) * 60
    # Minimum window needed to fit n pulses with gaps
    min_window = (n - 1) * min_gap_min
    if window_min < min_window:
        # Can't fit — shrink gap to fit
        actual_gap = window_min // (n - 1)
    else:
        actual_gap = window_min // (n - 1)

    times = []
    for i in range(n):
        total_min = start_h * 60 + i * actual_gap
        h = total_min // 60
        m = total_min % 60
        times.append(f"{h:02d}:{m:02d}")
    return times
