import { pool } from '../db.js';

const DEFAULT_USER_ID = '00000000-0000-0000-0000-000000000001';

/**
 * Receipt line-item categorization & automatic transaction splitting.
 *
 * Flow: the AI analyzer returns receipt items with a category per item (chosen from the
 * user's live category tree). This module normalizes those categories against the tree,
 * groups items by category and turns them into transaction splits, scaled so that the
 * splits always add up exactly to the bank transaction amount (receipt-level discounts,
 * rounding, deposit fees etc. are distributed proportionally).
 */

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Loads the user's active category tree in a compact form suited for AI prompts and
 * for normalizing AI answers.
 */
export async function loadCategoryTree(userId = DEFAULT_USER_ID, client = pool) {
  const res = await client.query(
    `SELECT id, parent_id AS "parentId", name, type
     FROM categories
     WHERE user_id = $1 AND (is_active = true OR is_active IS NULL)
     ORDER BY sort_order ASC, name ASC`,
    [userId]
  );

  const roots = [];
  const rootById = new Map();
  for (const r of res.rows) {
    if (!r.parentId) {
      const obj = { name: r.name, type: r.type, subs: [] };
      roots.push(obj);
      rootById.set(r.id, obj);
    }
  }
  for (const r of res.rows) {
    if (r.parentId && rootById.has(r.parentId)) {
      rootById.get(r.parentId).subs.push(r.name);
    }
  }

  const leafLookup = new Map(); // lowercase name -> canonical name to store on a split
  const subToParent = new Map(); // canonical sub name -> parent name
  for (const root of roots) {
    leafLookup.set(root.name.trim().toLowerCase(), root.name);
    for (const sub of root.subs) {
      leafLookup.set(sub.trim().toLowerCase(), sub);
      subToParent.set(sub, root.name);
    }
  }

  // Expense-relevant tree only (receipts are purchases)
  const expenseRoots = roots.filter((r) => r.type !== 'income');

  return { roots, expenseRoots, leafLookup, subToParent };
}

/**
 * Formats the category tree for the receipt analysis prompt.
 */
export function formatTreeForPrompt(tree) {
  const list = (tree?.expenseRoots?.length ? tree.expenseRoots : tree?.roots) || [];
  return list.map((r) => ({ category: r.name, subCategories: r.subs }));
}

/**
 * Resolves an AI-provided category (and optional parent) into a canonical category name
 * that exists in the user's tree. Returns null when nothing matches.
 */
export function resolveItemCategory(tree, category, parentCategory = null) {
  if (!tree) return category || null;
  const key = (category || '').trim().toLowerCase();
  if (key && tree.leafLookup.has(key)) return tree.leafLookup.get(key);

  // Tolerate "אב / תת" or "אב > תת" formats
  if (key && /[\/>|]/.test(key)) {
    const parts = key.split(/[\/>|]/).map((p) => p.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (tree.leafLookup.has(parts[i])) return tree.leafLookup.get(parts[i]);
    }
  }

  const pKey = (parentCategory || '').trim().toLowerCase();
  if (pKey && tree.leafLookup.has(pKey)) return tree.leafLookup.get(pKey);
  return null;
}

/**
 * Normalizes extracted receipt items: numeric fields, and categories resolved against the tree.
 * Items whose category can't be resolved fall back to `fallbackCategory`.
 */
export function normalizeReceiptItems(items, tree, fallbackCategory = null) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      const price = parseFloat(item?.price);
      if (!Number.isFinite(price)) return null;
      const isDiscount = price < 0;
      const resolved = resolveItemCategory(tree, item?.category, item?.parentCategory);
      return {
        ...item,
        name: item?.name || (isDiscount ? 'הנחה' : 'פריט ללא שם'),
        qty: parseFloat(item?.qty) || 1,
        price,
        // Discounts without a category are spread over the whole receipt during scaling
        category: resolved || (isDiscount ? null : fallbackCategory || item?.category || null),
        aiCategory: item?.category || null,
      };
    })
    .filter(Boolean);
}

/**
 * Groups items by category and scales them to the transaction amount.
 *
 * @param {Array} items - normalized items ({ name, price, category })
 * @param {number} targetAmount - absolute amount the splits must sum to
 * @param {string} fallbackCategory - used for uncategorized positive items
 * @returns {Array<{ category, amount, description }>} absolute amounts summing to targetAmount
 */
export function buildSplitsFromItems(items, targetAmount, fallbackCategory = 'אחר') {
  const target = round2(Math.abs(parseFloat(targetAmount) || 0));
  if (!Array.isArray(items) || items.length === 0 || target <= 0) return [];

  const groups = new Map();
  for (const item of items) {
    const price = parseFloat(item.price) || 0;
    if (price === 0) continue;
    // Categorized discounts reduce their own group; uncategorized ones are handled by scaling
    if (price < 0 && !item.category) continue;
    const cat = item.category || fallbackCategory;
    if (!groups.has(cat)) groups.set(cat, { amount: 0, names: [] });
    const g = groups.get(cat);
    g.amount += price;
    if (price > 0 && item.name) g.names.push(item.name);
  }

  const positive = [...groups.entries()].filter(([, g]) => g.amount > 0.0001);
  const rawSum = positive.reduce((s, [, g]) => s + g.amount, 0);
  if (rawSum <= 0) return [];

  const factor = target / rawSum;
  const splits = positive
    .map(([category, g]) => ({
      category,
      amount: round2(g.amount * factor),
      description: g.names.slice(0, 3).join(', ') + (g.names.length > 3 ? ` +${g.names.length - 3}` : ''),
    }))
    .sort((a, b) => b.amount - a.amount);

  // Put rounding residue on the largest group so the total is exact
  const diff = round2(target - splits.reduce((s, x) => s + x.amount, 0));
  if (Math.abs(diff) >= 0.01) splits[0].amount = round2(splits[0].amount + diff);

  return splits.filter((s) => s.amount > 0);
}

