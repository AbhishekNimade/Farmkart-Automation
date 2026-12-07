import dotenv from 'dotenv';
import path from 'path';
import readline from 'readline';
dotenv.config({ path: path.join(import.meta.dirname, '../order-booking-automation/.env') });
import { chromium } from 'playwright';
import { fetchFilterAndExportDeliveries, findRowByOrderId, updateInvoiceStatus } from './sheets.js';
import { clickAndHighlight, injectVisualCursor } from '../shared-utils/visual-click.js';
// Utility to sleep
const wait = (ms) => new Promise(res => setTimeout(res, ms));
import { analyzePage, attemptSelfHealing } from '../shared-utils/ai-utils.js';
import fs from 'fs';
import {
    loadCache,
    getEntry,
    upsertEntry,
    recordTransfer,
    invalidate,
    decrementPackaging,
    isFresh,
    normalizeProductName,
    extractProductIdFromBarcode,
    getDefaultTtlMinutes
} from './barcodeCache.js';


// Smart Click Helper: Tries multiple strategies to find and click an element
const smartClick = async (tab, selector, text = "") => {
    console.log(`🎯 Attempting smart click for: ${text || selector}`);
    const locators = [
        tab.locator(selector).filter({ visible: true }).first(),
        ...(text ? [tab.locator(`text="${text}"`).filter({ visible: true }).first()] : []),
        tab.locator(`button:has-text("${text}")`).filter({ visible: true }).first(),
        tab.locator(`a:has-text("${text}")`).filter({ visible: true }).first()
    ];

    for (const loc of locators) {
        if (await loc.count() > 0) {
            await loc.scrollIntoViewIfNeeded().catch(() => null);
            await clickAndHighlight(tab, loc).catch(() => loc.click());
            return true;
        }
    }
    console.log(`⚠️ Smart click failed for: ${text || selector}`);
    return false;
};

// Action Memory Helper: Records successful actions to learn for the future
const recordAction = async (goal, selector, text) => {
    try {
        const memoryPath = path.join(path.dirname(import.meta.filename || '.'), 'action_memory.json');
        let memory = { history: [] };
        if (fs.existsSync(memoryPath)) {
            memory = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
        }
        memory.history.push({ goal, selector, text, timestamp: new Date().toISOString() });
        // Keep only last 50 actions
        if (memory.history.length > 50) memory.history.shift();
        fs.writeFileSync(memoryPath, JSON.stringify(memory, null, 2));
    } catch (e) { console.error("⚠️ Memory error:", e.message); }
};

