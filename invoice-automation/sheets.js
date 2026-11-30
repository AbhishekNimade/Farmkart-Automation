import { google } from 'googleapis';
import path from 'path';

// Use the shared Service Account using dynamic directory mapping to survive Web Dashboard execution contexts
const SERVICE_ACCOUNT_FILE = path.join(import.meta.dirname, '../order-booking-automation/config/google-service-account.json');

const SPREADSHEET_ID = '1QTI__gAR-JVIHQtZRmL1LH_OmHHBDwfRB3aN4V7XCE4'; // Delivery_Tracker

const auth = new google.auth.GoogleAuth({
    keyFile: SERVICE_ACCOUNT_FILE,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

const sheets = google.sheets({ version: 'v4', auth });

/**
 * Fetch data specifically from "Delivery_Tracker" tab
 * We want records where Col B is Empty and Col C (Order ID) is purely numbers.
 * @param {number} [startRow=2] - 1-based sheet row to start reading from
 */
export async function fetchFilterAndExportDeliveries(startRow = 2) {
    try {
        const effectiveStart = Number.isFinite(startRow) && startRow > 1 ? startRow : 2;
        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: SPREADSHEET_ID,
            range: `'Delivery_Tracker'!A${effectiveStart}:C`,
        });

        const rows = response.data.values;
        if (!rows || rows.length === 0) {
            console.log('No data found in Delivery_Tracker sheet.');
            return [];
        }

        const validOrders = [];

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const colB = row[1] ? row[1].trim() : '';
            const colC = row[2] ? row[2].trim() : '';

            // Condition 1: Col B must be empty (ignore "AI" and "Yes")
            if (colB !== '') {
                continue; // Skip already invoiced / processed items
            }

            // Condition 2: Col C must be a pure number
            if (/^\d+$/.test(colC)) {
                validOrders.push({
                    sheetRow: effectiveStart + i, // Store the exact 1-based row number for later updates
                    orderId: colC
                });
            }
        }

        return validOrders;

    } catch (error) {
        console.error('The API returned an error:', error);
        throw error;
    }
}

/**
 * Find the latest row in Delivery_Tracker matching a given Order ID in Col C.
 * Prefers a row where Col B is still blank.
 * @param {string|number} orderId
 * @returns {Promise<{sheetRow: number, colB: string}|null>}
 */
export async function findRowByOrderId(orderId) {
    const target = String(orderId || '').trim();
    if (!target) return null;

    try {
        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: SPREADSHEET_ID,
            range: `'Delivery_Tracker'!B:C`,
        });
        const rows = response.data.values || [];
        let fallbackMatch = null;

        // Scan bottom-up so the latest entry in the sheet is matched first
        for (let i = rows.length - 1; i >= 1; i--) {
            const colB = rows[i][0] ? rows[i][0].trim() : '';
            const colC = rows[i][1] ? rows[i][1].trim() : '';
            if (colC === target) {
                if (colB === '') {
                    return { sheetRow: i + 1, colB };
                }
                if (!fallbackMatch) {
                    fallbackMatch = { sheetRow: i + 1, colB };
                }
            }
        }
        return fallbackMatch;
    } catch (error) {
        console.error(`❌ Error searching Sheet for Order ID ${target}:`, error.message);
        return null;
    }
}

/**
 * Update Col B for a specific row to "AI" (with retries)
 * @param {number} sheetRow - The absolute row number in the sheet
 * @param {string|number|null} [orderId=null] - Optional order ID for logging
 */
export async function updateInvoiceStatus(sheetRow, orderId = null) {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await sheets.spreadsheets.values.update({
                spreadsheetId: SPREADSHEET_ID,
                range: `'Delivery_Tracker'!B${sheetRow}`,
                valueInputOption: 'USER_ENTERED',
                requestBody: {
                    values: [['AI']],
                },
            });
            console.log(`✅ Sheet updated for Row ${sheetRow}${orderId ? ` (Order ${orderId})` : ''}: Col B set to "AI".`);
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

/**
 * Fallback backward compatibility export if ever needed
 */
export async function fetchDeliveredOrders() {
    return [];
}
