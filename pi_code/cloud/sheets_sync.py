"""
Google Sheets Sync via Apps Script webhook.

No service account or API keys needed.
The user deploys a Google Apps Script as a web app (see google_apps_script/Code.gs)
and pastes the URL into config.yaml → master.sheets_webhook_url.

Readings are batched and POSTed as JSON.
"""
import logging
import threading
import time
from typing import Optional
import requests

logger = logging.getLogger(__name__)

BATCH_SIZE   = 50   # rows per HTTP request
RETRY_DELAY  = 30   # seconds between failed sync retries


class SheetsSyncer:
    def __init__(self, webhook_url: str, db):
        self._url = webhook_url.strip() if webhook_url else ""
        self._db = db
        self._enabled = bool(self._url)
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()

        if not self._enabled:
            logger.info("Google Sheets sync disabled (no webhook URL configured)")

    def start(self):
        if not self._enabled:
            return
        self._thread = threading.Thread(target=self._loop, daemon=True, name="sheets-sync")
        self._thread.start()
        logger.info("Google Sheets sync thread started")

    def stop(self):
        self._stop.set()

    def _loop(self):
        while not self._stop.is_set():
            try:
                self._sync_batch()
            except Exception as e:
                logger.error(f"Sheets sync error: {e}")
            self._stop.wait(RETRY_DELAY)

    def _sync_batch(self):
        rows = self._db.get_unsynced_readings(limit=BATCH_SIZE)
        if not rows:
            return

        payload = {"rows": rows}
        resp = requests.post(self._url, json=payload, timeout=20)
        if resp.status_code == 200:
            ids = [r["id"] for r in rows]
            self._db.mark_synced(ids)
            logger.info(f"Synced {len(rows)} rows to Google Sheets")
        else:
            logger.warning(f"Sheets webhook returned {resp.status_code}: {resp.text[:200]}")

    def sync_now(self):
        """Force an immediate sync (called on demand)."""
        if not self._enabled:
            return {"status": "disabled", "message": "No Sheets webhook URL configured"}
        try:
            self._sync_batch()
            return {"status": "ok"}
        except Exception as e:
            return {"status": "error", "message": str(e)}