(async () => {
    console.log("=========================================");
    console.log("🌱 Farmkart Invoice Automation");

    // Process CLI arguments 
    const args = process.argv.slice(2);
    let startRowIdx = -1;
    let limit = 0;
    const noCache = args.includes('--no-cache');
    const refreshCache = args.includes('--refresh-cache');
    let cacheTtlOverride = null;
    const ttlArgIdx = args.indexOf('--cache-ttl');
    if (ttlArgIdx !== -1 && args[ttlArgIdx + 1]) {
        const parsedTtl = Number(args[ttlArgIdx + 1]);
        if (Number.isFinite(parsedTtl) && parsedTtl > 0) {
            cacheTtlOverride = parsedTtl;
        }
    }
    const activeTtlMin = cacheTtlOverride ?? getDefaultTtlMinutes();

    if (!noCache) {
        loadCache();
        const ttlDesc = activeTtlMin > 0 ? `${activeTtlMin} min` : 'no-expiry';
        console.log(`🗄️ Barcode cache loaded (TTL: ${ttlDesc}${refreshCache ? ', --refresh-cache active' : ''}).`);
    } else {
        console.log("🚫 Barcode cache disabled (--no-cache).");
    }

    let cacheHits = 0;
    let liveChecks = 0;

    // Support "--auto" flag for UI Triggered sessions
    if (args.includes('--auto')) {
        const rowArgIdx = args.indexOf('--startRow');
        if (rowArgIdx !== -1 && args[rowArgIdx + 1]) {
            startRowIdx = parseInt(args[rowArgIdx + 1], 10);
        }
        const limitArgIdx = args.indexOf('--limit');
        if (limitArgIdx !== -1 && args[limitArgIdx + 1]) {
            limit = parseInt(args[limitArgIdx + 1], 10);
        }
    }

    if (startRowIdx !== -1) {
        console.log(`👉 Starting from Sheet Row: ${startRowIdx}`);
    } else {
        console.log("👉 Manual execution mode (Prompting for Order URL)");
    }
    console.log("=========================================\n");

    let ordersToProcess = [];

    if (startRowIdx !== -1) {
        console.log("📡 Fetching data from Google Sheets...");
        try {
            // Modified `fetchFilterAndExportDeliveries` specifically for Invoice
            const data = await fetchFilterAndExportDeliveries(startRowIdx);
            if (!data || data.length === 0) {
                console.log("⚠️ No valid orders found in the Sheet to Invoice.");
                return;
            }

            // In mapping returned, ensure your sheets.js matches `orderId` to Col C
            ordersToProcess = data.filter(r => r.sheetRow >= startRowIdx);

            // Apply limit to total rows CHECKED, not just processed
            if (limit > 0) {
                ordersToProcess = ordersToProcess.slice(0, limit);
            }

            console.log(`🚀 Checking ${ordersToProcess.length} row(s) starting from ${startRowIdx}.\n`);
        } catch (error) {
            console.error("❌ Error reading Google Sheet:", error.message);
            return;
        }
    } else {
        ordersToProcess = [{ orderId: null, sheetRow: null }];
    }

    // Initialize Playwright 
    const browser = await chromium.launch({ headless: false });
    const context = await browser.newContext();

    // Global listener: Automatically inject visual cursor into ANY new page or tab that opens
    context.on('page', async (newPage) => {
        await injectVisualCursor(newPage).catch(() => null);
    });

    const page = await context.newPage();
    await injectVisualCursor(page);

    let lastPageDialog = { message: '', at: 0 };
    page.on('dialog', async dialog => {
        const msg = dialog.message();
        lastPageDialog = { message: msg, at: Date.now() };
        console.log(`💬 Page Alert/Dialog popup: "${msg}"`);
        await dialog.accept().catch(() => null);
    });

    // Helper: poll a <select> until AJAX populates > 1 option
    const waitForDropdownOptions = async (selectLoc, maxWaitMs = 4000, minOptions = 2) => {
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
            try {
                if (await selectLoc.count() > 0) {
                    const count = await selectLoc.locator('option').count();
                    if (count >= minOptions) {
                        await wait(120); // brief settle for chained JS handlers
                        return true;
                    }
                }
            } catch (_) { }
            await wait(150);
        }
        return false;
    };

    const waitForModalHidden = async (tab, maxWaitMs = 2500) => {
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
            const visibleCount = await tab.evaluate(() => {
                const modals = Array.from(document.querySelectorAll('.modal.show, .modal.in, .modal'));
                const anyModalVisible = modals.some(m => {
                    const style = window.getComputedStyle(m);
                    return style.display !== 'none' && style.visibility !== 'hidden' && m.offsetParent !== null;
                });
                const anyBackdrop = Array.from(document.querySelectorAll('.modal-backdrop')).some(b => {
                    const style = window.getComputedStyle(b);
                    return style.display !== 'none' && style.visibility !== 'hidden';
                });
                return anyModalVisible || anyBackdrop ? 1 : 0;
            }).catch(() => 0);
            if (visibleCount === 0) return true;
            await wait(150);
        }
        return false;
    };

    let isLoggedIn = false;

    // Extracted Login Flow for Session Resiliency
    const ensureLogin = async () => {
        if (isLoggedIn) {
            // Detect mid-run session timeout without wasting a round-trip
            const loginVisible = await page.locator('input[name="username"]').count().catch(() => 0);
            if (loginVisible === 0) return;
            console.log("⚠️ Session expired mid-run. Re-authenticating...");
            isLoggedIn = false;
        }

        console.log("🚪 Forcing fresh session by hitting logout URL first...");
        await page.goto("https://kart.farm:8443/Farmkart/index.jsp?status=logout", { waitUntil: "domcontentloaded" });
        await wait(1000);

        console.log("🔐 Checking login status...");
        await page.goto("https://kart.farm:8443/Farmkart/index.jsp", { waitUntil: "domcontentloaded" });

        const isLoginPage = await page.locator('input[name="username"]').count();
        if (isLoginPage > 0) {
            console.log("⌨️ Filling login credentials...");
            await page.fill('input[name="username"]', process.env.FARMKART_USERNAME);
            await page.fill('input[name="password"]', process.env.FARMKART_PASSWORD);
            await wait(400);
            await Promise.all([
                page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null),
                clickAndHighlight(page, 'button:has-text("Login")')
            ]);
            console.log("✅ Logged in successfully.");
            await recordAction("login", 'button:has-text("Login")', "Login");
        } else {
            console.log("✅ Already logged in (or session is still active).");
        }
        isLoggedIn = true;
    };

    await ensureLogin();

    // Lazy-open inventoryTab only when a live check is actually needed
    let inventoryTab = null;
    const ensureInventoryTab = async (directUrl = null) => {
        if (!inventoryTab || inventoryTab.isClosed()) {
            console.log("🗂️ Opening Inventory Tab for live check...");
            inventoryTab = await context.newPage();
            await injectVisualCursor(inventoryTab);

            inventoryTab.on('dialog', async dialog => {
                console.log(`💬 Inventory Alert/Dialog popup: "${dialog.message()}"`);
                await dialog.accept().catch(() => null);
            });
        }
        await inventoryTab.bringToFront();
        if (directUrl) {
            await inventoryTab.goto(directUrl, { waitUntil: "domcontentloaded" });
        } else {
            await inventoryTab.goto("https://kart.farm:8443/Farmkart/inventoryList.jsp", { waitUntil: "domcontentloaded" });
            await inventoryTab.locator('input[type="search"], .dataTables_filter input, input[placeholder*="Search" i], input[aria-controls]').first()
                .waitFor({ state: 'visible', timeout: 8000 }).catch(() => null);
        }
        return inventoryTab;
    };

    // Function to handle automated stock transfer from other warehouses to Packaging
    const performStockTransfer = async (tab, requiredQty, transferQty, productName, sourceWarehouseName = null) => {
        console.log(`🚀 Initiating Stock Transfer for "${productName}" (Transfer Qty: ${transferQty}, Source: ${sourceWarehouseName || 'auto'})...`);

        // Click "Product Transfer" button found on History/Inventory page
        const transferBtnSelector = 'button.btn-warning:has-text("Product Transfer"), a:has-text("Product Transfer")';
        
        const transferBtnLoc = tab.locator(transferBtnSelector).filter({ visible: true }).first();
        if (await transferBtnLoc.count() > 0) {
            await transferBtnLoc.scrollIntoViewIfNeeded().catch(() => null);
            await Promise.all([
                tab.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null),
                transferBtnLoc.click({ timeout: 5000 }).catch(() => transferBtnLoc.click({ force: true }))
            ]);
        } else {
            const fallbackLoc = tab.locator(transferBtnSelector).first();
            if (await fallbackLoc.count() > 0) {
                 await Promise.all([
                    tab.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null),
                    fallbackLoc.click({ force: true })
                 ]);
            } else {
                console.log("❌ 'Product Transfer' button not found.");
                throw new Error("TRANSFER_BUTTON_NOT_FOUND");
            }
        }

        // Ensure form is actually rendered
        await tab.waitForSelector('select#fromWareHouse, select[name="fromWarehouse"], select#toWareHouse', { state: 'visible', timeout: 10000 }).catch(() => null);

        console.log("📝 Filling Transfer Request form sequentially...");

        // 1. Expiry & Batch
        const expirySelect = tab.locator('select#expiry, select[name="expiryDate"], select[id*="expiry"]').first();
        const batchSelect = tab.locator('select#batchno, select[name="batchNo"], select[id*="batchNo"]').first();
        const fromWHSelect = tab.locator('select#fromWareHouse, select[name="fromWarehouse"]').first();
        const fromShelfSelect = tab.locator('select#fromShelfCode, select[name="fromShelfCode"]').first();
        const toWHSelect = tab.locator('select#toWareHouse, select[name="toWarehouse"]').first();
        const toShelfSelect = tab.locator('select#toShelfCode, select[name="toShelfCode"]').first();
        const qtySelect = tab.locator('select#qty, select[name="qty"], select[name="strQty"]').first();

        if (await expirySelect.count() > 0 && await expirySelect.isVisible()) {
            console.log("👆 Selecting Expiry...");
            await waitForDropdownOptions(expirySelect, 3000);
            await expirySelect.selectOption({ index: 1 }).catch(() => null);
            await waitForDropdownOptions(batchSelect, 3500);
        } else {
            console.log("⏭️ Expiry dropdown not found or visible. Skipping...");
        }

        if (await batchSelect.count() > 0 && await batchSelect.isVisible()) {
            console.log("👆 Selecting Batch No...");
            await batchSelect.selectOption({ index: 1 }).catch(() => null);
            await waitForDropdownOptions(fromWHSelect, 3500);
        } else {
            console.log("⏭️ Batch No dropdown not found or visible. Skipping...");
        }

        // 2. From Warehouse
        // **IMPORTANT:** Updated lowercase naming mismatch: user's HTML is "fromWareHouse"
        if (await fromWHSelect.count() > 0 && await fromWHSelect.isVisible()) {
            console.log("👆 Selecting From Warehouse...");
            if (sourceWarehouseName) {
                const sourceValue = await fromWHSelect.evaluate((sel, name) => {
                    const opt = Array.from(sel.options).find(o => o.text.toLowerCase().includes(name.toLowerCase()));
                    return opt ? opt.value : null;
                }, sourceWarehouseName);
                if (sourceValue) {
                    console.log(`👆 Selected From Warehouse: ${sourceWarehouseName} (${sourceValue})`);
                    await fromWHSelect.selectOption(sourceValue);
                } else {
                    console.log(`⚠️ Source Warehouse '${sourceWarehouseName}' not found in dropdown. Selecting first available...`);
                    await fromWHSelect.selectOption({ index: 1 }); // Fallback
                }
            } else {
                await fromWHSelect.selectOption({ index: 1 }); // Usually Superstore
            }
            await waitForDropdownOptions(fromShelfSelect, 3500);
        }

        // 3. From ShelfCode
        if (await fromShelfSelect.count() > 0 && await fromShelfSelect.isVisible()) {
            console.log("👆 Selecting From Shelf Code...");
            await fromShelfSelect.selectOption({ index: 1 }).catch(() => null);
            await waitForDropdownOptions(toWHSelect, 3500);
        }

        // 4. To Warehouse (Packaging)
        if (await toWHSelect.count() > 0 && await toWHSelect.isVisible()) {
            console.log("👆 Selecting To Warehouse (Packaging)...");
            const packagingValue = await toWHSelect.evaluate(sel => {
                const opt = Array.from(sel.options).find(o => o.text.toLowerCase().includes('packaging'));
                return opt ? opt.value : null;
            });

            if (packagingValue) {
                await toWHSelect.selectOption(packagingValue);
            } else {
                console.log("⚠️ Packaging not found in dropdown. Selecting first available...");
                await toWHSelect.selectOption({ index: 1 }); // Fallback
            }
            await waitForDropdownOptions(toShelfSelect, 3500);
        }

        // 5. To ShelfCode
        if (await toShelfSelect.count() > 0 && await toShelfSelect.isVisible()) {
            console.log("👆 Selecting To Shelf Code...");
            await toShelfSelect.selectOption({ index: 1 }).catch(() => null);
            await waitForDropdownOptions(qtySelect, 3500);
        }

        // 6. Qty — pick exact transferQty or closest available numeric option <= transferQty
        let actualTransferredQty = transferQty;
        if (await qtySelect.count() > 0 && await qtySelect.isVisible()) {
            console.log(`👆 Selecting Transfer Qty: ${transferQty}...`);
            const chosen = await qtySelect.evaluate((sel, target) => {
                const opts = Array.from(sel.options).map((o, idx) => ({
                    idx,
                    value: o.value,
                    text: (o.text || '').trim(),
                    num: parseInt((o.text || o.value || '').trim(), 10)
                })).filter(o => o.idx > 0 || (Number.isFinite(o.num) && o.num > 0));

                const exact = opts.find(o => o.num === target || o.text === String(target));
                if (exact) return { value: exact.value, qty: exact.num || target, exact: true };

                const numericOpts = opts.filter(o => Number.isFinite(o.num) && o.num > 0);
                if (numericOpts.length > 0) {
                    const leq = numericOpts.filter(o => o.num <= target).sort((a, b) => b.num - a.num);
                    const best = leq[0] || numericOpts.sort((a, b) => b.num - a.num)[0];
                    return { value: best.value, qty: best.num, exact: false };
                }
                return null;
            }, transferQty);

            if (chosen && chosen.value !== undefined) {
                await qtySelect.selectOption(chosen.value).catch(() => null);
                actualTransferredQty = chosen.qty;
                if (!chosen.exact) {
                    console.log(`⚠️ Exact Qty ${transferQty} not in batch dropdown; selected closest max available: ${actualTransferredQty}`);
                }
            } else {
                console.log("⚠️ Could not parse numeric Qty options. Selecting index 1 fallback...");
                await qtySelect.selectOption({ index: 1 }).catch(() => null);
            }
            await wait(250);
        } else {
            const qtyInput = tab.locator('input#qty, input[name="qty"], input[name="strQty"]').first();
            if (await qtyInput.count() > 0) {
                console.log(`⌨️ Filling Transfer Qty input: ${transferQty}...`);
                await qtyInput.fill(String(transferQty));
                await wait(250);
            }
        }

        console.log("👆 Clicking 'Add Request'...");
        const addRequestBtnSelector = 'button:has-text("Add Request"), .btn-success:has-text("Add Request")';
        const addRequestBtn = tab.locator(addRequestBtnSelector).first();

        // Make navigation wait safer/optional in case it doesn't navigate
        try {
            await Promise.all([
                tab.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8000 }),
                clickAndHighlight(tab, addRequestBtnSelector)
            ]);
        } catch (e) {
            console.log("⚠️ Navigation timeout after Add Request. Checking if we are still on the form...");
            if (await addRequestBtn.count() > 0 && await addRequestBtn.isVisible()) {
                console.log("⚠️ 'Add Request' button still visible. Trying direct click...");
                await addRequestBtn.click().catch(() => null);
                await wait(1200);
            }
        }

        console.log("✅ Transfer Request Added. Now seeking approval...");
        // Expecting productTransferReport.jsp
        const actionBtnSelector = 'a[data-target="#ActionModel"], a.btn-primary:has-text("Action"), button:has-text("Action")';
        const actionBtnLoc = tab.locator(actionBtnSelector).first();

        await actionBtnLoc.waitFor({ state: 'visible', timeout: 8000 }).catch(() => null);

        if (await actionBtnLoc.count() > 0) {
            console.log("↔️ Scrolling table to ensure 'Action' button is visible...");
            // Farmkart often uses DataTables with a wrapper for horizontal scrolling: '.dataTables_scrollBody' or '.table-responsive'
            await tab.evaluate(() => {
                const scrollWrappers = document.querySelectorAll('.dataTables_scrollBody, .table-responsive, table');
                scrollWrappers.forEach(w => w.scrollLeft = w.scrollWidth);
            }).catch(() => null);
            await wait(300);

            // First, try to extract batch number directly from the onclick attribute BEFORE clicking
            const onclickText = await actionBtnLoc.getAttribute('onclick').catch(() => "");
            let batchToScan = "";
            let onclickMatch = onclickText ? onclickText.match(/setModalData\([^,]+,\s*['"]([^'"]+)['"]/) : null;
            if (onclickMatch && onclickMatch[1]) {
                batchToScan = onclickMatch[1].trim();
                console.log(`🔍 Extracted Batch No from onclick: [${batchToScan}]`);
            }

            // Ensure the button is fully in view for Playwright's click logic
            await actionBtnLoc.scrollIntoViewIfNeeded().catch(() => null);
            console.log("👆 Clicking 'Action' button forcefully...");
            // Use force:true to avoid interception by floating headers or table wrappers
            await actionBtnLoc.click({ force: true }).catch(async () => {
                await tab.evaluate(btn => btn.click(), await actionBtnLoc.elementHandle());
            });
            await tab.locator('.modal-body, #ActionModel').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => null);

            if (!batchToScan) {
                // Extract Batch No from modal text as fallback
                const modalBodyText = await tab.innerText('.modal-body, #ActionModel').catch(() => "");
                
                // Account for the string without space format: "Batch No : 1189-1381-MACHINERYQty : 7"
                const qtyMatch = modalBodyText.match(/Batch No\s*:\s*(.+?)Qty/i);
                if (qtyMatch && qtyMatch[1]) {
                    batchToScan = qtyMatch[1].trim();
                } else {
                    const batchMatch = modalBodyText.match(/Batch No\s*:\s*([^\s]+)/);
                    batchToScan = batchMatch ? batchMatch[1].trim() : "";
                }
                console.log(`🔍 Extracted Batch No from Modal Text: [${batchToScan}]`);
            }

            console.log(`⌨️ Approving transfer by scanning Batch No: [${batchToScan}]`);
            // Fallback selectors for the scanning input in the modal
            const scanInputSelectors = [
                'input[id*="barcode"]',
                'input[name*="barcode"]',
                'input[placeholder*="Scan Barcode"]',
                '.modal-body input[type="text"]'
            ];

            let inputFound = false;
            for (const sel of scanInputSelectors) {
                const input = tab.locator(sel).first();
                if (await input.count() > 0 && await input.isVisible()) {
                    await input.fill(batchToScan);
                    await input.press('Enter');
                    inputFound = true;
                    break;
                }
            }

            if (!inputFound) {
                console.log("⚠️ Could not find barcode input in approval modal. Trying generic focus...");
                await tab.keyboard.type(batchToScan);
                await tab.keyboard.press('Enter');
            }

            await wait(600);

            const approveBtnSelector = 'button:has-text("Approve"), .btn-success:has-text("Approve")';
            await Promise.all([
                tab.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => null),
                clickAndHighlight(tab, approveBtnSelector)
            ]);
            console.log(`✅ Transfer approved and completed (${actualTransferredQty} qty).`);
        } else {
            console.log("⚠️ Action button not found on Report page. Manual approval might be needed.");
        }
        return actualTransferredQty;
    };

    let processed = 0;

    for (const o of ordersToProcess) {
        // Skip logic for already invoiced orders (Check outside retry loop to avoid duplicates/hangs)
        if (o.invoiceStatus === 'AI' || o.invoiceStatus === 'Yes') {
            console.log(`\n⏭️ Skipping Row ${o.sheetRow} (Order ${o.orderId}): Already marked as "${o.invoiceStatus}" in Google Sheets.`);
            continue;
        }

        let retryCount = 0;
        const maxRetries = 1;

        while (retryCount <= maxRetries) {
        try {
            let orderId = o.orderId;

            // Manual prompt fallback
            if (!orderId) {
                const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
                orderId = await new Promise(resolve => {
                    rl.question("Please enter the Order ID (e.g. 211432): ", ans => resolve(ans.trim()));
                });
                rl.close();
            }

            console.log(`\n-----------------------------------------`);
            console.log(`📦 Processing Order ID: ${orderId} ${o.sheetRow ? `(Row ${o.sheetRow})` : ''}`);
            await ensureLogin();

            await page.bringToFront();
            const targetURL = `https://kart.farm:8443/Farmkart/orderdetails.jsp?orderid=${orderId}`;
            await page.goto(targetURL, { waitUntil: "domcontentloaded" });
            console.log(`✅ Loaded order details for Order ID ${orderId}`);

            // ==========================================
            // PRE-PHASE: CHECK ORDER STATUS BUTTON
            // ==========================================
            const processBtnSelector = 'a[onclick*="setNewOrderStatus(\'Order Processing\')"], a:has-text("Update Order status to Order Processing")';
            const processBtn = page.locator(processBtnSelector).first();

            if (await processBtn.count() > 0) {
                console.log("👆 Found 'Update Order status' button. Clicking it...");
                await page.bringToFront();

                // Click the initial button to trigger the modal
                await clickAndHighlight(page, processBtnSelector);

                // Wait for the custom modal to appear
                console.log("👆 Waiting for custom 'Confirm' modal to become visible...");
                const confirmBtnSelector = 'button.btn-admin_submit, button:has-text("Confirm")';

                // Use a locator that finds the visible button explicitly
                const confirmBtn = page.locator(confirmBtnSelector).filter({ visible: true }).first();

                try {
                    // Optimized: Reduced wait time and used direct click for the confirm button
                    // The modal is already triggered, we just need to hit 'Confirm' quickly
                    await confirmBtn.waitFor({ state: 'visible', timeout: 800 });
                    console.log("✅ Modal 'Confirm' button visible. Clicking...");

                    // Trigger direct click instead of slow clickAndHighlight for this specific modal action
                    await confirmBtn.click();
                    
                    // Reduced wait, just enough for the request to fire
                    await wait(500);
                    await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => null);

                    console.log("✅ Confirmed order processing via modal.");
                } catch (e) {
                    console.log("⚠️ Fast confirmation failed or timed out. Attempting fallback...");
                    await confirmBtn.click({ force: true }).catch(() => null);
                    await page.waitForLoadState("domcontentloaded", { timeout: 2000 }).catch(() => null);
                }

                await wait(2000);
            } else {
                console.log("⏭️ Bypassing 'Update Order status': Button not found. This order might already be in 'Processing' or a later state.");
            }

            console.log("👆 Clicking 'Generate New Invoice'...");
            await page.bringToFront();
            const invoiceLinkSelector = 'a[href*="invoice_new.jsp"], a[href*="addtoexpiry.jsp"], a:has-text("Generate New Invoice")';
            const invoiceLinkLoc = page.locator(invoiceLinkSelector).first();

            if (await invoiceLinkLoc.count() > 0) {
                await Promise.all([
                    page.waitForNavigation({ waitUntil: "domcontentloaded" }).catch(() => null),
                    clickAndHighlight(page, invoiceLinkSelector)
                ]);
            } else {
                // If the specific link isn't found, try to jump to the URL directly as fallback
                console.log("⚠️ Could not find 'Generate New Invoice' button. Attempting direct URL jump...");
                await page.goto(`https://kart.farm:8443/Farmkart/invoice_new.jsp?orderid=${orderId}`, { waitUntil: "domcontentloaded" });
            }

            console.log("✅ Entered New Invoice ('Add Product Expiry') page.");
            await wait(2000);

            // ==========================================
            // PHASE 1: LOOP SETUP & PRODUCT EXTRACTION
            // ==========================================
            console.log("🔍 Extracting product IDs and names from form...");

            // Wait for the form to load on the new invoice page
            await page.waitForSelector('div[id^="productRow"], input[id^="productId_"]', { state: 'visible', timeout: 10000 }).catch(() => null);

            // Robust product counting: Check common ID patterns or count readonly inputs
            let productCount = 0;
            const idPatternLocs = page.locator('input[id^="productId_"]');
            const rowPatternLocs = page.locator('div[id^="productRow"]');
            
            if (await idPatternLocs.count() > 0) {
                productCount = await idPatternLocs.count();
            } else if (await rowPatternLocs.count() > 0) {
                productCount = await rowPatternLocs.count();
            } else {
                // Fallback: Check for any readonly input that might be a product name
                const readonlyInputs = page.locator('input[readonly].form-control');
                productCount = await readonlyInputs.count();
            }

            if (productCount === 0) {
                console.log("⚠️ No product containers found. Falling back to 1 to attempt manual detection.");
                productCount = 1;
            }

            console.log(`📦 Identified ${productCount} product(s) to process.`);

            const orderProducts = [];

            // Loop through each product
            for (let i = 1; i <= productCount; i++) {
                console.log(`\n-----------------------------------------`);
                console.log(`▶️ Processing Product ${i} of ${productCount}...`);
                console.log(`-----------------------------------------`);

                // Semantic Product Extraction: Try IDs first, then labels, then position
                const productName = await page.locator(`#productId_${i}`).inputValue().catch(async () => {
                   return await page.locator(`text="Farmkart Product"`).locator('..').locator('input').nth(i-1).inputValue().catch(async () => {
                       const inputs = page.locator('input[type="text"][readonly], input.form-control[readonly]');
                       if (await inputs.count() >= i) return await inputs.nth(i - 1).inputValue();
                       return "Unknown Product";
                   });
                });

                const productId = await page.evaluate((idx) => {
                    const candidates = [
                        document.querySelector(`input[type="hidden"][id*="product"][id*="${idx}"]`),
                        document.querySelector(`input[type="hidden"][name*="productId"][name*="${idx}"]`),
                        document.querySelector(`input[id="prodId_${idx}"]`),
                        document.querySelector(`input[name="prodId_${idx}"]`),
                    ].filter(Boolean);
                    for (const el of candidates) {
                        const val = (el.value || '').trim();
                        if (val && /^\d+$/.test(val)) return val;
                    }
                    const pEl = document.querySelector(`#productId_${idx}`);
                    if (pEl) {
                        const dataId = pEl.getAttribute('data-id') || pEl.getAttribute('data-product-id');
                        if (dataId && /^\d+$/.test(dataId.trim())) return dataId.trim();
                        const val = (pEl.value || '').trim();
                        if (val && /^\d+$/.test(val)) return val;
                    }
                    return null;
                }, i).catch(() => null);

                const netQtyStr = await page.locator(`#netQty_${i}`).inputValue().catch(async () => {
                    return await page.locator(`text="Net Qty"`).locator('..').locator('input').nth(i-1).inputValue().catch(async () => {
                       const textInputs = page.locator('input[type="text"]');
                       if (await textInputs.count() >= i * 2) return await textInputs.nth((i * 2) - 1).inputValue();
                       return "1.0";
                    });
                });
                const netQty = parseFloat(netQtyStr) || 1.0;

                orderProducts.push({ productName, productId, netQty });
                console.log(`📌 Found Product [${i}]: "${productName}"${productId ? ` (ID: ${productId})` : ''}, Net Qty: ${netQty}`);

                const findExactInventoryRow = async (tab, targetName) => {
                    const normalizedTarget = normalizeProductName(targetName);
                    const deadline = Date.now() + 5000;
                    while (Date.now() < deadline) {
                        try {
                            const rows = tab.locator('tbody tr');
                            const rowCount = await rows.count();
                            for (let rIdx = 0; rIdx < rowCount; rIdx++) {
                                const cells = await rows.nth(rIdx).locator('td').allInnerTexts().catch(() => []);
                                if (cells.some(c => normalizeProductName(c) === normalizedTarget)) {
                                    return { matched: true, rowIndex: rIdx };
                                }
                            }
                        } catch (_) { }
                        await wait(200);
                    }
                    const fallbackCells = await tab.locator('tbody tr').first().locator('td').allInnerTexts().catch(() => []);
                    console.log(`⚠️ Inventory search did not find exact match for "${targetName}" (first row cells: ${JSON.stringify(fallbackCells)}). Skipping cache write for safety.`);
                    return { matched: false, rowIndex: 0 };
                };

                const searchAndOpenHistory = async (tab, targetName) => {
                    console.log(`⌨️ Searching for "${targetName}" in Inventory...`);
                    const searchInputLoc = tab.locator('input[type="search"], .dataTables_filter input, input[placeholder*="Search" i], input[aria-controls]').first();
                    await searchInputLoc.waitFor({ state: 'visible', timeout: 10000 }).catch(() => null);
                    await searchInputLoc.clear().catch(() => null);
                    await searchInputLoc.fill(targetName);

                    console.log("👆 Clicking 'Search' button...");
                    const searchBtnSelector = 'button:has-text("Search"), input[type="submit"][value="Search"], .btn-search, i.fa-search';
                    await tab.locator(searchBtnSelector).first().click({ force: true }).catch(() => null);
                    await wait(600);

                    const { matched, rowIndex } = await findExactInventoryRow(tab, targetName);

                    console.log(`👆 Clicking 'History' on row ${rowIndex + 1}...`);
                    const targetRow = tab.locator('tbody tr').nth(rowIndex);
                    const historyBtn = targetRow.locator('td a:has-text("History"), td button:has-text("History")').first();

                    if (await historyBtn.count() > 0) {
                        await Promise.all([
                            tab.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => null),
                            historyBtn.click({ force: true })
                        ]);
                        console.log("✅ Navigation to History page initiated.");
                    } else {
                        console.log("⚠️ 'History' button not found in matched row. Attempting smart click fallback...");
                        await smartClick(tab, 'tbody tr td a:has-text("History"), tbody tr td button:has-text("History")', "History");
                    }

                    await tab.waitForSelector('button:has-text("Stock Location"), .btn-primary:has-text("Stock Location")', { state: 'visible', timeout: 10000 }).catch(() => null);
                    await wait(400);
                    return matched;
                };

                const closeStockModal = async (tab) => {
                    await tab.bringToFront().catch(() => null);
                    // Wait briefly so Bootstrap 3 fade-in transition finishes (prevents click being ignored mid-fade)
                    await wait(300);

                    const btnSelector = [
                        '.modal.in button:has-text("Cancel")',
                        '.modal.show button:has-text("Cancel")',
                        '.modal.in a:has-text("Cancel")',
                        '.modal.show a:has-text("Cancel")',
                        '.modal button:has-text("Cancel")',
                        '.modal a:has-text("Cancel")',
                        '.modal input[value*="Cancel" i]',
                        '.modal.in button[data-dismiss="modal"]',
                        '.modal.show button[data-dismiss="modal"]',
                        '.modal button.close',
                        'div.modal-footer button:has-text("Close")'
                    ].join(', ');

                    for (let attempt = 1; attempt <= 2; attempt++) {
                        const closeBtn = tab.locator(btnSelector).filter({ visible: true }).first();
                        if (await closeBtn.count() > 0) {
                            await closeBtn.scrollIntoViewIfNeeded().catch(() => null);
                            await closeBtn.click({ force: true, timeout: 2000 }).catch(() => null);
                        }
                        // Also trigger native DOM click + jQuery Bootstrap modal('hide') if available
                        await tab.evaluate(() => {
                            const visibleModals = Array.from(document.querySelectorAll('.modal')).filter(m => {
                                const s = window.getComputedStyle(m);
                                return s.display !== 'none' && s.visibility !== 'hidden';
                            });
                            for (const modal of visibleModals) {
                                const btns = modal.querySelectorAll('button, a, input[type="button"]');
                                for (const b of btns) {
                                    const txt = (b.innerText || b.value || '').trim().toLowerCase();
                                    if (txt === 'cancel' || txt === 'close' || b.getAttribute('data-dismiss') === 'modal' || b.classList.contains('close')) {
                                        b.click();
                                        break;
                                    }
                                }
                            }
                            if (window.jQuery) {
                                try { window.jQuery('.modal').modal('hide'); } catch (_) { }
                            }
                        }).catch(() => null);

                        if (await waitForModalHidden(tab, 1500)) {
                            return true;
                        }
                        await tab.keyboard.press('Escape').catch(() => null);
                    }

                    // Final hard cleanup if Bootstrap animation/backdrop still stuck
                    await tab.evaluate(() => {
                        document.querySelectorAll('.modal').forEach(m => {
                            m.style.display = 'none';
                            m.classList.remove('in', 'show');
                            m.setAttribute('aria-hidden', 'true');
                        });
                        document.querySelectorAll('.modal-backdrop').forEach(b => b.remove());
                        document.body.classList.remove('modal-open');
                        document.body.style.paddingRight = '';
                    }).catch(() => null);
                    await wait(150);
                    return true;
                };

                const extractAllPrintBarcodes = async (tab) => {
                    const printLinks = tab.locator('tbody tr td a:has-text("PRINT HERE")');
                    const count = await printLinks.count();
                    const candidates = [];
                    const seen = new Set();

                    for (let idx = 0; idx < count; idx++) {
                        const link = printLinks.nth(idx);
                        const href = await link.getAttribute('href').catch(() => "") || "";
                        const onclick = await link.getAttribute('onclick').catch(() => "") || "";
                        const combined = `${href} ${onclick}`;
                        const urlMatch = combined.match(/barcode=\*?([^'"*&\s)]+)\*?/i);
                        if (urlMatch && urlMatch[1]) {
                            const clean = decodeURIComponent(urlMatch[1]).replace(/\*/g, '').trim();
                            if (clean.length >= 3 && !seen.has(clean)) {
                                seen.add(clean);
                                candidates.push(clean);
                            }
                        }
                    }
                    return candidates;
                };

                const openProductHistoryPage = async (targetName, knownProdId = null) => {
                    if (knownProdId) {
                        const directUrl = `https://kart.farm:8443/Farmkart/inventoryProductUpdate.jsp?productId=${encodeURIComponent(knownProdId)}`;
                        console.log(`⚡ Opening product history directly via ID ${knownProdId}...`);
                        const activeTab = await ensureInventoryTab(directUrl);
                        const stockBtn = activeTab.locator('button:has-text("Stock Location"), .btn-primary:has-text("Stock Location")').filter({ visible: true }).first();
                        const hasStockBtn = await stockBtn.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false);
                        if (hasStockBtn) {
                            return true;
                        }
                        console.log(`⚠️ Direct productId URL did not load Stock Location button. Falling back to inventory search...`);
                    }
                    const activeTab = await ensureInventoryTab();
                    return await searchAndOpenHistory(activeTab, targetName);
                };

                const runLivePhase2And3 = async ({ knownBarcode = null, knownProdId = null, forceRefreshBarcode = false, forceTransfer = false } = {}) => {
                    const derivedId = knownProdId || productId || extractProductIdFromBarcode(knownBarcode);
                    let isExactInventoryMatch = await openProductHistoryPage(productName, derivedId);

                    // ==========================================
                    // PHASE 2: STOCK VERIFICATION (PACKAGING)
                    // ==========================================
                    let stockSufficient = false;
                    let transferAttempts = 0;
                    const maxTransferAttempts = 3;
                    let pendingTransfer = null;
                    let forceTransferPending = forceTransfer;
                    let latestStockRows = [];

                    while (!stockSufficient) {
                        console.log("👆 Clicking 'Stock Location'...");
                        await inventoryTab.bringToFront();
                        await clickAndHighlight(inventoryTab, 'button:has-text("Stock Location"), a:has-text("Stock Location")');
                        console.log("🔍 Extracting all warehouse quantities from modal (waiting for AJAX)...");

                        const stockRows = await inventoryTab.evaluate(async () => {
                            const waitInternal = (ms) => new Promise(r => setTimeout(r, ms));
                            
                            let rows = [];
                            for (let attempt = 0; attempt < 24; attempt++) { // Wait up to 6 seconds (250ms poll)
                                const modal = document.querySelector('.modal-dialog, .modal-content, #StockLocationModel, .show.modal, .modal');
                                if (modal) {
                                    const tables = Array.from(modal.querySelectorAll('table'));
                                    const stockTable = tables.find(t => 
                                        t.innerText.toLowerCase().includes('packaging') || 
                                        t.innerText.toLowerCase().includes('warehouse') ||
                                        t.innerText.toLowerCase().includes('superstore')
                                    ) || tables[0];
                                    
                                    if (stockTable) {
                                        const trs = Array.from(stockTable.querySelectorAll('tr'));
                                        const dataRows = trs.filter(r => r.querySelectorAll('td').length >= 2);
                                        if (dataRows.length > 0) {
                                            const hasQty = dataRows.some(r => r.querySelectorAll('td')[1].innerText.trim().length > 0);
                                            if (hasQty) {
                                                rows = trs.map(r => {
                                                    const cells = Array.from(r.querySelectorAll('td, th'));
                                                    if (cells.length >= 2) {
                                                        const warehouse = cells[0].innerText.trim();
                                                        const qtyText = cells[1].innerText.trim();
                                                        const qty = qtyText.replace(/[^\d]/g, '') || "0";
                                                        if (warehouse.toLowerCase() === 'warehouse' || warehouse.toLowerCase() === 'location') return null;
                                                        return { warehouse, qty };
                                                    }
                                                    return null;
                                                }).filter(Boolean);
                                                break;
                                            }
                                        }
                                    }
                                }
                                await waitInternal(250);
                            }
                            return rows;
                        }).catch(async (err) => {
                            console.log(`⚠️ Flexible extraction failed: ${err.message}.`);
                            return [];
                        });

                        latestStockRows = stockRows || [];

                        if (latestStockRows.length > 0) {
                            console.log("📊 LIVE STOCK OVERVIEW (All Locations):");
                            latestStockRows.forEach(r => {
                                console.log(`   📍 ${r.warehouse}: ${r.qty}`);
                            });
                        } else {
                            console.log("⚠️ No stock data could be parsed from the popup table after waiting.");
                        }

                        // Find the "Packaging" row from our extracted data
                        const packagingRow = latestStockRows.find(r => r.warehouse.toLowerCase().includes('packaging'));
                        const packagingQty = packagingRow ? (parseInt(packagingRow.qty, 10) || 0) : 0;
                        const requiredQty = (parseFloat(netQty) || 1);

                        if (!noCache && isExactInventoryMatch && latestStockRows.length > 0) {
                            const warehouses = latestStockRows.map(r => ({
                                name: r.warehouse,
                                qty: parseInt(r.qty, 10) || 0
                            }));
                            await upsertEntry(productName, {
                                ...(productId ? { productId } : {}),
                                packagingQty,
                                warehouses,
                                lastStockCheckAt: new Date().toISOString()
                            }).catch(err => console.log(`⚠️ Cache stock save failed: ${err.message}`));
                            console.log(`💾 SAVED stock cache: "${productName}" packaging=${packagingQty}`);

                            if (pendingTransfer) {
                                await recordTransfer(productName, {
                                    ...pendingTransfer,
                                    afterPackagingQty: packagingQty,
                                }).catch(() => null);
                                console.log(`📝 SAVED transfer log: ${pendingTransfer.transferredQty} qty (${pendingTransfer.fromWarehouse} -> Packaging, new Packaging=${packagingQty})`);
                                pendingTransfer = null;
                            }
                        }

                        console.log("-----------------------------------------");
                        console.log(`📦 PACKAGING STATUS: ${packagingQty} available | ${requiredQty} required`);
                        console.log("-----------------------------------------");

                        if (packagingQty >= requiredQty && !forceTransferPending) {
                            console.log(`✅ Sufficient stock in Packaging (${packagingQty} >= ${requiredQty}).`);
                            stockSufficient = true;
                            
                            console.log("❌ Ensuring Stock Location popup is closed (Cancel)...");
                            await closeStockModal(inventoryTab);
                        } else {
                            if (transferAttempts >= maxTransferAttempts) {
                                console.log(`❌ Max transfer attempts (${maxTransferAttempts}) reached for "${productName}". Stopping loop to avoid infinite transfer.`);
                                await closeStockModal(inventoryTab);
                                throw new Error(`STOCK_TRANSFER_LIMIT_REACHED (${packagingQty}/${requiredQty})`);
                            }

                            const deficit = forceTransferPending
                                ? Math.max(1, Math.ceil(requiredQty))
                                : Math.max(1, Math.ceil(requiredQty - packagingQty));
                            if (forceTransferPending) {
                                console.log(`⚠️ Packaging batch verify failed despite ${packagingQty} shown. Forcing 50% fresh batch transfer from another warehouse...`);
                            } else {
                                console.log(`⚠️ INSUFFICIENT STOCK IN PACKAGING! Deficit: ${deficit} (${requiredQty} - ${packagingQty}).`);
                            }

                            console.log("❌ Closing Stock popup to perform transfer...");
                            await closeStockModal(inventoryTab);

                            // Identify source warehouse with enough stock (prefer single warehouse >= deficit, else max stock > 0)
                            const nonPkgSources = latestStockRows
                                .filter(r => !r.warehouse.toLowerCase().includes('packaging') && (parseInt(r.qty, 10) || 0) > 0)
                                .sort((a, b) => parseInt(b.qty, 10) - parseInt(a.qty, 10));

                            if (nonPkgSources.length === 0) {
                                console.log(`❌ Out of stock across ALL warehouses for "${productName}". Cannot transfer.`);
                                throw new Error(`OUT_OF_STOCK_ALL_WAREHOUSES (${productName})`);
                            }

                            const validSources = nonPkgSources.filter(r => parseInt(r.qty, 10) >= deficit);
                            const chosenSource = validSources.length > 0 ? validSources[0] : nonPkgSources[0];
                            const sourceWarehouseName = chosenSource.warehouse;
                            const sourceQty = parseInt(chosenSource.qty, 10) || 0;

                            // 50% transfer rule: transfer 50% of source warehouse stock (minimum = deficit, capped at sourceQty)
                            const fiftyPercentQty = Math.ceil(sourceQty * 0.5);
                            const plannedTransferQty = Math.min(sourceQty, Math.max(deficit, fiftyPercentQty));
                            console.log(`📦 50% Transfer Plan: source=${sourceWarehouseName} (${sourceQty}), deficit=${deficit}, 50%=${fiftyPercentQty} -> transferring ${plannedTransferQty}`);

                            transferAttempts++;
                            forceTransferPending = false;
                            const actualQty = await performStockTransfer(inventoryTab, requiredQty, plannedTransferQty, productName, sourceWarehouseName);

                            pendingTransfer = {
                                orderId,
                                fromWarehouse: sourceWarehouseName,
                                toWarehouse: 'Packaging',
                                requestedQty: plannedTransferQty,
                                transferredQty: actualQty || plannedTransferQty,
                                beforePackagingQty: packagingQty,
                            };

                            // Refresh history page after transfer to verify updated Packaging stock
                            console.log(`🔄 Refreshing history for "${productName}" to verify updated Packaging stock...`);
                            if (derivedId) {
                                isExactInventoryMatch = await openProductHistoryPage(productName, derivedId);
                            } else {
                                await inventoryTab.goto("https://kart.farm:8443/Farmkart/inventoryList.jsp", { waitUntil: "domcontentloaded" });
                                isExactInventoryMatch = await searchAndOpenHistory(inventoryTab, productName);
                            }
                            console.log("🔄 Looping back to re-verify stock quantity...");
                        }
                    }

                    const hasOtherWarehouseStock = latestStockRows.some(
                        r => !r.warehouse.toLowerCase().includes('packaging') && (parseInt(r.qty, 10) || 0) > 0
                    );

                    // Reuse valid cached barcode after stock check if no transfer happened and not forcing refresh
                    if (!forceRefreshBarcode && !refreshCache && !noCache && transferAttempts === 0 && knownBarcode && knownBarcode.length >= 3) {
                        console.log(`⚡ Reusing cached barcode after stock check: [${knownBarcode}]`);
                        return {
                            primaryBarcode: knownBarcode,
                            candidateBarcodes: [knownBarcode],
                            isExactInventoryMatch,
                            hasOtherWarehouseStock
                        };
                    }

                    // ==========================================
                    // PHASE 3: BARCODE EXTRACTION (FAST HREF + POPUP FALLBACK)
                    // ==========================================
                    console.log("🔍 Looking for 'PRINT HERE' for barcode extraction...");
                    await inventoryTab.bringToFront();
                    await inventoryTab.evaluate(() => window.scrollTo(0, 0));

                    const printBtnSelector = 'tbody tr td a:has-text("PRINT HERE")';
                    const firstPrintBtn = inventoryTab.locator(printBtnSelector).first();

                    if (await firstPrintBtn.count() === 0) {
                        console.log("❌ CRITICAL: Could not find any 'PRINT HERE' link. The process for this product will be bypassed.");
                        throw new Error("PRINT_BUTTON_MISSING");
                    }

                    // Fast strategy: extract ALL unique batch barcodes directly from href/onclick without 15s popup wait
                    let candidateBarcodes = await extractAllPrintBarcodes(inventoryTab);
                    let extractedBarcode = candidateBarcodes[0] || "";

                    if (!extractedBarcode) {
                        console.log("👆 No barcode in link attributes. Clicking 'PRINT HERE' and waiting for popup...");
                        let openedPopup = null;
                        try {
                            const [popup] = await Promise.all([
                                context.waitForEvent('page', { timeout: 10000 }),
                                firstPrintBtn.click({ force: true })
                            ]);
                            openedPopup = popup;

                            await popup.waitForLoadState("domcontentloaded");
                            const popupUrl = popup.url();
                            console.log(`🔗 Popup Opened: ${popupUrl}`);

                            const urlMatch = popupUrl.match(/barcode=\*?([^*&]+)\*?/);
                            if (urlMatch && urlMatch[1]) {
                                extractedBarcode = decodeURIComponent(urlMatch[1]).replace(/\*/g, '').trim();
                            } else {
                                const bodyText = await popup.innerText('body').catch(() => "");
                                const textMatch = bodyText.match(/\*?\s*([\d\w\s-]+)\s*\*?/);
                                if (textMatch && textMatch[1]) {
                                    extractedBarcode = textMatch[1].replace(/\*/g, '').trim();
                                }
                            }
                        } catch (err) {
                            console.log(`⚠️ Popup capture failed: ${err.message}. Checking existing pages...`);
                            const pages = context.pages();
                            for (const p of pages) {
                                if (p.url().includes("barcode") || p.url().includes("barcodePrinter")) {
                                    const popupUrl = p.url();
                                    const urlMatch = popupUrl.match(/barcode=\*?([^*&]+)\*?/);
                                    if (urlMatch && urlMatch[1]) {
                                        extractedBarcode = decodeURIComponent(urlMatch[1]).replace(/\*/g, '').trim();
                                    }
                                    await p.close().catch(() => null);
                                    break;
                                }
                            }
                        } finally {
                            if (openedPopup) {
                                await openedPopup.close().catch(() => null);
                            }
                        }
                        if (extractedBarcode && extractedBarcode.length >= 3) {
                            candidateBarcodes = [extractedBarcode];
                        }
                    } else {
                        console.log(`⚡ Instant barcode(s) from PRINT HERE href (${candidateBarcodes.length} unique): [${candidateBarcodes.join(', ')}]`);
                    }

                    if (!extractedBarcode || extractedBarcode.length < 3) {
                        console.log("❌ Could not extract a valid barcode (too short or missing).");
                        throw new Error("BARCODE_EXTRACTION_FAILED");
                    }

                    console.log(`🏷️ Clean Barcode successfully grabbed: [${extractedBarcode}]`);

                    if (!noCache && isExactInventoryMatch) {
                        await upsertEntry(productName, {
                            ...(productId ? { productId } : {}),
                            barcode: extractedBarcode,
                            lastBarcodeAt: new Date().toISOString()
                        }).catch(err => console.log(`⚠️ Cache barcode save failed: ${err.message}`));
                        console.log(`💾 SAVED barcode cache: "${productName}" barcode=${extractedBarcode}`);
                    }

                    return {
                        primaryBarcode: extractedBarcode,
                        candidateBarcodes,
                        isExactInventoryMatch,
                        hasOtherWarehouseStock
                    };
                };

                const runPhase4And5 = async (barcodeToUse, { failOnEmptyExpiry = false, expiryTimeoutMs = 12000 } = {}) => {
                    // ==========================================
                    // PHASE 4: VALIDATION & FORM ENTRY (FAST)
                    // ==========================================
                    console.log(`🔙 Filling barcode [${barcodeToUse}] on Invoice page for Product ${i}...`);
                    await page.bringToFront();

                    const barcodeSelectors = [
                        `#batchno_${i}_1`,
                        `input[name^="batchno_${i}"]`,
                        `input[placeholder*="Scan Barcode"]`,
                        `input[id*="batchno"]`
                    ];

                    let filledInput = null;
                    for (const selector of barcodeSelectors) {
                        const input = page.locator(selector).filter({ visible: true }).first();
                        if (await input.count() > 0) {
                            await input.scrollIntoViewIfNeeded().catch(() => null);
                            await input.click({ force: true }).catch(() => null);
                            await input.fill(barcodeToUse);
                            await input.evaluate(el => {
                                el.dispatchEvent(new Event('input', { bubbles: true }));
                                el.dispatchEvent(new Event('change', { bubbles: true }));
                                el.dispatchEvent(new Event('blur', { bubbles: true }));
                            }).catch(() => null);
                            filledInput = input;
                            break;
                        }
                    }

                    if (!filledInput) {
                        console.log("⚠️ Could not find barcode input with specific selectors. Trying visible text input fallback...");
                        const genericInput = page.locator('input[type="text"]:not([readonly])').filter({ visible: true }).nth(i - 1);
                        await genericInput.waitFor({ state: 'visible', timeout: 4000 }).catch(() => null);
                        await genericInput.click({ force: true }).catch(() => null);
                        await genericInput.fill(barcodeToUse);
                        await genericInput.evaluate(el => {
                            el.dispatchEvent(new Event('input', { bubbles: true }));
                            el.dispatchEvent(new Event('change', { bubbles: true }));
                        }).catch(() => null);
                        filledInput = genericInput;
                    }

                    // Verify the barcode actually stuck in the input box before clicking Verify
                    const currentVal = await filledInput.inputValue().catch(() => "");
                    if (currentVal.trim() !== barcodeToUse.trim()) {
                        console.log(`⚠️ Barcode input value mismatch ("${currentVal}" != "${barcodeToUse}"). Re-typing...`);
                        await filledInput.fill('').catch(() => null);
                        await filledInput.pressSequentially(barcodeToUse, { delay: 15 }).catch(() => null);
                    }
                    await wait(150);

                    // ==========================================
                    // PHASE 5: VERIFY, SELECT BATCH & MATCH QTY
                    // ==========================================
                    console.log(`👆 Clicking 'Verify' button for Product ${i}...`);
                    const verifyClickAt = Date.now();
                    const specificVerifyLoc = page.locator(`span[onclick*="verifyButton('${i}_1')"], span[onclick*="verifyButton('${i}_"], span#verify_${i}_1, button#verify_${i}_1`).filter({ visible: true });
                    
                    if (await specificVerifyLoc.count() > 0) {
                        await specificVerifyLoc.first().click();
                    } else {
                        console.log(`⚠️ Specific Verify button not found for product ${i}, attempting generic...`);
                        const genericVerifyBtns = page.locator('span.btn-warning:has-text("Verify"), button.btn-warning:has-text("Verify"), a.btn-warning:has-text("Verify")').filter({ visible: true });
                        if (await genericVerifyBtns.count() >= i) {
                            await genericVerifyBtns.nth(i - 1).click();
                        } else if (await genericVerifyBtns.count() > 0) {
                            await genericVerifyBtns.last().click();
                        } else {
                            console.log("❌ Could not find ANY visible Verify button!");
                            throw new Error("VERIFY_BUTTON_NOT_FOUND");
                        }
                    }

                    console.log("🕒 Waiting for AJAX content (Expiry, Shelf, Qty)...");
                    const expirySelectLoc = page.locator(`#expiry_${i}_1, select[name^="expiry_${i}"]`).filter({ visible: true }).first();
                    
                    // Fast 200ms polling + early error alert / cleared-input detection
                    let ajaxPopulated = false;
                    const pollDeadline = Date.now() + expiryTimeoutMs;
                    while (Date.now() < pollDeadline) {
                        if (await expirySelectLoc.count() > 0) {
                            const optCount = await expirySelectLoc.locator('option').count().catch(() => 0);
                            if (optCount > 1) {
                                ajaxPopulated = true;
                                break;
                            }
                        }
                        if (lastPageDialog.at >= verifyClickAt) {
                            throw new Error(`VERIFY_ALERT: ${lastPageDialog.message}`);
                        }
                        // If Farmkart's Verify JS cleared the barcode input, fail fast instead of waiting 12s
                        if (Date.now() - verifyClickAt > 1500) {
                            const afterVerifyVal = await filledInput.inputValue().catch(() => barcodeToUse);
                            if (!afterVerifyVal || afterVerifyVal.trim() === '') {
                                throw new Error("VERIFY_CLEARED_BARCODE_INPUT");
                            }
                        }
                        await wait(200);
                    }

                    if (!ajaxPopulated) {
                        if (failOnEmptyExpiry) {
                            throw new Error(`EXPIRY_DROPDOWN_TIMEOUT_${Math.round(expiryTimeoutMs / 1000)}S`);
                        }
                        throw new Error("VERIFY_FAILED_EXPIRY_NOT_POPULATED");
                    }

                    console.log("✅ AJAX populated the dropdowns successfully.");

                    const shelfCodeSelectLoc = page.locator(`#shelfCode_${i}_1, select[name^="shelfCode_${i}"]`).filter({ visible: true }).first();
                    const qtySelectLoc = page.locator(`select#qty_${i}_1, select[name^="qty_${i}"]`).filter({ visible: true }).first();
                    const qtyInputLoc = page.locator(`input#qty_${i}_1, input[name^="qty_${i}"], input[name="qty"], input[name="strQty"]`).filter({ visible: true }).first();

                    if (await expirySelectLoc.count() > 0) {
                        console.log(`👆 Selecting first available Expiry batch for Product ${i}...`);
                        await expirySelectLoc.selectOption({ index: 1 }, { timeout: 3000 }).catch(() => null);
                        await waitForDropdownOptions(shelfCodeSelectLoc, 3000);
                    }

                    if (await shelfCodeSelectLoc.count() > 0) {
                        console.log(`👆 Selecting first available Shelf Code for Product ${i}...`);
                        await shelfCodeSelectLoc.selectOption({ index: 1 }, { timeout: 3000 }).catch(() => null);
                        await waitForDropdownOptions(qtySelectLoc, 2500);
                    }

                    console.log(`⌨️ Matching Qty Dropdown to Net Qty (${netQty})...`);

                    if (await qtySelectLoc.count() > 0) {
                        const targetQtyStr = String(netQty);
                        const targetQtyIntStr = String(Math.floor(netQty));

                        const qtyOptions = await qtySelectLoc.evaluate(el =>
                            Array.from(el.options).map(o => ({
                                value: (o.value || '').trim(),
                                label: (o.textContent || '').trim()
                            }))
                        ).catch(() => []);

                        const matchedOpt = qtyOptions.find(o =>
                            o.label === targetQtyStr ||
                            o.label === targetQtyIntStr ||
                            o.value === targetQtyStr ||
                            o.value === targetQtyIntStr
                        );

                        if (matchedOpt) {
                            await qtySelectLoc.selectOption(matchedOpt.value, { timeout: 3000 });
                            console.log(`✅ Selected Qty Option: ${netQty}`);
                        } else {
                            const numericOpts = qtyOptions
                                .map(o => parseFloat(o.label || o.value))
                                .filter(n => !isNaN(n) && n > 0);
                            const maxAvail = numericOpts.length > 0 ? Math.max(...numericOpts) : 0;
                            console.log(`⚠️ Qty '${netQty}' not available in Dropdown (max available: ${maxAvail}).`);
                            if (failOnEmptyExpiry) {
                                throw new Error(`CACHED_QTY_UNAVAILABLE (required=${netQty}, maxAvailable=${maxAvail})`);
                            }
                            console.log(`⚠️ Picking first available Qty as fallback...`);
                            await qtySelectLoc.selectOption({ index: 1 }, { timeout: 3000 }).catch(() => null);
                        }
                    } else if (await qtyInputLoc.count() > 0) {
                        await qtyInputLoc.fill(String(netQty));
                        console.log(`✅ Filled Text Qty: ${netQty}`);
                    } else {
                        console.log("⚠️ Could not find any Qty Dropdown or Input to match.");
                    }
                };

                // Cache lookup before Phase 2
                let cleanBarcode = "";
                let candidateBarcodes = [];
                let usedCache = false;
                let knownCachedBarcode = null;
                let liveResult = null;

                if (noCache) {
                    console.log(`🔍 CACHE MISS/STALE -> live check (--no-cache) for "${productName}"`);
                    liveChecks++;
                    liveResult = await runLivePhase2And3({ forceRefreshBarcode: true });
                    cleanBarcode = liveResult.primaryBarcode;
                    candidateBarcodes = liveResult.candidateBarcodes;
                } else {
                    let cachedEntry = null;
                    try {
                        cachedEntry = getEntry(productName, productId);
                    } catch (cacheErr) {
                        console.log(`⚠️ Cache read error: ${cacheErr.message}. Falling back to live check.`);
                    }

                    const hasValidBarcode = cachedEntry && typeof cachedEntry.barcode === 'string' && cachedEntry.barcode.trim().length >= 3;
                    if (hasValidBarcode) {
                        knownCachedBarcode = cachedEntry.barcode.trim();
                    }
                    const knownCachedProdId = cachedEntry?.productId || extractProductIdFromBarcode(knownCachedBarcode);
                    const fresh = cachedEntry ? isFresh(cachedEntry, activeTtlMin) : false;
                    const cachedPkgQty = cachedEntry ? (Number(cachedEntry.packagingQty) || 0) : 0;
                    const enoughStock = cachedEntry && cachedPkgQty >= netQty;

                    if (cachedEntry && hasValidBarcode && !refreshCache && fresh && enoughStock) {
                        usedCache = true;
                        cleanBarcode = knownCachedBarcode;
                        candidateBarcodes = [cleanBarcode];
                        cacheHits++;
                        await upsertEntry(productName, {
                            hits: (Number(cachedEntry.hits) || 0) + 1
                        }).catch(() => null);
                        console.log(`⚡ CACHE HIT: ${productName} barcode=${cleanBarcode} packaging=${cachedPkgQty}`);
                    } else {
                        const reason = !cachedEntry || !hasValidBarcode
                            ? 'MISS'
                            : refreshCache
                                ? 'STALE (--refresh-cache)'
                                : !fresh
                                    ? 'STALE (TTL expired)'
                                    : `LOW STOCK (${cachedPkgQty} < ${netQty})`;
                        console.log(`🔍 CACHE MISS/STALE -> live check [${reason}] for "${productName}"`);
                        liveChecks++;
                        liveResult = await runLivePhase2And3({
                            knownBarcode: knownCachedBarcode,
                            knownProdId: knownCachedProdId,
                            forceRefreshBarcode: refreshCache || !hasValidBarcode
                        });
                        cleanBarcode = liveResult.primaryBarcode;
                        candidateBarcodes = liveResult.candidateBarcodes;
                    }
                }

                // Helper to try all candidate barcodes on the invoice form
                const tryCandidatesOnInvoice = async (candidates, exactMatchFlag) => {
                    let lastErr = null;
                    for (let idx = 0; idx < candidates.length && idx < 5; idx++) {
                        const candidate = candidates[idx];
                        const hasMore = idx < Math.min(candidates.length, 5) - 1;
                        try {
                            await runPhase4And5(candidate, {
                                failOnEmptyExpiry: true,
                                expiryTimeoutMs: hasMore ? 6000 : 9000
                            });
                            // Save the working barcode if it differs from the first candidate
                            if (!noCache && exactMatchFlag && idx > 0) {
                                await upsertEntry(productName, {
                                    ...(productId ? { productId } : {}),
                                    barcode: candidate,
                                    lastBarcodeAt: new Date().toISOString()
                                }).catch(() => null);
                                console.log(`💾 SAVED working batch barcode: "${productName}" barcode=${candidate}`);
                            }
                            return true;
                        } catch (err) {
                            lastErr = err;
                            console.log(`⚠️ Batch barcode [${candidate}] failed Verify (${err.message}).${hasMore ? ' Trying next batch barcode...' : ''}`);
                        }
                    }
                    throw lastErr || new Error("VERIFY_FAILED_ALL_CANDIDATES");
                };

                if (usedCache || (knownCachedBarcode && !refreshCache && !noCache)) {
                    try {
                        await runPhase4And5(cleanBarcode, { failOnEmptyExpiry: true, expiryTimeoutMs: 8000 });
                    } catch (cacheVerifyErr) {
                        console.log(`⚠️ Verify/Qty failed with cached data for "${productName}" (${cacheVerifyErr.message}).`);
                        console.log(`🗑️ CACHE INVALIDATED: "${productName}" -> falling back to full live check...`);
                        if (usedCache && cacheHits > 0) cacheHits--;
                        await invalidate(productName).catch(() => null);
                        liveChecks++;
                        liveResult = await runLivePhase2And3({ forceRefreshBarcode: true });
                        try {
                            await tryCandidatesOnInvoice(liveResult.candidateBarcodes, liveResult.isExactInventoryMatch);
                        } catch (liveCandidateErr) {
                            if (liveResult.hasOtherWarehouseStock) {
                                console.log(`⚠️ None of the existing Packaging batches verified (${liveCandidateErr.message}). Forcing 50% transfer from other warehouse...`);
                                const transferRes = await runLivePhase2And3({ forceRefreshBarcode: true, forceTransfer: true });
                                await tryCandidatesOnInvoice(transferRes.candidateBarcodes, transferRes.isExactInventoryMatch);
                            } else {
                                throw liveCandidateErr;
                            }
                        }
                    }
                } else {
                    try {
                        await tryCandidatesOnInvoice(candidateBarcodes, liveResult?.isExactInventoryMatch ?? false);
                    } catch (liveErr) {
                        if (liveResult?.hasOtherWarehouseStock) {
                            console.log(`⚠️ None of the existing Packaging batches verified (${liveErr.message}). Forcing 50% transfer from other warehouse...`);
                            const transferRes = await runLivePhase2And3({ forceRefreshBarcode: true, forceTransfer: true });
                            await tryCandidatesOnInvoice(transferRes.candidateBarcodes, transferRes.isExactInventoryMatch);
                        } else {
                            throw liveErr;
                        }
                    }
                }

                console.log(`✅ Product ${i} processing completed.`);
            } // END OF PRODUCT LOOP

            console.log(`✅ All ${productCount} product(s) processed for this invoice.`);

            console.log("👆 Clicking final 'Generate Invoice' button...");
            await page.bringToFront();
            const generateBtnSelector = 'button[type="submit"]:has-text("Generate Invoice"), button.btn-primary:has-text("Generate Invoice")';
            await Promise.all([
                page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 12000 }).catch(() => null),
                clickAndHighlight(page, generateBtnSelector)
            ]);

            console.log("✅ Invoice Generated Successfully!");
            await recordAction("generate_invoice", generateBtnSelector, "Generate Invoice");
            processed++;

            // UPDATE GOOGLE SHEET STATUS (also supports manual Order ID mode via lookup)
            let targetSheetRow = o.sheetRow;
            if (!targetSheetRow && orderId) {
                console.log(`🔍 Looking up Sheet Row for Order ID ${orderId} in Delivery_Tracker...`);
                const matchedRow = await findRowByOrderId(orderId);
                if (matchedRow) {
                    targetSheetRow = matchedRow.sheetRow;
                    console.log(`📌 Found Order ID ${orderId} at Row ${targetSheetRow} (Col B: "${matchedRow.colB}")`);
                }
            }

            if (targetSheetRow) {
                console.log(`📡 Updating Google Sheet status for Row ${targetSheetRow}...`);
                await updateInvoiceStatus(targetSheetRow, orderId);
            } else {
                console.log(`⚠️ Could not find Order ID ${orderId} in Delivery_Tracker Col C; Col B not updated.`);
            }

            if (!noCache) {
                for (const prod of orderProducts) {
                    await decrementPackaging(prod.productName, prod.netQty).catch(err =>
                        console.log(`⚠️ Cache decrementPackaging failed for "${prod.productName}": ${err.message}`)
                    );
                }
            }

            // Wait briefly before safely closing the invoice tab to prep for the next order
            await wait(2000);
            console.log("🧹 Closed Invoice tab for safety.");

        } catch (error) {
            console.error(`❌ AI Error Diagnostics for Order ${o.orderId}:`, error.message);
            
            if (retryCount < maxRetries) {
                console.log(`🤖 AI Recovery Attempt ${retryCount + 1}... Examining page for blockers.`);
                const loginNeeded = await page.locator('input[name="username"]').count().catch(() => 0);
                if (loginNeeded > 0) {
                    console.log("🔐 Session expired detected during error recovery. Re-logging in...");
                    isLoggedIn = false;
                    await ensureLogin().catch(() => null);
                    retryCount++;
                    continue;
                }
                const recovered = await attemptSelfHealing(page, "general_recovery");
                if (recovered) {
                    console.log("✅ AI healed the page! Retrying the process...");
                    retryCount++;
                    continue;
                }
            }
            
            console.error(`❌ Final failure for order ${o.orderId}. Moving to next.`);
            break; // Exit retry loop and move to next order
        }
        break; // Success! Exit retry loop
        }
    }

    const savedSeconds = cacheHits * 15;
    const approxTimeSaved = savedSeconds >= 60
        ? `${Math.floor(savedSeconds / 60)}m ${savedSeconds % 60}s`
        : `${savedSeconds}s`;
    console.log(`\nCache hits: ${cacheHits}, live checks: ${liveChecks}, approx time saved: ${approxTimeSaved}`);
    console.log("🎉 Invoice generation automation finished.");

    // Hold browser open if not auto
    if (startRowIdx === -1) {
        const rlFinal = readline.createInterface({ input: process.stdin, output: process.stdout });
        await new Promise(resolve => rlFinal.question("👉 Press ENTER to close browser...", resolve));
        rlFinal.close();
    } else if (processed > 0) {
        // Run from website (auto mode) and we actually did something - hold for 15 seconds to let the user see it
        console.log("⏱️ Holding browser open for 15 seconds to let you review...");
        await wait(15000);
    } else {
        console.log("⏭️ No orders were processed. Closing browser immediately.");
    }

    await browser.close();
    console.log("🧹 Browser closed.");
})();
