// print-automation/index.js
// ============================================================
//  ISOLATED print automation — does NOT import or modify any
//  other module (invoice-automation, booking, ofd, cancel).
// ============================================================

import { chromium } from 'playwright';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import minimist from 'minimist';
import { fetchPrintableOrders, markOrderAsYes } from './sheets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../order-booking-automation/.env') });

// ── CLI args ────────────────────────────────────────────────
const argv = minimist(process.argv.slice(2), {
  boolean: ['auto'],
  string : ['startRow', 'limit', 'copies'],
});

const AUTO_MODE  = argv.auto;
const START_ROW  = parseInt(argv.startRow || '1', 10);
const LIMIT      = argv.limit ? parseInt(argv.limit, 10) : Infinity;
const COPIES     = Math.max(1, parseInt(argv.copies || '2', 10));

// ── Config ───────────────────────────────────────────────────
const BASE_URL       = 'https://kart.farm:8443/Farmkart';
const INVOICE_URL    = (orderId) => `${BASE_URL}/invoice_new.jsp?orderid=${orderId}`;
const LOGIN_URL      = `${BASE_URL}/index.jsp`;
const LOGOUT_URL     = `${BASE_URL}/index.jsp?status=logout`;

// ── Helpers ──────────────────────────────────────────────────
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ── Login / Session (matches invoice-automation flow) ────────
async function ensureLogin(page, forceFresh = false) {
  if (forceFresh) {
    console.log('🚪 Forcing fresh session via logout URL...');
    await page.goto(LOGOUT_URL, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await sleep(1000);
    console.log('🔐 Opening Farmkart login page...');
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
  }

  const loginCount = await page.locator('input[name="username"]').count().catch(() => 0);
  if (loginCount > 0) {
    console.log('⌨️ Filling login credentials...');
    await page.fill('input[name="username"]', process.env.FARMKART_USERNAME || '9171663972');
    await page.fill('input[name="password"]', process.env.FARMKART_PASSWORD || '9171663972');
    await sleep(400);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null),
      page.click('button:has-text("Login")'),
    ]);
    await sleep(800);
    console.log('✅ Logged in successfully.');
  } else {
    console.log('✅ Already logged in (or session is active).');
  }
}

// ── Print a single order via Chrome --kiosk-printing ──────────
async function printOrder(page, orderId, customerName, copies = 2) {
  try {
    const url = INVOICE_URL(orderId);
    console.log(`\n🖨️  Printing Order ${orderId} (${customerName || ''}) — ${copies} copies`);
    console.log(`   → Opening: ${url}`);

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // If redirected to login or login form is shown, log in and re-open invoice
    const hasLoginInput = await page.locator('input[name="username"]').count().catch(() => 0);
    if (hasLoginInput > 0 || page.url().includes('index.jsp')) {
      console.log('⚠️ Session expired or login required. Re-authenticating...');
      await ensureLogin(page, false);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }

    // Wait for invoice content to fully render
    await page.waitForSelector('table, .invoice-container, body', { timeout: 15000 });
    await sleep(1000);

    // Scroll down and click "Print Invoice" for each copy (kiosk-printing skips dialog)
    const printBtn = page.locator(
      'button:has-text("Print Invoice"), input[type="button"][value*="Print"], input[type="submit"][value*="Print"], a:has-text("Print Invoice")'
    ).first();

    const hasBtn = (await printBtn.count()) > 0;
    if (hasBtn) {
      await printBtn.scrollIntoViewIfNeeded();
      await sleep(300);
    } else {
      console.log('⚠️ "Print Invoice" button not found — will use window.print() directly...');
    }

    for (let copy = 1; copy <= copies; copy++) {
      console.log(`🖨️  Sending Copy ${copy}/${copies} for Order ${orderId}...`);
      if (hasBtn) {
        await printBtn.click();
      } else {
        await page.evaluate(() => window.print());
      }
      // Allow print job to spool to OS printer queue before next copy
      await sleep(1500);
    }

    console.log(`✅ PRINTED Order ${orderId} (${copies} copies) successfully.`);
    return { success: true };

  } catch (err) {
    console.error(`❌ Failed to print Order ${orderId}: ${err.message}`);
    return { success: false, error: err.message };
  }
}

// ── Main ─────────────────────────────────────────────────────
async function main() {
  console.log('═══════════════════════════════════════════');
  console.log('  🖨️  Farmkart — Invoice Print Automation  ');
  console.log('═══════════════════════════════════════════');
  console.log(`  Start Row : ${START_ROW}`);
  console.log(`  Limit     : ${LIMIT === Infinity ? 'all' : LIMIT}`);
  console.log(`  Copies    : ${COPIES} per order`);
  console.log(`  Sheet     : Col B "AI" -> "Yes" after print (stops at blank)`);
  console.log(`  Mode      : Chrome --kiosk-printing (direct printer)`);
  console.log('═══════════════════════════════════════════\n');

  // 1. Fetch printable orders from sheet
  let orders;
  try {
    orders = await fetchPrintableOrders(START_ROW);
  } catch (err) {
    console.error(`❌ Failed to read Google Sheet: ${err.message}`);
    process.exit(1);
  }

  if (orders.length === 0) {
    console.log('ℹ️  No orders with Col B = "AI" found starting from row ' + START_ROW + '.');
    console.log('   Nothing to print. Exiting.');
    process.exit(0);
  }

  // Apply limit
  if (LIMIT < orders.length) {
    console.log(`⚠️  Limiting to first ${LIMIT} orders (of ${orders.length} found).`);
    orders = orders.slice(0, LIMIT);
  }

  console.log(`\n📦 Will print ${orders.length} invoices:\n`);
  orders.forEach((o, i) => {
    console.log(`  ${i + 1}. Order ${o.orderId} (Row ${o.sheetRow}) — ${o.customerName || 'N/A'}`);
  });
  console.log('');

  // 2. Launch browser with --kiosk-printing
  const browser = await chromium.launch({
    headless: false,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--kiosk-printing',
    ],
  });

  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
  });

  const page = await context.newPage();

  // 3. Fresh login (same flow as invoice-automation)
  await ensureLogin(page, true);

  // 4. Print each order
  let printed = 0, failed = 0;

  for (const order of orders) {
    const result = await printOrder(page, order.orderId, order.customerName, COPIES);

    if (result.success) {
      printed++;
      await markOrderAsYes(order.sheetRow, order.orderId);
    } else {
      failed++;
    }

    // Small pause between orders
    await sleep(800);
  }

  // Wait briefly so the last print job finishes spooling before closing
  await sleep(2000);
  await browser.close();

  // 5. Summary
  console.log('\n════════════════════════════════');
  console.log('  📊 Print Run Summary          ');
  console.log('════════════════════════════════');
  console.log(`  ✅ Printed  : ${printed}`);
  console.log(`  ❌ Failed   : ${failed}`);
  console.log('════════════════════════════════\n');
}

main().catch(err => {
  console.error('❌ Fatal error:', err);
  process.exit(1);
});
