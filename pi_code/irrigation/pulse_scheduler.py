"""
PulseScheduler — integrates with APScheduler to execute pulse irrigation
plans and log actual vs planned deviations.

Responsibilities
----------------
  • Reads the active irrigation_plan from the DB each Sunday (or on demand).
  • Schedules individual pulse jobs for each day+time in the plan.
  • After each pulse, logs actual_inches using the calibrated flow rate.
  • Checks deviation from plan and fires ntfy.sh alerts when it drifts.
  • Supports mid-plan adjustment: call reload_plan() to pick up changes.
"""
from __future__ import annotations
import json
import logging
import threading
from datetime import datetime, timezone, timedelta, date
from typing import Callable, Optional

logger = logging.getLogger(__name__)

DEVIATION_ALERT_PCT = 15.0   # alert if actual deviates >15% from planned


class PulseScheduler:
    """
    Wraps an APScheduler BackgroundScheduler with pulse-irrigation logic.

    Parameters
    ----------
    db        : Database instance.
    scheduler : APScheduler BackgroundScheduler (already started).
    fire_pump : Callable(bucket_id:str, duration_seconds:int) → None
    send_alert: Callable(message:str) → None
    flow_rates : dict[bucket_id → float]  inches per second per bucket
    """

    def __init__(
        self,
        db,
        scheduler,
        fire_pump: Callable,
        send_alert: Callable,
        flow_rates: dict,
    ):
        self.db = db
        self.scheduler = scheduler
        self.fire_pump = fire_pump
        self.send_alert = send_alert
        self.flow_rates = flow_rates   # refreshed on reload_plan

        self._plan: Optional[dict] = None
        self._plan_lock = threading.Lock()
        self._pulse_jobs: list[str] = []   # APScheduler job IDs

        # Re-load plan each Sunday at midnight
        self.scheduler.add_job(
            self.reload_plan, "cron",
            day_of_week="sun", hour=0, minute=0,
            id="pulse_plan_reload",
            replace_existing=True,
        )
        # Also reload now on startup
        self.reload_plan()

    # ──────────────────────────────────────────────────────────────

    def reload_plan(self):
        """
        Pull the current active plan from DB and reschedule all pulse jobs.
        Safe to call at any time (e.g. after user modifies the plan).
        """
        plan = self.db.get_active_plan()
        with self._plan_lock:
            self._plan = plan
        self._clear_pulse_jobs()
        if plan:
            self._schedule_pulse_jobs(plan)
            logger.info(
                f"PulseScheduler: loaded plan #{plan['id']} "
                f"week {plan['week_start_date']} "
                f"({plan['pulses_per_day']} pulses/day × "
                f"{plan['pulse_duration_seconds']}s)"
            )
        else:
            logger.info("PulseScheduler: no active plan found")

    # ──────────────────────────────────────────────────────────────

    def _clear_pulse_jobs(self):
        for job_id in self._pulse_jobs:
            try:
                self.scheduler.remove_job(job_id)
            except Exception:
                pass
        self._pulse_jobs = []

    def _schedule_pulse_jobs(self, plan: dict):
        """
        Parse plan_json and register one APScheduler job per pulse per day.
        """
        plan_json = plan.get("plan_json", {})
        if isinstance(plan_json, str):
            try:
                plan_json = json.loads(plan_json)
            except Exception:
                return

        week_start = _parse_iso_date(plan["week_start_date"])
        if week_start is None:
            logger.error(f"Bad week_start_date: {plan['week_start_date']}")
            return

        day_offsets = {
            "mon": 0, "tue": 1, "wed": 2, "thu": 3,
            "fri": 4, "sat": 5, "sun": 6,
        }

        for day_key, day_data in plan_json.items():
            if day_key.startswith("__"):
                continue
            offset = day_offsets.get(day_key)
            if offset is None:
                continue
            target_date = week_start + timedelta(days=offset)
            times = day_data.get("times", [])
            n_pulses = day_data.get("pulses", 0)

            for pulse_idx, time_str in enumerate(times):
                hh, mm = _parse_hhmm(time_str)
                if hh is None:
                    continue
                run_dt = datetime(
                    target_date.year, target_date.month, target_date.day,
                    hh, mm, 0, tzinfo=timezone.utc
                )
                # Only schedule future jobs
                if run_dt <= datetime.now(timezone.utc):
                    continue

                job_id = f"pulse_{plan['id']}_{day_key}_{pulse_idx}"
                self.scheduler.add_job(
                    self._execute_pulse,
                    "date",
                    run_date=run_dt,
                    args=[
                        plan["id"],
                        plan["pulse_duration_seconds"],
                        day_data.get("inches_per_pulse", 0),
                        pulse_idx + 1,
                        n_pulses,
                        day_key,
                    ],
                    id=job_id,
                    replace_existing=True,
                )
                self._pulse_jobs.append(job_id)

        logger.info(
            f"PulseScheduler: scheduled {len(self._pulse_jobs)} future pulses"
        )

    # ──────────────────────────────────────────────────────────────

    def _execute_pulse(
        self,
        plan_id: int,
        duration_sec: int,
        planned_inches: float,
        pulse_number: int,
        total_pulses: int,
        day_key: str,
    ):
        """
        Fire one irrigation pulse, wait for it to finish, then log results.
        """
        logger.info(
            f"Executing pulse {pulse_number}/{total_pulses} "
            f"for plan #{plan_id} ({day_key}) — {duration_sec}s"
        )

        # Fire pumps on all buckets
        for bucket_id in list(self.flow_rates.keys()) or ["bucket1", "bucket2", "bucket3"]:
            try:
                self.fire_pump(bucket_id, duration_sec)
            except Exception as e:
                logger.error(f"Pump fire failed for {bucket_id}: {e}")

        # Log the actual event
        # actual_inches = flow_rate × duration (averaged across buckets)
        rates = list(self.flow_rates.values())
        avg_rate = sum(rates) / len(rates) if rates else 0
        actual_inches = round(avg_rate * duration_sec, 5)

        event = self.db.log_irrigation_event(
            event_type="actual",
            bucket_id=None,
            duration_seconds=duration_sec,
            actual_inches=actual_inches,
            plan_id=plan_id,
            planned_inches=planned_inches,
            pulse_number=pulse_number,
            total_pulses=total_pulses,
            notes=f"{day_key}",
        )

        # Check deviation
        deviation = event.get("deviation_pct")
        if deviation is not None and abs(deviation) >= DEVIATION_ALERT_PCT:
            msg = (
                f"IRRIGATION DEVIATION plan #{plan_id} pulse "
                f"{pulse_number}/{total_pulses} ({day_key}): "
                f"planned {planned_inches:.4f}in, "
                f"actual {actual_inches:.4f}in, "
                f"deviation {deviation:+.1f}%"
            )
            logger.warning(msg)
            self.db.log_event("alert", msg)
            self.send_alert(f"⚠️ {msg}")

    # ──────────────────────────────────────────────────────────────

    def fire_manual_pulse(
        self,
        bucket_id: str,
        duration_sec: int,
        plan_id: Optional[int] = None,
    ) -> dict:
        """
        Trigger a single manual pulse (not part of scheduled plan).
        Returns the logged event.
        """
        self.fire_pump(bucket_id, duration_sec)
        rate = self.flow_rates.get(bucket_id, 0)
        actual_inches = round(rate * duration_sec, 5)
        event = self.db.log_irrigation_event(
            event_type="manual",
            bucket_id=bucket_id,
            duration_seconds=duration_sec,
            actual_inches=actual_inches,
            plan_id=plan_id,
            notes="manual pulse",
        )
        return event

    def skip_pulse(
        self,
        plan_id: int,
        day_key: str,
        pulse_number: int,
        reason: str = "",
    ) -> dict:
        """Mark a scheduled pulse as skipped (e.g. rain, manual override)."""
        plan = self.db.get_irrigation_plan(plan_id)
        if not plan:
            return {"error": "Plan not found"}
        day_data = (plan.get("plan_json") or {}).get(day_key, {})
        planned_in = day_data.get("inches_per_pulse", 0)

        event = self.db.log_irrigation_event(
            event_type="skipped",
            bucket_id=None,
            duration_seconds=0,
            actual_inches=0,
            plan_id=plan_id,
            planned_inches=planned_in,
            pulse_number=pulse_number,
            total_pulses=day_data.get("pulses", 0),
            notes=f"{day_key} — {reason}",
        )
        logger.info(
            f"Pulse {pulse_number} on {day_key} for plan #{plan_id} marked SKIPPED"
        )
        return event


# ──────────────────────────────────────────────────────────────────

def _parse_iso_date(s: str) -> Optional[date]:
    try:
        return date.fromisoformat(s)
    except Exception:
        return None


def _parse_hhmm(s: str):
    try:
        parts = s.split(":")
        return int(parts[0]), int(parts[1])
    except Exception:
        return None, None
