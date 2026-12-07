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
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  return auth;
}

/**
 * Fetch rows from the sheet starting at `startRow` (1-based).
 * Returns array of: { sheetRow, orderId }
 * Only includes rows where Col B = "AI" and Col C = pure digits.
 */
export async function fetchPrintableOrders(startRow = 1) {
  const auth     = getAuth();
  const sheets   = google.sheets({ version: 'v4', auth });
  const range    = `'${SHEET_NAME}'!A${startRow}:D`;

  console.log(`📋 Reading sheet from row ${startRow}…`);

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range,
  });

  const rows = res.data.values || [];
  const printable = [];

  rows.forEach((row, idx) => {
    const sheetRow = startRow + idx;
    const colB     = (row[1] || '').trim();   // Invoice status
    const colC     = (row[2] || '').trim();   // Order ID

    // Must be "AI" status and pure numeric order ID
    if (colB === 'AI' && /^\d+$/.test(colC)) {
      printable.push({ sheetRow, orderId: colC, customerName: (row[3] || '').trim() });
    }
  });

  console.log(`✅ Found ${printable.length} printable orders (Col B = "AI").`);
  return printable;
}
