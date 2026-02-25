/**
 * Backyard Bucket Trial — Google Apps Script
 *
 * HOW TO USE:
 * 1. Open your Google Sheet
 * 2. Extensions → Apps Script
 * 3. Paste this entire file into Code.gs, replacing any existing code
 * 4. Click Save (disk icon)
 * 5. Click Deploy → New deployment
 *    - Type: Web app
 *    - Execute as: Me
 *    - Who has access: Anyone  ← important!
 * 6. Click Deploy, copy the web app URL
 * 7. Paste that URL into the Settings page on your dashboard
 *
 * The script automatically creates one sheet tab per sensor type.
 * Columns: Timestamp | Bucket | Node Name | Value | Unit
 */

const SPREADSHEET_ID = SpreadsheetApp.getActiveSpreadsheet().getId();

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    const rows = body.rows || [];

    if (rows.length === 0) {
      return jsonResponse({ status: "ok", message: "No rows" });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const written = appendRows(ss, rows);
    return jsonResponse({ status: "ok", written });

  } catch (err) {
    return jsonResponse({ status: "error", message: err.toString() });
  }
}

function doGet(e) {
  // Allows a quick health check from the browser
  return jsonResponse({ status: "ok", message: "Bucket Trial Sheets webhook is running" });
}

function appendRows(ss, rows) {
  // Group rows by sensor_type so we write to the right sheet tab
  const grouped = {};
  rows.forEach(r => {
    const key = (r.sensor_type || "unknown").replace(/[^a-zA-Z0-9_\-]/g, "_");
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(r);
  });

  let total = 0;
  Object.entries(grouped).forEach(([sensorType, sensorRows]) => {
    const sheet = getOrCreateSheet(ss, sensorType);
    const dataRows = sensorRows.map(r => [
      r.timestamp  || new Date().toISOString(),
      r.bucket_id  || "",
      r.node_name  || "",
      r.value      !== undefined ? r.value : "",
      r.unit       || "",
      r.error      || "",
    ]);
    if (dataRows.length > 0) {
      sheet.getRange(sheet.getLastRow() + 1, 1, dataRows.length, 6).setValues(dataRows);
      total += dataRows.length;
    }
  });
  return total;
}

function getOrCreateSheet(ss, name) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    // Add header row
    sheet.getRange(1, 1, 1, 6).setValues([[
      "Timestamp", "Bucket", "Node", "Value", "Unit", "Error"
    ]]);
    sheet.getRange(1, 1, 1, 6)
      .setFontWeight("bold")
      .setBackground("#1c4a1c")
      .setFontColor("#ffffff");
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 200);
    sheet.setColumnWidth(2, 100);
    sheet.setColumnWidth(3, 140);
  }
  return sheet;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