/**
 * Decides whether a receipt plausibly belongs to a transaction amount-wise.
 * Allows small gaps (rounding, tips, deposit) up to max(₪2, 5%).
 */
export function receiptMatchesAmount(receiptTotal, itemsSum, txAmount) {
  const tx = Math.abs(parseFloat(txAmount) || 0);
  if (tx <= 0) return false;
  const total = parseFloat(receiptTotal);
  const ref = Number.isFinite(total) && total > 0 ? total : itemsSum;
  if (!(ref > 0)) return false;
  const tolerance = Math.max(2, tx * 0.05);
  return Math.abs(ref - tx) <= tolerance;
}

async function isAutoSplitEnabled(client) {
  try {
    const res = await client.query('SELECT settings FROM system_settings WHERE user_id = $1', [DEFAULT_USER_ID]);
    const s = res.rows[0]?.settings || {};
    return s.autoSplitReceipts !== false && s.skipDeepAiAnalysis !== true;
  } catch (_) {
    return true;
  }
}

/**
 * Automatically categorizes a transaction from its receipt items:
 *  - all items in one category  -> the transaction gets that category (unless set manually)
 *  - items in several categories -> the transaction is split by category
 *
 * Never overwrites an existing split. Skips when the receipt total doesn't match the
 * transaction amount (the receipt may belong to another purchase).
 *
 * @returns {Promise<{ applied: boolean, mode?: 'category'|'split', reason?: string, splits?: Array, category?: string }>}
 */
export async function autoCategorizeTransactionFromReceipt(transactionId, extractedData, { client = pool, force = false } = {}) {
  try {
    if (!transactionId || !extractedData) return { applied: false, reason: 'missing_input' };
    if (!force && !(await isAutoSplitEnabled(client))) return { applied: false, reason: 'disabled' };

    const txRes = await client.query(
      `SELECT id, amount, category, is_split, is_manual_category AS "isManual"
       FROM transactions WHERE id = $1`,
      [transactionId]
    );
    const tx = txRes.rows[0];
    if (!tx) return { applied: false, reason: 'tx_not_found' };
    if (tx.is_split && !force) return { applied: false, reason: 'already_split' };

    const tree = await loadCategoryTree(DEFAULT_USER_ID, client);
    const fallback = tx.category && tx.category !== 'ללא סיווג' ? tx.category : 'אחר';
    const items = normalizeReceiptItems(extractedData.items, tree, fallback);
    if (items.length === 0) return { applied: false, reason: 'no_items' };

    const itemsSum = items.reduce((s, i) => s + (i.price > 0 ? i.price : 0), 0);
    if (!receiptMatchesAmount(extractedData.total, itemsSum, tx.amount)) {
      return { applied: false, reason: 'amount_mismatch' };
    }

    const rawAmount = parseFloat(tx.amount);
    const splits = buildSplitsFromItems(items, Math.abs(rawAmount), fallback);
    if (splits.length === 0) return { applied: false, reason: 'no_splits' };

    if (splits.length === 1) {
      const category = splits[0].category;
      if (!tx.isManual && category && category !== tx.category) {
        await client.query('UPDATE transactions SET category = $1 WHERE id = $2', [category, tx.id]);
        return { applied: true, mode: 'category', category };
      }
      return { applied: false, reason: tx.isManual ? 'manual_category' : 'same_category', category };
    }

    const sign = rawAmount < 0 ? -1 : 1;
    const ownTx = client === pool ? await pool.connect() : client;
    try {
      if (ownTx !== client) await ownTx.query('BEGIN');
      await ownTx.query('DELETE FROM transaction_splits WHERE transaction_id = $1', [tx.id]);
      for (const s of splits) {
        await ownTx.query(
          `INSERT INTO transaction_splits (transaction_id, amount, category, description)
           VALUES ($1, $2, $3, $4)`,
          [tx.id, sign * s.amount, s.category, s.description ? `🧾 ${s.description}` : '🧾 מהקבלה']
        );
      }
      await ownTx.query('UPDATE transactions SET is_split = true WHERE id = $1', [tx.id]);
      // Main category follows the dominant receipt category, unless the user chose one
      if (!tx.isManual && splits[0].category) {
        await ownTx.query('UPDATE transactions SET category = $1 WHERE id = $2', [splits[0].category, tx.id]);
      }
      if (ownTx !== client) await ownTx.query('COMMIT');
    } catch (err) {
      if (ownTx !== client) await ownTx.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      if (ownTx !== client) ownTx.release();
    }

    return { applied: true, mode: 'split', splits };
  } catch (err) {
    console.warn('[ReceiptCategorizer] auto categorize failed:', err.message);
    return { applied: false, reason: 'error', error: err.message };
  }
}
