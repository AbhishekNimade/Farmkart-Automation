// print-automation/sheets.js
// Isolated Google Sheets helper for the Print Automation module.
// DOES NOT touch any other module's sheet logic.

import { google } from 'googleapis';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Same service account as invoice / order-booking modules
const SERVICE_ACCOUNT_FILE = path.join(
  __dirname,
  '../order-booking-automation/config/google-service-account.json'
);

// Same Delivery_Tracker spreadsheet used by invoice-automation
const SPREADSHEET_ID = '1QTI__gAR-JVIHQtZRmL1LH_OmHHBDwfRB3aN4V7XCE4';
const SHEET_NAME     = 'Delivery_Tracker';

// Column mapping (1-based):
//  A = SNO, B = Invoice Status, C = Order ID, D = Customer Name
const COL_STATUS   = 'B';  // "AI" means invoice generated
const COL_ORDER_ID = 'C';

function getAuth() {
  const auth = new google.auth.GoogleAuth({
    keyFile: SERVICE_ACCOUNT_FILE,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return auth;
}

/**
 * Fetch rows from the sheet starting at `startRow` (1-based).
 * Stops as soon as Col B is blank ("").
 * Returns array of: { sheetRow, orderId, customerName }
 * Only includes rows where Col B = "AI" and Col C = pure digits.
 */
export async function fetchPrintableOrders(startRow = 1) {
  const auth     = getAuth();
  const sheets   = google.sheets({ version: 'v4', auth });
  const range    = `'${SHEET_NAME}'!A${startRow}:D`;

  console.log(`📋 Reading sheet from row ${startRow} (until Col B is blank)…`);

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range,
  });

  const rows = res.data.values || [];
  const printable = [];

  for (let idx = 0; idx < rows.length; idx++) {
    const row      = rows[idx];
    const sheetRow = startRow + idx;
    const colB     = (row[1] || '').trim();   // Invoice status
    const colC     = (row[2] || '').trim();   // Order ID

    // Stop as soon as Col B is blank
    if (colB === '') {
      console.log(`🛑 Reached blank Col B at row ${sheetRow}. Stopping scan.`);
      break;
    }

    // Must be "AI" status and pure numeric order ID
    if (colB === 'AI' && /^\d+$/.test(colC)) {
      printable.push({ sheetRow, orderId: colC, customerName: (row[3] || '').trim() });
    }
  }

  console.log(`✅ Found ${printable.length} printable orders (Col B = "AI").`);
  return printable;
}

/**
 * Update Col B for a specific row from "AI" to "Yes" after printing (with 3 retries).
 */
export async function markOrderAsYes(sheetRow, orderId = null) {
  const auth   = getAuth();
  const sheets = google.sheets({ version: 'v4', auth });
  const range  = `'${SHEET_NAME}'!B${sheetRow}`;

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [['Yes']] },
      });
      console.log(`✅ Sheet updated for Row ${sheetRow}${orderId ? ` (Order ${orderId})` : ''}: Col B changed from "AI" to "Yes".`);
      return true;
    } catch (error) {
      console.error(`❌ Error updating Sheet for Row ${sheetRow} (attempt ${attempt}/${maxAttempts}):`, error.message);
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 1500));
      }
    }
  }
  return false;
}
