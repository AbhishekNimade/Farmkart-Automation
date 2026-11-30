import fs from 'fs';
import path from 'path';

const DEFAULT_TTL_MIN = 0; // 0 = persistent until packagingQty runs low, --refresh-cache, or Verify fails
const DEFAULT_CACHE_FILE = 'data/barcode_data.json';

let cache = {};
let writeQueue = Promise.resolve();

function getCacheFilePath() {
    const configured = process.env.BARCODE_CACHE_FILE || DEFAULT_CACHE_FILE;
    return path.isAbsolute(configured)
        ? configured
        : path.resolve(import.meta.dirname, configured);
}

export function getDefaultTtlMinutes() {
    const raw = process.env.BARCODE_CACHE_TTL_MIN;
    const parsed = raw !== undefined && raw !== '' ? Number(raw) : DEFAULT_TTL_MIN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function normalizeProductName(name) {
    return String(name || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

export function extractProductIdFromBarcode(barcode) {
    const raw = String(barcode || '').trim();
    const match = raw.match(/^(\d+)-/);
    return match ? match[1] : null;
}

/**
 * Load barcode_data.json into memory. Never throws; falls back to {} if missing or corrupt.
 */
export function loadCache() {
    const filePath = getCacheFilePath();
    try {
        if (!fs.existsSync(filePath)) {
            cache = {};
            return cache;
        }
        const raw = fs.readFileSync(filePath, 'utf8').trim();
        if (!raw) {
            cache = {};
            return cache;
        }
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            cache = parsed;
        } else {
            console.log('⚠️ Barcode cache file did not contain a JSON object. Using empty cache.');
            cache = {};
        }
    } catch (err) {
        console.log(`⚠️ Failed to load/parse barcode cache (${err.message}). Using empty cache.`);
        cache = {};
    }
    return cache;
}

/**
 * Atomically persist the in-memory cache via write queue (temp file + rename).
 */
export function saveCache() {
    const snapshot = JSON.stringify(cache, null, 2) + '\n';
    const filePath = getCacheFilePath();

    writeQueue = writeQueue.then(async () => {
        const dir = path.dirname(filePath);
        await fs.promises.mkdir(dir, { recursive: true });
        const tmpPath = path.join(
            dir,
            `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
        );
        await fs.promises.writeFile(tmpPath, snapshot, 'utf8');
        await fs.promises.rename(tmpPath, filePath);
    }).catch((err) => {
        console.log(`⚠️ Failed to save barcode cache: ${err.message}`);
    });

    return writeQueue;
}

/**
 * Look up a cache entry by normalized productName, with optional productId fallback.
 */
export function getEntry(productName, productId = null) {
    try {
        const key = normalizeProductName(productName);
        if (key && Object.prototype.hasOwnProperty.call(cache, key)) {
            return cache[key];
        }
        if (productId !== null && productId !== undefined && String(productId).trim() !== '') {
            const targetId = String(productId).trim();
            for (const entry of Object.values(cache)) {
                if (entry && entry.productId !== null && entry.productId !== undefined && String(entry.productId).trim() === targetId) {
                    return entry;
                }
            }
        }
    } catch (err) {
        console.log(`⚠️ Cache getEntry error: ${err.message}`);
    }
    return null;
}

/**
 * Merge partialData into an entry keyed by normalized productName and persist.
 */
export async function upsertEntry(productName, partialData = {}) {
    try {
        const key = normalizeProductName(productName);
        if (!key) return null;

        const existing = cache[key] || {
            productName: String(productName).trim(),
            productId: null,
            barcode: '',
            packagingQty: 0,
            warehouses: [],
            lastStockCheckAt: null,
            lastBarcodeAt: null,
            updatedAt: null,
            hits: 0,
        };

        const merged = {
            ...existing,
            ...partialData,
            productName: partialData.productName || existing.productName || String(productName).trim(),
            updatedAt: new Date().toISOString(),
        };

        if (!merged.productId && merged.barcode) {
            merged.productId = extractProductIdFromBarcode(merged.barcode);
        }

        if (merged.hits === undefined || merged.hits === null) {
            merged.hits = existing.hits || 0;
        }

        cache[key] = merged;
        await saveCache();
        return merged;
    } catch (err) {
        console.log(`⚠️ Cache upsertEntry error: ${err.message}`);
        return null;
    }
}

/**
 * Record a stock transfer event inside the product's cache entry (keeps last 10 transfers).
 */
export async function recordTransfer(productName, transferDetails = {}) {
    try {
        const key = normalizeProductName(productName);
        if (!key) return null;

        const existing = cache[key] || {
            productName: String(productName).trim(),
            productId: null,
            barcode: '',
            packagingQty: 0,
            warehouses: [],
            lastStockCheckAt: null,
            lastBarcodeAt: null,
            updatedAt: null,
            hits: 0,
        };

        const entryRecord = {
            orderId: transferDetails.orderId || null,
            fromWarehouse: transferDetails.fromWarehouse || null,
            toWarehouse: transferDetails.toWarehouse || 'Packaging',
            requestedQty: Number(transferDetails.requestedQty) || 0,
            transferredQty: Number(transferDetails.transferredQty) || 0,
            beforePackagingQty: Number(transferDetails.beforePackagingQty) || 0,
            afterPackagingQty: transferDetails.afterPackagingQty !== undefined
                ? Number(transferDetails.afterPackagingQty)
                : null,
            timestamp: new Date().toISOString(),
        };

        const history = Array.isArray(existing.transferHistory) ? [...existing.transferHistory] : [];
        history.push(entryRecord);
        if (history.length > 10) history.shift();

        return await upsertEntry(productName, {
            lastTransfer: entryRecord,
            transferHistory: history,
        });
    } catch (err) {
        console.log(`⚠️ Cache recordTransfer error: ${err.message}`);
        return null;
    }
}

/**
 * Remove a product entry from the cache and persist.
 */
export async function invalidate(productName) {
    try {
        const key = normalizeProductName(productName);
        if (key && Object.prototype.hasOwnProperty.call(cache, key)) {
            delete cache[key];
            await saveCache();
            return true;
        }
    } catch (err) {
        console.log(`⚠️ Cache invalidate error: ${err.message}`);
    }
    return false;
}

/**
 * Decrement cached packagingQty (never below 0) after an invoice is generated.
 */
export async function decrementPackaging(productName, qty) {
    try {
        const key = normalizeProductName(productName);
        if (!key || !Object.prototype.hasOwnProperty.call(cache, key)) return null;

        const delta = Number(qty) || 0;
        if (delta <= 0) return cache[key];

        const entry = cache[key];
        const currentPkg = Number(entry.packagingQty) || 0;
        entry.packagingQty = Math.max(0, currentPkg - delta);

        if (Array.isArray(entry.warehouses)) {
            entry.warehouses = entry.warehouses.map((w) => {
                if (w && typeof w.name === 'string' && w.name.toLowerCase().includes('packaging')) {
                    return { ...w, qty: Math.max(0, (Number(w.qty) || 0) - delta) };
                }
                return w;
            });
        }

        entry.updatedAt = new Date().toISOString();
        await saveCache();
        return entry;
    } catch (err) {
        console.log(`⚠️ Cache decrementPackaging error: ${err.message}`);
        return null;
    }
}

/**
 * Check whether an entry's lastStockCheckAt is fresh.
 * When ttlMinutes is 0 (default), entries stay fresh indefinitely until stock runs low or invalidated.
 */
export function isFresh(entry, ttlMinutes = getDefaultTtlMinutes()) {
    try {
        if (!entry || !entry.lastStockCheckAt) return false;
        const checkedAt = Date.parse(entry.lastStockCheckAt);
        if (Number.isNaN(checkedAt)) return false;

        const ttl = ttlMinutes !== undefined && ttlMinutes !== null
            ? Number(ttlMinutes)
            : getDefaultTtlMinutes();
        if (!Number.isFinite(ttl) || ttl <= 0) return true;

        return (Date.now() - checkedAt) <= ttl * 60 * 1000;
    } catch (err) {
        return false;
    }
}
