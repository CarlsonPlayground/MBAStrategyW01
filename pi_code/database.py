"""
SQLite database layer for the master Pi.

Schema:
  readings  — every sensor reading received from all three nodes
  settings  — key/value store for dashboard-editable config
  events    — pump events, alerts, system log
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
                    synced      INTEGER DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS idx_readings_bucket_time
                    ON readings(bucket_id, timestamp);

                CREATE INDEX IF NOT EXISTS idx_readings_synced
                    ON readings(synced) WHERE synced = 0;

                CREATE TABLE IF NOT EXISTS settings (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS events (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp   TEXT NOT NULL,
                    event_type  TEXT NOT NULL,
                    bucket_id   TEXT,
                    description TEXT
                );
            """)
        logger.info(f"Database ready at {self._path}")

    # ------------------------------------------------------------------
    # Readings
    # ------------------------------------------------------------------

    def insert_reading(self, reading: dict):
        with self._conn() as conn:
            conn.execute(
                """INSERT INTO readings
                   (timestamp, bucket_id, node_name, sensor_type, value, unit, raw, error)
                   VALUES (:timestamp, :bucket_id, :node_name, :sensor_type, :value, :unit, :raw, :error)""",
                {
                    "timestamp":   reading.get("timestamp", datetime.now(timezone.utc).isoformat()),
                    "bucket_id":   reading["bucket_id"],
                    "node_name":   reading.get("node_name"),
                    "sensor_type": reading["sensor_type"],
                    "value":       reading["value"],
                    "unit":        reading.get("unit"),
                    "raw":         reading.get("raw"),
                    "error":       reading.get("error"),
                },
            )

    def get_readings(
        self,
        bucket_id: Optional[str] = None,
        sensor_type: Optional[str] = None,
        hours: int = 24,
        limit: int = 1000,
    ) -> list[dict]:
        query = """
            SELECT * FROM readings
            WHERE datetime(timestamp) >= datetime('now', ? || ' hours')
        """
        params: list = [f"-{hours}"]
        if bucket_id:
            query += " AND bucket_id = ?"
            params.append(bucket_id)
        if sensor_type:
            query += " AND sensor_type = ?"
            params.append(sensor_type)
        query += " ORDER BY timestamp DESC LIMIT ?"
        params.append(limit)

        with self._conn() as conn:
            rows = conn.execute(query, params).fetchall()
        return [dict(r) for r in rows]

    def get_latest_per_sensor(self, bucket_id: Optional[str] = None) -> list[dict]:
        """Get the single most recent reading for each (bucket, sensor_type) pair."""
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
                "SELECT * FROM readings WHERE synced = 0 ORDER BY id LIMIT ?", (limit,)
            ).fetchall()
        return [dict(r) for r in rows]

    def mark_synced(self, ids: list[int]):
        if not ids:
            return
        placeholders = ",".join("?" * len(ids))
        with self._conn() as conn:
            conn.execute(f"UPDATE readings SET synced=1 WHERE id IN ({placeholders})", ids)

    # ------------------------------------------------------------------
    # Settings
    # ------------------------------------------------------------------

    def get_setting(self, key: str, default=None):
        with self._conn() as conn:
            row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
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

    # ------------------------------------------------------------------
    # Events
    # ------------------------------------------------------------------

    def log_event(self, event_type: str, description: str, bucket_id: Optional[str] = None):
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO events (timestamp, event_type, bucket_id, description) VALUES (?,?,?,?)",
                (datetime.now(timezone.utc).isoformat(), event_type, bucket_id, description),
            )

    def get_events(self, limit: int = 100) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM events ORDER BY timestamp DESC LIMIT ?", (limit,)
            ).fetchall()
        return [dict(r) for r in rows]
