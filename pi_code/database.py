"""
SQLite database layer for the master Pi.

Schema:
  readings           — every sensor reading from all nodes
  settings           — key/value config store
  events             — pump events, alerts, system log
  pump_calibrations  — timed calibration runs (volume→flow rate in inches)
  trial_phases       — label time periods: setup / crop / transition
  et_weekly          — weekly ET + ETc inputs for irrigation planning
  irrigation_plans   — weekly pulse-irrigation plans
  irrigation_events  — actual irrigation events vs plan (for deviation tracking)
  notifications      — notification center (alerts, reminders, system messages)
  ph_calibrations    — pH probe calibration log with due-date tracking
"""
import json
import logging
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Optional

logger = logging.getLogger(__name__)


class Database:
    def __init__(self, path: str):
        self._path = path
        self._init_schema()

    @contextmanager
    def _conn(self):
        conn = sqlite3.connect(self._path, detect_types=sqlite3.PARSE_DECLTYPES)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self):
        with self._conn() as conn:
            conn.executescript("""
                -- ── Core sensor readings ────────────────────────────────────
                CREATE TABLE IF NOT EXISTS readings (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp   TEXT    NOT NULL,
                    bucket_id   TEXT    NOT NULL,
                    node_name   TEXT,
                    sensor_type TEXT    NOT NULL,
                    value       REAL    NOT NULL,
                    unit        TEXT,
                    raw         REAL,
                    error       TEXT,
                    phase_id    INTEGER,
                    synced      INTEGER DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS idx_readings_bucket_time
                    ON readings(bucket_id, timestamp);

                CREATE INDEX IF NOT EXISTS idx_readings_synced
                    ON readings(synced) WHERE synced = 0;

                -- ── Key/value settings ──────────────────────────────────────
                CREATE TABLE IF NOT EXISTS settings (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                -- ── System event log ────────────────────────────────────────
                CREATE TABLE IF NOT EXISTS events (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp   TEXT NOT NULL,
                    event_type  TEXT NOT NULL,
                    bucket_id   TEXT,
                    description TEXT
                );

                -- ── Pump calibration runs ───────────────────────────────────
                -- User runs pump for a known time, measures volume from one
                -- dripper ring, and inputs it here.  All volumes in inches
                -- (inches of water over the bin area).
                CREATE TABLE IF NOT EXISTS pump_calibrations (
                    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp           TEXT NOT NULL,
                    bucket_id           TEXT,
                    duration_seconds    REAL NOT NULL,
                    volume_inches       REAL NOT NULL,
                    flow_rate_in_per_sec REAL NOT NULL,
                    notes               TEXT,
                    is_active           INTEGER DEFAULT 1
                );

                -- ── Trial phases ────────────────────────────────────────────
                -- Categorise every data point: setup, crop trial, transition.
                -- Multiple crops in sequence are separate phases.
                CREATE TABLE IF NOT EXISTS trial_phases (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    phase_name  TEXT NOT NULL,
                    phase_type  TEXT NOT NULL CHECK(phase_type IN
                                    ('setup','crop','transition','other')),
                    crop_name   TEXT,
                    start_time  TEXT NOT NULL,
                    end_time    TEXT,
                    notes       TEXT
                );

                -- Create a default "setup" phase if none exist
                INSERT OR IGNORE INTO trial_phases
                    (id, phase_name, phase_type, start_time, notes)
                    VALUES (1, 'Initial Setup', 'setup',
                            datetime('now'), 'Auto-created on first run');

                -- ── Weekly ET inputs ────────────────────────────────────────
                -- Every Sunday you input ET forecast for the coming week.
                CREATE TABLE IF NOT EXISTS et_weekly (
                    id              INTEGER PRIMARY KEY AUTOINCREMENT,
                    week_start_date TEXT NOT NULL,   -- ISO date of Monday
                    et_inches       REAL NOT NULL,   -- Reference ET (inches/week)
                    crop_name       TEXT,
                    kc              REAL DEFAULT 1.0,
                    etc_inches      REAL NOT NULL,   -- ETc = ET * Kc
                    notes           TEXT,
                    created_at      TEXT NOT NULL
                );

                -- ── Irrigation plans ────────────────────────────────────────
                -- One plan per week, containing pulse schedule in JSON.
                CREATE TABLE IF NOT EXISTS irrigation_plans (
                    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
                    week_start_date         TEXT NOT NULL,
                    crop_name               TEXT,
                    etc_inches              REAL NOT NULL,
                    total_planned_inches    REAL NOT NULL,
                    pulse_duration_seconds  INTEGER NOT NULL,
                    pulse_interval_minutes  INTEGER NOT NULL,
                    pulses_per_day          INTEGER NOT NULL,
                    plan_json               TEXT NOT NULL,
                    status                  TEXT DEFAULT 'active'
                                            CHECK(status IN
                                            ('draft','active','completed','modified')),
                    created_at              TEXT NOT NULL,
                    modified_at             TEXT,
                    notes                   TEXT
                );

                -- ── Irrigation events ───────────────────────────────────────
                -- Log every actual irrigation pulse + compare to plan.
                CREATE TABLE IF NOT EXISTS irrigation_events (
                    id              INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp       TEXT NOT NULL,
                    bucket_id       TEXT,
                    plan_id         INTEGER,
                    phase_id        INTEGER,
                    event_type      TEXT NOT NULL
                                    CHECK(event_type IN
                                    ('planned','actual','manual','skipped','adjusted')),
                    planned_inches  REAL,
                    actual_inches   REAL,
                    duration_seconds REAL,
                    pulse_number    INTEGER,
                    total_pulses    INTEGER,
                    deviation_pct   REAL,
                    notes           TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_irr_events_plan
                    ON irrigation_events(plan_id, timestamp);

                -- ── Notifications ───────────────────────────────────────────
                -- Notification center: alerts, reminders, system messages.
                -- category: alert | reminder | info | warning
                -- priority: high | normal | low
                CREATE TABLE IF NOT EXISTS notifications (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp   TEXT NOT NULL,
                    title       TEXT NOT NULL,
                    message     TEXT NOT NULL,
                    category    TEXT NOT NULL DEFAULT 'info'
                                CHECK(category IN ('alert','reminder','info','warning')),
                    priority    TEXT NOT NULL DEFAULT 'normal'
                                CHECK(priority IN ('high','normal','low')),
                    read        INTEGER DEFAULT 0,
                    sent_email  INTEGER DEFAULT 0,
                    bucket_id   TEXT,
                    phase_id    INTEGER
                );

                CREATE INDEX IF NOT EXISTS idx_notifications_read
                    ON notifications(read, timestamp);

                -- ── pH probe calibrations ───────────────────────────────────
                -- Log when each probe was calibrated; track next-due date.
                CREATE TABLE IF NOT EXISTS ph_calibrations (
                    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp           TEXT NOT NULL,
                    probe_id            TEXT NOT NULL,   -- e.g. 'bucket1_inlet'
                    probe_label         TEXT,            -- friendly name
                    calibrated_by       TEXT,
                    calibration_method  TEXT DEFAULT '2-point',
                    notes               TEXT,
                    next_due_weeks      INTEGER DEFAULT 7,
                    next_due_date       TEXT             -- ISO date, computed on insert
                );

                CREATE INDEX IF NOT EXISTS idx_ph_cal_probe
                    ON ph_calibrations(probe_id, timestamp);
            """)
        logger.info(f"Database ready at {self._path}")

    # ──────────────────────────────────────────────────────────────
    # Readings
    # ──────────────────────────────────────────────────────────────

    def insert_reading(self, reading: dict):
        phase_id = self._current_phase_id()
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO readings
                   (timestamp, bucket_id, node_name, sensor_type, value,
                    unit, raw, error, phase_id)
                   VALUES (:timestamp,:bucket_id,:node_name,:sensor_type,
                           :value,:unit,:raw,:error,:phase_id)""",
                {
                    "timestamp":   reading.get("timestamp",
                                   datetime.now(timezone.utc).isoformat()),
                    "bucket_id":   reading["bucket_id"],
                    "node_name":   reading.get("node_name"),
                    "sensor_type": reading["sensor_type"],
                    "value":       reading["value"],
                    "unit":        reading.get("unit"),
                    "raw":         reading.get("raw"),
                    "error":       reading.get("error"),
                    "phase_id":    phase_id,
                },
            )

    def get_readings(
        self,
        bucket_id: Optional[str] = None,
        sensor_type: Optional[str] = None,
        hours: int = 24,
        limit: int = 1000,
        phase_id: Optional[int] = None,
    ) -> list[dict]:
        query = """
            SELECT r.*, tp.phase_name, tp.phase_type, tp.crop_name
            FROM readings r
            LEFT JOIN trial_phases tp ON r.phase_id = tp.id
            WHERE datetime(r.timestamp) >= datetime('now', ? || ' hours')
        """
        params: list = [f"-{hours}"]
        if bucket_id:
            query += " AND r.bucket_id = ?"
            params.append(bucket_id)
        if sensor_type:
            query += " AND r.sensor_type = ?"
            params.append(sensor_type)
        if phase_id is not None:
            query += " AND r.phase_id = ?"
            params.append(phase_id)
        query += " ORDER BY r.timestamp DESC LIMIT ?"
        params.append(limit)
        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_latest_per_sensor(self, bucket_id: Optional[str] = None) -> list[dict]:
        query = """
            SELECT r.*
            FROM readings r
            INNER JOIN (
                SELECT bucket_id, sensor_type, MAX(timestamp) AS max_ts
                FROM readings
                GROUP BY bucket_id, sensor_type
            ) latest ON r.bucket_id = latest.bucket_id
                     AND r.sensor_type = latest.sensor_type
                     AND r.timestamp = latest.max_ts
        """
        params = []
        if bucket_id:
            query += " WHERE r.bucket_id = ?"
            params.append(bucket_id)
        query += " ORDER BY r.bucket_id, r.sensor_type"
        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_unsynced_readings(self, limit: int = 50) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM readings WHERE synced = 0 ORDER BY id LIMIT ?",
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def mark_synced(self, ids: list[int]):
        if not ids:
            return
        placeholders = ",".join("?" * len(ids))
        with self._conn() as conn:
            conn.execute(
                f"UPDATE readings SET synced=1 WHERE id IN ({placeholders})", ids
            )

    # ──────────────────────────────────────────────────────────────
    # Settings
    # ──────────────────────────────────────────────────────────────

    def get_setting(self, key: str, default=None):
        with self._conn() as conn:
            row = conn.execute(
                "SELECT value FROM settings WHERE key=?", (key,)
            ).fetchone()
        if row is None:
            return default
        try:
            return json.loads(row["value"])
        except Exception:
            return row["value"]

    def set_setting(self, key: str, value):
        with self._conn() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                (key, json.dumps(value)),
            )

    def get_all_settings(self) -> dict:
        with self._conn() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
        result = {}
        for r in rows:
            try:
                result[r["key"]] = json.loads(r["value"])
            except Exception:
                result[r["key"]] = r["value"]
        return result

    # ──────────────────────────────────────────────────────────────
    # Events
    # ──────────────────────────────────────────────────────────────

    def log_event(
        self,
        event_type: str,
        description: str,
        bucket_id: Optional[str] = None,
    ):
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO events (timestamp,event_type,bucket_id,description) "
                "VALUES (?,?,?,?)",
                (
                    datetime.now(timezone.utc).isoformat(),
                    event_type,
                    bucket_id,
                    description,
                ),
            )

    def get_events(self, limit: int = 100) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM events ORDER BY timestamp DESC LIMIT ?", (limit,)
            ).fetchall()
        return [dict(r) for r in rows]

    # ──────────────────────────────────────────────────────────────
    # Pump calibration
    # ──────────────────────────────────────────────────────────────

    def add_pump_calibration(
        self,
        bucket_id: str,
        duration_seconds: float,
        volume_inches: float,
        notes: str = "",
    ) -> dict:
        """
        Store a calibration run.  Deactivates previous calibrations for
        the same bucket so only the latest is used by the planner.
        """
        flow_rate = volume_inches / duration_seconds if duration_seconds > 0 else 0.0
        ts = datetime.now(timezone.utc).isoformat()
        with self._conn() as conn:
            conn.execute(
                "UPDATE pump_calibrations SET is_active=0 WHERE bucket_id=?",
                (bucket_id,),
            )
            conn.execute(
                """INSERT INTO pump_calibrations
                   (timestamp,bucket_id,duration_seconds,volume_inches,
                    flow_rate_in_per_sec,notes,is_active)
                   VALUES (?,?,?,?,?,?,1)""",
                (ts, bucket_id, duration_seconds, volume_inches, flow_rate, notes),
            )
            row_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        return {
            "id": row_id,
            "bucket_id": bucket_id,
            "duration_seconds": duration_seconds,
            "volume_inches": volume_inches,
            "flow_rate_in_per_sec": flow_rate,
            "timestamp": ts,
        }

    def get_pump_calibrations(
        self, bucket_id: Optional[str] = None, limit: int = 50
    ) -> list[dict]:
        query = "SELECT * FROM pump_calibrations"
        params: list = []
        if bucket_id:
            query += " WHERE bucket_id=?"
            params.append(bucket_id)
        query += " ORDER BY timestamp DESC LIMIT ?"
        params.append(limit)
        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_active_flow_rate(self, bucket_id: str) -> Optional[float]:
        """Return the most recent active flow rate in inches/second for a bucket."""
        with self._conn() as conn:
            row = conn.execute(
                """SELECT flow_rate_in_per_sec FROM pump_calibrations
                   WHERE bucket_id=? AND is_active=1
                   ORDER BY timestamp DESC LIMIT 1""",
                (bucket_id,),
            ).fetchone()
        return row["flow_rate_in_per_sec"] if row else None

    # ──────────────────────────────────────────────────────────────
    # Trial phases
    # ──────────────────────────────────────────────────────────────

    def _current_phase_id(self) -> Optional[int]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT id FROM trial_phases WHERE end_time IS NULL "
                "ORDER BY start_time DESC LIMIT 1"
            ).fetchone()
        return row["id"] if row else None

    def get_trial_phases(self) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM trial_phases ORDER BY start_time ASC"
            ).fetchall()
        return [dict(r) for r in rows]

    def get_current_phase(self) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM trial_phases WHERE end_time IS NULL "
                "ORDER BY start_time DESC LIMIT 1"
            ).fetchone()
        return dict(row) if row else None

    def create_trial_phase(
        self,
        phase_name: str,
        phase_type: str,
        crop_name: Optional[str] = None,
        notes: str = "",
    ) -> dict:
        """
        Close any open phase and start a new one.
        """
        ts = datetime.now(timezone.utc).isoformat()
        with self._conn() as conn:
            conn.execute(
                "UPDATE trial_phases SET end_time=? WHERE end_time IS NULL",
                (ts,),
            )
            conn.execute(
                """INSERT INTO trial_phases
                   (phase_name,phase_type,crop_name,start_time,notes)
                   VALUES (?,?,?,?,?)""",
                (phase_name, phase_type, crop_name, ts, notes),
            )
            row_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        return {
            "id": row_id,
            "phase_name": phase_name,
            "phase_type": phase_type,
            "crop_name": crop_name,
            "start_time": ts,
            "notes": notes,
        }

    def close_trial_phase(self, phase_id: int, end_time: Optional[str] = None) -> bool:
        ts = end_time or datetime.now(timezone.utc).isoformat()
        with self._conn() as conn:
            conn.execute(
                "UPDATE trial_phases SET end_time=? WHERE id=?", (ts, phase_id)
            )
        return True

    def update_trial_phase(self, phase_id: int, updates: dict) -> bool:
        allowed = {"phase_name", "phase_type", "crop_name", "notes", "end_time"}
        fields = {k: v for k, v in updates.items() if k in allowed}
        if not fields:
            return False
        set_clause = ", ".join(f"{k}=?" for k in fields)
        with self._conn() as conn:
            conn.execute(
                f"UPDATE trial_phases SET {set_clause} WHERE id=?",
                list(fields.values()) + [phase_id],
            )
        return True

    # ──────────────────────────────────────────────────────────────
    # Weekly ET entries
    # ──────────────────────────────────────────────────────────────

    def add_et_weekly(
        self,
        week_start_date: str,
        et_inches: float,
        kc: float = 1.0,
        crop_name: Optional[str] = None,
        notes: str = "",
    ) -> dict:
        etc_inches = round(et_inches * kc, 4)
        ts = datetime.now(timezone.utc).isoformat()
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO et_weekly
                   (week_start_date,et_inches,crop_name,kc,etc_inches,notes,created_at)
                   VALUES (?,?,?,?,?,?,?)""",
                (week_start_date, et_inches, crop_name, kc, etc_inches, notes, ts),
            )
            row_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        return {
            "id": row_id,
            "week_start_date": week_start_date,
            "et_inches": et_inches,
            "kc": kc,
            "crop_name": crop_name,
            "etc_inches": etc_inches,
        }

    def get_et_weekly(self, limit: int = 52) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM et_weekly ORDER BY week_start_date DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_et_for_week(self, week_start_date: str) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM et_weekly WHERE week_start_date=? "
                "ORDER BY created_at DESC LIMIT 1",
                (week_start_date,),
            ).fetchone()
        return dict(row) if row else None

    # ──────────────────────────────────────────────────────────────
    # Irrigation plans
    # ──────────────────────────────────────────────────────────────

    def create_irrigation_plan(
        self,
        week_start_date: str,
        etc_inches: float,
        pulse_duration_seconds: int,
        pulse_interval_minutes: int,
        pulses_per_day: int,
        plan_json: dict,
        crop_name: Optional[str] = None,
        notes: str = "",
    ) -> dict:
        total = sum(
            day.get("total_inches", 0) for day in plan_json.values()
        )
        ts = datetime.now(timezone.utc).isoformat()
        with self._conn() as conn:
            # Mark any existing plan for same week as 'modified'
            conn.execute(
                "UPDATE irrigation_plans SET status='modified' "
                "WHERE week_start_date=? AND status='active'",
                (week_start_date,),
            )
            conn.execute(
                """INSERT INTO irrigation_plans
                   (week_start_date,crop_name,etc_inches,total_planned_inches,
                    pulse_duration_seconds,pulse_interval_minutes,pulses_per_day,
                    plan_json,status,created_at,notes)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    week_start_date,
                    crop_name,
                    etc_inches,
                    round(total, 4),
                    pulse_duration_seconds,
                    pulse_interval_minutes,
                    pulses_per_day,
                    json.dumps(plan_json),
                    "active",
                    ts,
                    notes,
                ),
            )
            row_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        plan_data = {
            "id": row_id,
            "week_start_date": week_start_date,
            "crop_name": crop_name,
            "etc_inches": etc_inches,
            "total_planned_inches": round(total, 4),
            "pulse_duration_seconds": pulse_duration_seconds,
            "pulse_interval_minutes": pulse_interval_minutes,
            "pulses_per_day": pulses_per_day,
            "plan_json": plan_json,
            "status": "active",
            "created_at": ts,
        }
        # Log planned events into irrigation_events
        self._log_planned_events(plan_data)
        return plan_data

    def _log_planned_events(self, plan: dict):
        """Insert one 'planned' row per pulse-day combination."""
        ts_base = datetime.now(timezone.utc).isoformat()
        rows_to_insert = []
        for day_name, day_data in plan.get("plan_json", {}).items():
            n_pulses = day_data.get("pulses", 0)
            inches_per_pulse = day_data.get("inches_per_pulse", 0)
            for p in range(n_pulses):
                rows_to_insert.append((
                    ts_base,
                    None,  # bucket_id (all buckets)
                    plan["id"],
                    None,  # phase_id resolved at run-time
                    "planned",
                    inches_per_pulse,
                    None,  # actual_inches
                    plan["pulse_duration_seconds"],
                    p + 1,
                    n_pulses,
                    None,  # deviation
                    day_name,
                ))
        with self._conn() as conn:
            conn.executemany(
                """INSERT INTO irrigation_events
                   (timestamp,bucket_id,plan_id,phase_id,event_type,
                    planned_inches,actual_inches,duration_seconds,
                    pulse_number,total_pulses,deviation_pct,notes)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                rows_to_insert,
            )

    def get_irrigation_plans(self, limit: int = 20) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM irrigation_plans ORDER BY week_start_date DESC LIMIT ?",
                (limit,),
            ).fetchall()
        result = []
        for r in rows:
            d = dict(r)
            try:
                d["plan_json"] = json.loads(d["plan_json"])
            except Exception:
                pass
            result.append(d)
        return result

    def get_irrigation_plan(self, plan_id: int) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM irrigation_plans WHERE id=?", (plan_id,)
            ).fetchone()
        if not row:
            return None
        d = dict(row)
        try:
            d["plan_json"] = json.loads(d["plan_json"])
        except Exception:
            pass
        return d

    def get_active_plan(self) -> Optional[dict]:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT * FROM irrigation_plans WHERE status='active' "
                "ORDER BY week_start_date DESC LIMIT 1"
            ).fetchone()
        if not row:
            return None
        d = dict(row)
        try:
            d["plan_json"] = json.loads(d["plan_json"])
        except Exception:
            pass
        return d

    def update_irrigation_plan(self, plan_id: int, updates: dict) -> bool:
        allowed = {"crop_name", "etc_inches", "pulse_duration_seconds",
                   "pulse_interval_minutes", "pulses_per_day", "status", "notes"}
        fields = {k: v for k, v in updates.items() if k in allowed}
        if "plan_json" in updates:
            fields["plan_json"] = json.dumps(updates["plan_json"])
        if not fields:
            return False
        fields["modified_at"] = datetime.now(timezone.utc).isoformat()
        set_clause = ", ".join(f"{k}=?" for k in fields)
        with self._conn() as conn:
            conn.execute(
                f"UPDATE irrigation_plans SET {set_clause} WHERE id=?",
                list(fields.values()) + [plan_id],
            )
        return True

    # ──────────────────────────────────────────────────────────────
    # Irrigation events (actual vs plan)
    # ──────────────────────────────────────────────────────────────

    def log_irrigation_event(
        self,
        event_type: str,
        bucket_id: Optional[str],
        duration_seconds: float,
        actual_inches: float,
        plan_id: Optional[int] = None,
        planned_inches: Optional[float] = None,
        pulse_number: Optional[int] = None,
        total_pulses: Optional[int] = None,
        notes: str = "",
    ) -> dict:
        deviation = None
        if planned_inches and planned_inches > 0:
            deviation = round(
                ((actual_inches - planned_inches) / planned_inches) * 100, 1
            )
        phase_id = self._current_phase_id()
        ts = datetime.now(timezone.utc).isoformat()
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO irrigation_events
                   (timestamp,bucket_id,plan_id,phase_id,event_type,
                    planned_inches,actual_inches,duration_seconds,
                    pulse_number,total_pulses,deviation_pct,notes)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    ts, bucket_id, plan_id, phase_id, event_type,
                    planned_inches, actual_inches, duration_seconds,
                    pulse_number, total_pulses, deviation, notes,
                ),
            )
            row_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        return {
            "id": row_id,
            "timestamp": ts,
            "event_type": event_type,
            "actual_inches": actual_inches,
            "deviation_pct": deviation,
        }

    def get_irrigation_events(
        self,
        plan_id: Optional[int] = None,
        limit: int = 200,
    ) -> list[dict]:
        query = "SELECT * FROM irrigation_events"
        params: list = []
        if plan_id is not None:
            query += " WHERE plan_id=?"
            params.append(plan_id)
        query += " ORDER BY timestamp DESC LIMIT ?"
        params.append(limit)
        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_plan_verification(self, plan_id: int) -> dict:
        """
        Compare planned vs actual for a plan.
        Returns summary stats and per-day breakdown.
        """
        plan = self.get_irrigation_plan(plan_id)
        if not plan:
            return {"error": "Plan not found"}

        events = self.get_irrigation_events(plan_id=plan_id)
        actuals = [e for e in events if e["event_type"] == "actual"]
        planned = [e for e in events if e["event_type"] == "planned"]

        total_planned = plan["total_planned_inches"]
        total_actual = sum(e["actual_inches"] or 0 for e in actuals)
        deviation_pct = (
            round(((total_actual - total_planned) / total_planned) * 100, 1)
            if total_planned > 0 else 0
        )

        # Per-day summary from plan_json
        daily = {}
        for day, data in (plan.get("plan_json") or {}).items():
            day_actuals = [
                e for e in actuals if (e.get("notes") or "").startswith(day)
            ]
            actual_total = sum(e["actual_inches"] or 0 for e in day_actuals)
            daily[day] = {
                "planned_inches": data.get("total_inches", 0),
                "actual_inches": round(actual_total, 4),
                "pulses_planned": data.get("pulses", 0),
                "pulses_actual": len(day_actuals),
            }

        return {
            "plan_id": plan_id,
            "week_start_date": plan["week_start_date"],
            "crop_name": plan.get("crop_name"),
            "etc_inches": plan["etc_inches"],
            "total_planned_inches": total_planned,
            "total_actual_inches": round(total_actual, 4),
            "deviation_pct": deviation_pct,
            "status": plan["status"],
            "daily": daily,
        }

    # ──────────────────────────────────────────────────────────────
    # Analysis: phase stats + phase readings + irrigation by phase
    # ──────────────────────────────────────────────────────────────

    def get_stats_by_phase(self) -> list[dict]:
        """
        Return mean ± stdev per sensor_type per phase.
        SQLite lacks STDDEV(), approximated as SQRT(AVG(v²) - AVG(v)²).
        """
        with self._conn() as conn:
            rows = conn.execute("""
                SELECT
                    tp.id               AS phase_id,
                    tp.phase_name,
                    tp.phase_type,
                    tp.crop_name,
                    tp.start_time,
                    tp.end_time,
                    r.sensor_type,
                    COUNT(r.value)      AS n,
                    AVG(r.value)        AS mean,
                    MIN(r.value)        AS min_val,
                    MAX(r.value)        AS max_val,
                    SQRT(MAX(0, AVG(r.value * r.value) - AVG(r.value) * AVG(r.value)))
                                        AS stdev,
                    r.unit
                FROM readings r
                JOIN trial_phases tp ON tp.id = r.phase_id
                WHERE r.error IS NULL
                GROUP BY tp.id, r.sensor_type
                ORDER BY tp.start_time ASC, r.sensor_type ASC
            """).fetchall()
        return [dict(r) for r in rows]

    def get_readings_for_phase(
        self,
        phase_id: int,
        sensor_type: Optional[str] = None,
        bucket_id: Optional[str] = None,
        limit: int = 5000,
    ) -> list[dict]:
        """
        Return readings for a phase with hours_into_phase computed.
        Useful for the phase-comparison overlay chart.
        """
        query = """
            SELECT
                r.*,
                ((julianday(r.timestamp) - julianday(tp.start_time)) * 24.0)
                    AS hours_into_phase
            FROM readings r
            JOIN trial_phases tp ON tp.id = r.phase_id
            WHERE r.phase_id = ? AND r.error IS NULL
        """
        params: list = [phase_id]
        if sensor_type:
            query += " AND r.sensor_type = ?"
            params.append(sensor_type)
        if bucket_id:
            query += " AND r.bucket_id = ?"
            params.append(bucket_id)
        query += " ORDER BY r.timestamp ASC LIMIT ?"
        params.append(limit)
        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_irrigation_by_phase(self) -> list[dict]:
        """
        Aggregate irrigation events grouped by trial phase.
        Returns planned vs actual totals per phase.
        """
        with self._conn() as conn:
            rows = conn.execute("""
                SELECT
                    tp.id               AS phase_id,
                    tp.phase_name,
                    tp.phase_type,
                    tp.crop_name,
                    tp.start_time,
                    tp.end_time,
                    COUNT(CASE WHEN ie.event_type='actual' THEN 1 END)
                                        AS actual_count,
                    SUM(CASE WHEN ie.event_type='actual'
                        THEN COALESCE(ie.actual_inches,0) ELSE 0 END)
                                        AS total_actual_inches,
                    SUM(CASE WHEN ie.event_type='planned'
                        THEN COALESCE(ie.planned_inches,0) ELSE 0 END)
                                        AS total_planned_inches,
                    AVG(CASE WHEN ie.event_type='actual' AND ie.deviation_pct IS NOT NULL
                        THEN ie.deviation_pct END)
                                        AS avg_deviation_pct
                FROM irrigation_events ie
                JOIN trial_phases tp ON tp.id = ie.phase_id
                GROUP BY tp.id
                ORDER BY tp.start_time ASC
            """).fetchall()
        return [dict(r) for r in rows]

    # ──────────────────────────────────────────────────────────────
    # Notifications
    # ──────────────────────────────────────────────────────────────

    def add_notification(
        self,
        title: str,
        message: str,
        category: str = "info",
        priority: str = "normal",
        bucket_id: Optional[str] = None,
        phase_id: Optional[int] = None,
        send_email: bool = False,
    ) -> dict:
        ts = datetime.now(timezone.utc).isoformat()
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO notifications
                   (timestamp,title,message,category,priority,read,sent_email,
                    bucket_id,phase_id)
                   VALUES (?,?,?,?,?,0,?,?,?)""",
                (ts, title, message, category, priority,
                 1 if send_email else 0, bucket_id, phase_id),
            )
            row_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        return {
            "id": row_id,
            "timestamp": ts,
            "title": title,
            "message": message,
            "category": category,
            "priority": priority,
        }

    def get_notifications(
        self,
        unread_only: bool = False,
        limit: int = 50,
    ) -> list[dict]:
        query = "SELECT * FROM notifications"
        params: list = []
        if unread_only:
            query += " WHERE read = 0"
        query += " ORDER BY timestamp DESC LIMIT ?"
        params.append(limit)
        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_unread_count(self) -> int:
        with self._conn() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS n FROM notifications WHERE read=0"
            ).fetchone()
        return row["n"] if row else 0

    def mark_notification_read(self, notification_id: int) -> bool:
        with self._conn() as conn:
            conn.execute(
                "UPDATE notifications SET read=1 WHERE id=?", (notification_id,)
            )
        return True

    def mark_all_notifications_read(self) -> int:
        with self._conn() as conn:
            conn.execute("UPDATE notifications SET read=1 WHERE read=0")
            row = conn.execute("SELECT changes()").fetchone()
        return row[0] if row else 0

    def delete_notification(self, notification_id: int) -> bool:
        with self._conn() as conn:
            conn.execute("DELETE FROM notifications WHERE id=?", (notification_id,))
        return True

    # ──────────────────────────────────────────────────────────────
    # pH probe calibrations
    # ──────────────────────────────────────────────────────────────

    def add_ph_calibration(
        self,
        probe_id: str,
        probe_label: str = "",
        calibrated_by: str = "",
        calibration_method: str = "2-point",
        notes: str = "",
        next_due_weeks: int = 7,
    ) -> dict:
        from datetime import timedelta
        ts = datetime.now(timezone.utc)
        next_due = (ts + timedelta(weeks=next_due_weeks)).date().isoformat()
        ts_str = ts.isoformat()
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO ph_calibrations
                   (timestamp,probe_id,probe_label,calibrated_by,
                    calibration_method,notes,next_due_weeks,next_due_date)
                   VALUES (?,?,?,?,?,?,?,?)""",
                (ts_str, probe_id, probe_label, calibrated_by,
                 calibration_method, notes, next_due_weeks, next_due),
            )
            row_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        return {
            "id": row_id,
            "probe_id": probe_id,
            "timestamp": ts_str,
            "next_due_date": next_due,
            "next_due_weeks": next_due_weeks,
        }

    def get_ph_calibrations(
        self, probe_id: Optional[str] = None, limit: int = 50
    ) -> list[dict]:
        query = "SELECT * FROM ph_calibrations"
        params: list = []
        if probe_id:
            query += " WHERE probe_id=?"
            params.append(probe_id)
        query += " ORDER BY timestamp DESC LIMIT ?"
        params.append(limit)
        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_ph_calibration_status(self) -> list[dict]:
        """
        Return the most recent calibration per probe_id with status:
        ok / due_soon (within 1 week) / overdue.
        """
        with self._conn() as conn:
            rows = conn.execute("""
                SELECT pc.*,
                    julianday(pc.next_due_date) - julianday('now') AS days_remaining
                FROM ph_calibrations pc
                INNER JOIN (
                    SELECT probe_id, MAX(timestamp) AS latest
                    FROM ph_calibrations
                    GROUP BY probe_id
                ) lc ON lc.probe_id = pc.probe_id AND lc.latest = pc.timestamp
                ORDER BY pc.probe_id
            """).fetchall()
        result = []
        for r in rows:
            d = dict(r)
            days = d.get("days_remaining") or 0
            if days < 0:
                d["status"] = "overdue"
            elif days <= 7:
                d["status"] = "due_soon"
            else:
                d["status"] = "ok"
            result.append(d)
        return result
