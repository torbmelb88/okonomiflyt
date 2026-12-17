import { onRequest } from 'firebase-functions/v2/https';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { timingSafeEqual } from 'crypto';

initializeApp();
const db = getFirestore();

// ---------- date helpers (Norwegian local time) ----------

function osloToday() {
    return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Oslo' }); // YYYY-MM-DD
}

function parseMonth(month) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`Invalid month "${month}" — use YYYY-MM.`);
    return month;
}

function parseDate(dateStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || isNaN(new Date(`${dateStr}T12:00:00Z`))) {
        throw new Error(`Invalid date "${dateStr}" — use YYYY-MM-DD.`);
    }
    return dateStr;
}

// ---------- data helpers ----------

async function getCollection(name) {
    const snap = await db.collection(name).get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

async function queryEq(name, filters) {
    let q = db.collection(name);
    for (const [field, value] of Object.entries(filters)) {
        if (value !== undefined && value !== null) q = q.where(field, '==', value);
    }
    const snap = await q.get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

// Mirrors isExcludedFromSummary in TransactionsPanel.jsx: money movement
// (card bill payments, transfers, savings) is not spending.
const EXCLUDED_CATEGORIES = ['kredittkortregning', 'sparing', 'overføring', 'intern overføring'];

function isMoneyMovement(t, expensesById) {
    if (t.refundSplit) return true; // a split refund's parent is represented by its children
    const category = (t.category || '').trim().toLowerCase();
    if (EXCLUDED_CATEGORIES.includes(category)) return true;
    if (t.budgetItemId) {
        const linked = expensesById.get(t.budgetItemId);
        if (linked && (linked.category || '').trim().toLowerCase() === 'sparing') return true;
    }
    return false;
}

// Mirrors src/utils/reconciliation.js — the app's three-state model. Bank-origin
// rows (SB1/CSV) ARE the bank's record, so categorized = reconciled even when
// the raw `reconciled` field is false (rows from before the field existed).
// Self-reported rows (companion app/MCP) stay 'booked' until their bank copy
// arrives; a foreign-currency amount is by definition not bank-matched yet.
const SELF_REPORTED_SOURCES = ['companion_app', 'mcp'];
const isSelfReported = (t) => SELF_REPORTED_SOURCES.includes(t?.source);
const awaitingBankAmount = (t) => !!(t.currency && t.currency !== 'NOK');

function reconcileState(t) {
    if (awaitingBankAmount(t)) return t.budgetItemId ? 'booked' : 'unreconciled';
    if (t.reconciled) return 'reconciled';
    if (!t.budgetItemId) return 'unreconciled';
    return isSelfReported(t) ? 'booked' : 'reconciled';
}

// Oppgjør exclusion mirrors utils/settlement.js: the row's own flag, then
// its project's («Hold alle transaksjoner utenfor fordeling»), then the
// account's. The covering account likewise comes from the row or its project.
function exclusionReason(t, accountsById, projectsById) {
    if (t.excludeFromSharedCalc) return 'transaction';
    if (t.projectId && projectsById?.get(t.projectId)?.excludeFromSharedCalc) return 'project';
    if (accountsById?.get(t.accountId)?.excludeFromSharedCalc) return 'account';
    return null;
}
function coveredByAccountOf(t, projectsById) {
    if (t.coveredByAccountId) return t.coveredByAccountId;
    const p = t.projectId ? projectsById?.get(t.projectId) : null;
    return p?.excludeFromSharedCalc ? (p.coveredByAccountId || null) : null;
}
// «Privat del» mirrors privatePortionOf in utils/settlement.js: the part of a
// shared purchase that one party ('self' = budget owner | 'partner') pays alone.
function privatePortionOf(t) {
    const amount = parseFloat(t?.privateAmount) || 0;
    if (amount <= 0 || !t?.privateFor) return null;
    return { amount: Math.min(amount, parseFloat(t.amount) || amount), party: t.privateFor === 'partner' ? 'partner' : 'self' };
}

// Gjennomreise («dekkes av innbetaling», web: utils/coverage.js): an outgoing
// transfer funded by an incoming payment. The expense carries
// coveredByIncoming + coveredByTransactionIds; an income marked as pass-through
// carries coversOutgoing, also before any transfer is linked. Groups are
// connected components, checked by sum: 'ok' | 'waiting' (in > out, not all
// sent on yet) | 'missing' (no income linked) | 'mismatch' (out > in).
const coverLinkIds = (t) => Array.isArray(t?.coveredByTransactionIds) ? t.coveredByTransactionIds : [];
// Mirrors isCoverNeutral/coveringIncomeIds in utils/coverage.js: a covered
// expense, or an income that is marked or named by one, is pass-through money and
// stays out of the settlement. `covering` is the Set of income ids referenced
// by covered expenses — built from ALL covered expenses, not just the month's,
// since a payment may land the month before the transfer it funds.
function coveringIncomeIds(coveredExpenses) {
    const ids = new Set();
    for (const t of coveredExpenses) if (t.type === 'expense' && t.coveredByIncoming) coverLinkIds(t).forEach(id => ids.add(id));
    return ids;
}
const isCoverNeutral = (t, covering) =>
    (t.type === 'expense' && !!t.coveredByIncoming) || (t.type === 'income' && (!!t.coversOutgoing || covering.has(t.id)));

function coverIndex(all) {
    const byId = new Map(all.map(t => [t.id, t]));
    const index = new Map();
    const seen = new Set();
    const brief = (t) => ({ id: t.id, date: t.date, name: t.name, amount: t.amount });
    const starts = [
        ...all.filter(t => t.type === 'expense' && t.coveredByIncoming),
        ...all.filter(t => t.type === 'income' && t.coversOutgoing), // only those with no transfer linked are left by then
    ];
    for (const start of starts) {
        if (seen.has(start.id)) continue;
        const expenses = [], incomes = [];
        const stack = [start];
        seen.add(start.id);
        while (stack.length) {
            const t = stack.pop();
            if (t.type === 'income') {
                incomes.push(t);
                for (const e of all) {
                    if (e.type === 'expense' && e.coveredByIncoming && !seen.has(e.id) && coverLinkIds(e).includes(t.id)) { seen.add(e.id); stack.push(e); }
                }
            } else {
                expenses.push(t);
                for (const id of coverLinkIds(t)) {
                    const inc = byId.get(id);
                    if (inc && inc.type === 'income' && !seen.has(inc.id)) { seen.add(inc.id); stack.push(inc); }
                }
            }
        }
        const out = Math.round(expenses.reduce((a, t) => a + (parseFloat(t.amount) || 0), 0) * 100) / 100;
        const inn = Math.round(incomes.reduce((a, t) => a + (parseFloat(t.amount) || 0), 0) * 100) / 100;
        const status = incomes.length === 0 ? 'missing' : Math.abs(inn - out) < 0.01 ? 'ok' : inn > out ? 'waiting' : 'mismatch';
        const group = { status, in: inn, out, expenses: expenses.map(brief), incomes: incomes.map(brief) };
        for (const t of [...expenses, ...incomes]) index.set(t.id, group);
    }
    return index;
}

function txView(t, accountsById, expensesById, budgetsById, projectsById, coverById) {
    const view = {
        id: t.id,
        date: t.date,
        name: t.name,
        amount: t.amount,
        type: t.type,
        budget: budgetsById.get(t.budgetId)?.name || t.budgetId || null,
        account: accountsById.get(t.accountId)?.name || t.accountId || null,
        budgetItem: t.budgetItemId ? (expensesById.get(t.budgetItemId)?.name || t.budgetItemId) : null,
        category: t.category || null,
        reconcileState: reconcileState(t),
    };
    // Provenance: where the row came from and the bank's stable id — lets a
    // duplicate pair (companion copy vs. bank copy) be told apart.
    if (t.source) view.source = t.source;
    if (t.externalId) view.externalId = t.externalId;
    if (t.paidPrivatelyBy) view.paidPrivatelyBy = t.paidPrivatelyBy;
    // «Privat del»: this much of a shared purchase is for one party only and
    // is charged to them in full in the settlement instead of being split.
    const priv = privatePortionOf(t);
    if (priv) { view.privateAmount = priv.amount; view.privateFor = priv.party; }
    // Oppgjør flags (mirror Oppgjor.jsx): excluded rows never enter the split;
    // coveredByAccount says which account footed the bill.
    const excluded = exclusionReason(t, accountsById, projectsById);
    if (excluded && excluded !== 'account') { view.excludeFromSharedCalc = true; view.excludedBy = excluded; }
    const coverId = coveredByAccountOf(t, projectsById);
    if (coverId) view.coveredByAccount = accountsById.get(coverId)?.name || coverId;
    if (t.isRefund) view.isRefund = true;
    if (t.refundSplit) view.refundSplit = true; // parent of a refund split across purchases; its children carry the amounts
    if (t.refundParentId) view.refundParentId = t.refundParentId;
    if (t.awaitingRefund) { view.awaitingRefund = true; view.expectedRefundAmount = t.expectedRefundAmount ?? null; }
    if (t.isUnnecessary) view.isUnnecessary = true;
    if (t.projectId) { view.projectId = t.projectId; view.projectSubcategory = t.projectSubcategory || null; }
    if (t.currency && t.currency !== 'NOK') view.currency = t.currency; // amount is still in this currency (awaiting bank confirmation)
    if (t.originalAmount) { view.originalAmount = t.originalAmount; view.originalCurrency = t.originalCurrency || null; }
    // Gjennomreise: the whole linked group (it may span months), so a
    // «summene stemmer ikke» can be explained without opening the app.
    const g = coverById?.get(t.id);
    if (g) view.gjennomreise = { role: t.type === 'income' ? 'covers' : 'coveredByIncoming', ...g };
    return view;
}

// ---------- tool helpers ----------

function ok(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(message) {
    return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

// ---------- MCP server ----------

function buildServer() {
    const server = new McpServer({ name: 'okonomiflyt', version: '1.0.0' });

    server.registerTool('get_accounts', {
        title: 'Get accounts and balances',
        description: 'List all accounts (bank accounts, credit cards, savings) with live balances from the SpareBank 1 sync. Amounts are NOK. Use the returned account ids when adding transactions.',
        inputSchema: {},
    }, async () => {
        const [accounts, sb1Accounts, budgets] = await Promise.all([
            getCollection('accounts'),
            getCollection('sb1Accounts'),
            getCollection('budgets'),
        ]);
        const sb1ByKey = new Map(sb1Accounts.map(a => [a.sb1AccountKey, a]));
        const budgetsById = new Map(budgets.map(b => [b.id, b]));
        return ok(accounts.map(a => {
            const bank = a.sb1AccountKey ? sb1ByKey.get(a.sb1AccountKey) : null;
            return {
                id: a.id,
                name: a.name,
                type: a.type,
                isBillAccount: !!a.isBillAccount,
                excludeFromSharedCalc: !!a.excludeFromSharedCalc, // whole account kept out of the settlement split
                cardLastFour: a.cardLastFour || null,
                defaultBudget: budgetsById.get(a.defaultBudgetId || a.budgetId)?.name || null,
                balance: bank?.balance ?? null,
                availableBalance: bank?.availableBalance ?? null,
            };
        }));
    });

    server.registerTool('list_budgets', {
        title: 'List budgets and budget lines',
        description: 'List the budgets (personal/shared) with members and their budget lines (budsjettposter). Planned amounts are set per month — use get_month_summary for them. Virtual lines (e.g. "my share of the shared budget") are marked isVirtual.',
        inputSchema: {},
    }, async () => {
        const [budgets, expenses] = await Promise.all([
            getCollection('budgets'),
            getCollection('expenses'),
        ]);
        return ok(budgets.map(b => ({
            id: b.id,
            name: b.name,
            type: b.type,
            splitMethod: b.splitMethod || null,
            members: (b.members || []).map(m => ({ name: m.name, role: m.role, income: m.income ?? null })),
            lines: expenses.filter(e => e.budgetId === b.id).map(e => ({
                id: e.id,
                name: e.name,
                category: e.category || null,
                isVirtual: !!e.isVirtual,
            })),
        })));
    });

    server.registerTool('get_month_summary', {
        title: 'Get month summary',
        description: 'Budget vs. actual for a month, per budget: income, spending (refunds deducted), each budget line with budgeted and actual amount, unbudgeted spending grouped by category, and reconciliation status. Money movement (savings transfers, credit card bill payments, internal transfers) is excluded from the income/spending totals but savings lines still appear in the line list. pendingTransactions counts rows not fully settled: awaitingBankMatch = self-reported rows waiting for their bank copy, uncategorized = rows without a budget line, awaitingRefund = purchases still waiting for an incoming refund (Vipps etc.) to be linked. Note: numbers for a month are only authoritative once reconciled=true.',
        inputSchema: {
            month: z.string().optional().describe('YYYY-MM, defaults to the current month'),
            budgetId: z.string().optional().describe('Limit to one budget; omit for all budgets'),
        },
    }, async ({ month, budgetId }) => {
        const m = parseMonth(month || osloToday().slice(0, 7));
        const [budgets, expenses, monthlyBudgets, monthStatuses, transactions] = await Promise.all([
            getCollection('budgets'),
            getCollection('expenses'),
            queryEq('monthlyBudgets', { month: m }),
            queryEq('monthStatuses', { month: m }),
            queryEq('transactions', { month: m }),
        ]);
        const expensesById = new Map(expenses.map(e => [e.id, e]));
        const targetBudgets = budgetId ? budgets.filter(b => b.id === budgetId) : budgets;
        if (budgetId && targetBudgets.length === 0) return fail(`No budget with id "${budgetId}".`);

        const summary = targetBudgets.map(b => {
            const txs = transactions.filter(t => t.budgetId === b.id);
            const refunds = txs.filter(t => t.type === 'income' && t.isRefund && !isMoneyMovement(t, expensesById))
                .reduce((acc, t) => acc + t.amount, 0);
            const income = txs.filter(t => t.type === 'income' && !t.isRefund && !isMoneyMovement(t, expensesById))
                .reduce((acc, t) => acc + t.amount, 0);
            const spending = txs.filter(t => t.type === 'expense' && !isMoneyMovement(t, expensesById))
                .reduce((acc, t) => acc + t.amount, 0) - refunds;

            const lines = expenses.filter(e => e.budgetId === b.id).map(e => {
                const override = monthlyBudgets.find(mb => mb.budgetId === b.id && mb.expenseId === e.id);
                // Planned amounts live per month only; no standard amount on the line
                const budgeted = override?.amount ?? 0;
                const actual = txs.filter(t => t.budgetItemId === e.id)
                    .reduce((acc, t) => acc + (t.type === 'income' ? -t.amount : t.amount), 0);
                return {
                    name: e.name,
                    category: e.category || null,
                    budgeted,
                    actual: e.isVirtual ? null : Math.round(actual * 100) / 100,
                    remaining: e.isVirtual ? null : Math.round((budgeted - actual) * 100) / 100,
                    isVirtual: !!e.isVirtual,
                };
            });

            const unbudgeted = {};
            for (const t of txs) {
                if (t.budgetItemId || isMoneyMovement(t, expensesById)) continue;
                if (t.type !== 'expense' && !(t.type === 'income' && t.isRefund)) continue;
                const cat = t.category || '(ukategorisert)';
                unbudgeted[cat] = (unbudgeted[cat] || 0) + (t.type === 'income' ? -t.amount : t.amount);
            }

            return {
                budgetId: b.id,
                budget: b.name,
                month: m,
                // The month flag is household-global (set from the Oppgjør page);
                // legacy docs carry a budgetId, which is ignored.
                reconciled: monthStatuses.some(ms => ms.reconciled),
                totals: {
                    income: Math.round(income * 100) / 100,
                    spending: Math.round(spending * 100) / 100,
                    refundsDeducted: Math.round(refunds * 100) / 100,
                    net: Math.round((income - spending) * 100) / 100,
                },
                pendingTransactions: {
                    awaitingBankMatch: txs.filter(t => reconcileState(t) === 'booked').length,
                    uncategorized: txs.filter(t => reconcileState(t) === 'unreconciled').length,
                    awaitingRefund: txs.filter(t => t.awaitingRefund).length,
                },
                lines,
                unbudgetedByCategory: Object.fromEntries(
                    Object.entries(unbudgeted).map(([k, v]) => [k, Math.round(v * 100) / 100])
                ),
            };
        });
        return ok(summary);
    });

    server.registerTool('list_transactions', {
        title: 'List transactions',
        description: 'List transactions, filterable by month, budget, account, text search and reconciliation state. Amounts are NOK and always positive; `type` says whether it is income or expense. `reconcileState` is "reconciled" (confirmed against the bank), "booked" (self-reported, categorized, awaiting its bank copy) or "unreconciled" (not categorized). `paidPrivatelyBy` marks utlegg (paid privately on behalf of the shared budget). `privateAmount`/`privateFor` («Privat del») mark the part of a shared purchase that is for one party only ("self" = the budget owner, "partner"): it leaves the split and is charged to that party in full in the settlement, while the row still counts in full against its budget line. `excludeFromSharedCalc` rows are kept out of the settlement split (`excludedBy` says whether the row itself or its project holds it out; `coveredByAccount` names the account that covered it); `awaitingRefund` marks a purchase someone will pay back (expectedRefundAmount, null = all of it); refunds arrive as income rows with `isRefund`. Transactions with a `currency` field are foreign purchases still awaiting the bank\'s NOK amount. `gjennomreise` (pass-through money: a transfer funded by an incoming payment) gives the whole linked group with the in/out sums and a status: ok, waiting (money came in that has not all gone out again yet), missing (a transfer with no payment linked) or mismatch (more out than in). `month` is the month the row is COUNTED in (oppgjør, budget, summaries); it normally equals the month of the date, but a bill can deliberately be counted in the month before or after its payment date («Telles i»), so filter and sum by `month`, never by `date`. Sorted newest first.',
        inputSchema: {
            month: z.string().optional().describe('YYYY-MM. Strongly recommended to limit the result.'),
            budgetId: z.string().optional(),
            accountId: z.string().optional(),
            search: z.string().optional().describe('Case-insensitive substring match on the transaction name'),
            type: z.enum(['expense', 'income']).optional(),
            onlyUnreconciled: z.boolean().optional().describe('Only transactions not fully reconciled (reconcileState "booked" or "unreconciled")'),
            limit: z.number().optional().describe('Max rows returned, default 100'),
        },
    }, async ({ month, budgetId, accountId, search, type, onlyUnreconciled, limit }) => {
        if (month) parseMonth(month);
        const [transactions, allTransactions, accounts, expenses, budgets, projects] = await Promise.all([
            queryEq('transactions', { month, budgetId, accountId, type }),
            getCollection('transactions'), // cover groups span months and types
            getCollection('accounts'),
            getCollection('expenses'),
            getCollection('budgets'),
            getCollection('projects'),
        ]);
        const accountsById = new Map(accounts.map(a => [a.id, a]));
        const expensesById = new Map(expenses.map(e => [e.id, e]));
        const budgetsById = new Map(budgets.map(b => [b.id, b]));
        const projectsById = new Map(projects.map(p => [p.id, p]));
        const coverById = coverIndex(allTransactions);

        let result = transactions;
        if (search) result = result.filter(t => (t.name || '').toLowerCase().includes(search.toLowerCase()));
        if (onlyUnreconciled) result = result.filter(t => reconcileState(t) !== 'reconciled');
        result.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        const capped = result.slice(0, limit || 100);
        return ok({
            totalMatching: result.length,
            returned: capped.length,
            transactions: capped.map(t => txView(t, accountsById, expensesById, budgetsById, projectsById, coverById)),
        });
    });

    server.registerTool('add_transaction', {
        title: 'Add transaction',
        description: 'Register a manual transaction (e.g. a cash purchase or an utlegg the user mentions). It lands unreconciled — exactly like the companion app — and gets picked up in the normal reconciliation flow, so it is safe to add. Use get_accounts to find the accountId. Amount is positive NOK. Set paidPrivatelyBy="self" if the user paid privately for something belonging to the shared budget.',
        inputSchema: {
            name: z.string().describe('Merchant/description, e.g. "REMA 1000 SENTRUM"'),
            amount: z.number().positive().describe('Amount in NOK, always positive'),
            date: z.string().optional().describe('YYYY-MM-DD, defaults to today'),
            accountId: z.string().describe('Account id from get_accounts'),
            type: z.enum(['expense', 'income']).optional().describe('Defaults to expense'),
            budgetId: z.string().optional().describe('Omit to use the account\'s default budget'),
            category: z.string().optional(),
            paidPrivatelyBy: z.enum(['self']).optional().describe('Mark as utlegg for the shared budget'),
        },
    }, async ({ name, amount, date, accountId, type, budgetId, category, paidPrivatelyBy }) => {
        const txDate = parseDate(date || osloToday());
        const accountDoc = await db.collection('accounts').doc(accountId).get();
        if (!accountDoc.exists) return fail(`No account with id "${accountId}" — use get_accounts.`);
        const account = accountDoc.data();
        const resolvedBudgetId = budgetId || account.defaultBudgetId || account.budgetId;
        if (!resolvedBudgetId) return fail(`Account "${account.name}" has no default budget — pass budgetId explicitly.`);

        const newTransaction = {
            name,
            amount,
            date: txDate,
            month: txDate.slice(0, 7),
            accountId,
            budgetId: resolvedBudgetId,
            type: type || 'expense',
            // Self-reported like the companion app: booked once categorized,
            // avstemt only when the bank's copy arrives and is merged.
            source: 'mcp',
            reconciled: false,
            createdAt: new Date().toISOString(),
            ...(category && { category }),
            ...(paidPrivatelyBy && { paidPrivatelyBy }),
        };
        const docRef = await db.collection('transactions').add(newTransaction);
        return ok({ id: docRef.id, ...newTransaction });
    });

    server.registerTool('list_receipts', {
        title: 'List receipts',
        description: 'List parsed grocery receipts (from the companion app), filterable by month and match status. status "matched" means the receipt is linked to a card transaction; "unmatched" means no transaction matched yet.',
        inputSchema: {
            month: z.string().optional().describe('YYYY-MM'),
            status: z.enum(['matched', 'unmatched']).optional(),
        },
    }, async ({ month, status }) => {
        if (month) parseMonth(month);
        const receipts = await queryEq('receipts', { month, status });
        receipts.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        return ok(receipts.map(r => ({
            id: r.id,
            store: r.store,
            chain: r.chain || null,
            date: r.date,
            total: r.total,
            itemCount: r.itemCount ?? null,
            status: r.status || null,
        })));
    });

    server.registerTool('get_receipt_items', {
        title: 'Get receipt line items',
        description: 'Get the individual line items of one receipt: product names, prices, quantities, discounts and grocery categories.',
        inputSchema: {
            receiptId: z.string().describe('Receipt id from list_receipts'),
        },
    }, async ({ receiptId }) => {
        const receiptDoc = await db.collection('receipts').doc(receiptId).get();
        if (!receiptDoc.exists) return fail(`No receipt with id "${receiptId}".`);
        const items = await queryEq('receiptItems', { receiptId });
        const r = receiptDoc.data();
        return ok({
            receipt: { id: receiptId, store: r.store, chain: r.chain || null, date: r.date, total: r.total },
            items: items.map(i => ({
                name: i.name,
                category: i.category || null,
                totalPrice: i.totalPrice,
                quantity: i.quantity ?? 1,
                unit: i.unit || null,
                discount: i.discount ?? null,
                isPant: !!i.isPant,
                isDiscount: !!i.isDiscount,
            })),
        });
    });

    server.registerTool('search_grocery_prices', {
        title: 'Search grocery price history',
        description: 'Search purchased grocery items across all receipts to answer questions like "what does milk cost" or "is cheese cheaper at Kiwi or Coop". Matches product names case-insensitively. Returns purchases sorted newest first with price, quantity, unit and chain.',
        inputSchema: {
            search: z.string().describe('Substring to match, e.g. "lettmelk" or "kyllingfilet"'),
            chain: z.string().optional().describe('Limit to one chain, e.g. "kiwi" or "coop_extra"'),
            limit: z.number().optional().describe('Max rows, default 50'),
        },
    }, async ({ search, chain, limit }) => {
        const items = await queryEq('receiptItems', { chain });
        const needle = search.toLowerCase();
        const matches = items.filter(i =>
            !i.isPant && !i.isDiscount &&
            ((i.normalizedName || '').includes(needle) || (i.name || '').toLowerCase().includes(needle))
        );
        matches.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        return ok({
            totalMatching: matches.length,
            items: matches.slice(0, limit || 50).map(i => ({
                name: i.name,
                date: i.date,
                chain: i.chain || null,
                totalPrice: i.totalPrice,
                quantity: i.quantity ?? 1,
                unit: i.unit || null,
                discount: i.discount ?? null,
                category: i.category || null,
            })),
        });
    });

    server.registerTool('list_projects', {
        title: 'List projects',
        description: 'List earmarked spending projects (renovation, holiday, …) with target amount and actual spend so far, broken down by subcategory. Refunds are deducted.',
        inputSchema: {},
    }, async () => {
        const [projects, transactions] = await Promise.all([
            getCollection('projects'),
            getCollection('transactions'),
        ]);
        return ok(projects.map(p => {
            const txs = transactions.filter(t => t.projectId === p.id);
            const signed = (t) => (t.type === 'income' ? -t.amount : t.amount);
            const spent = txs.reduce((acc, t) => acc + signed(t), 0);
            const bySubcategory = {};
            for (const t of txs) {
                const sub = t.projectSubcategory || '(ingen underkategori)';
                bySubcategory[sub] = (bySubcategory[sub] || 0) + signed(t);
            }
            return {
                id: p.id,
                name: p.name,
                description: p.description || null,
                targetAmount: p.targetAmount ?? null,
                excludeFromSharedCalc: !!p.excludeFromSharedCalc, // every transaction on the project stays out of the settlement split
                spent: Math.round(spent * 100) / 100,
                remaining: p.targetAmount != null ? Math.round((p.targetAmount - spent) * 100) / 100 : null,
                bySubcategory,
            };
        }));
    });

    return server;
}

// ---------- HTTP handler ----------

function timingSafeMatch(a, b) {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function isAuthorized(req, secret) {
    if (!secret || secret === 'change-me') return false;

    const bearer = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (timingSafeMatch(bearer, secret)) return true;
    const headerKey = req.get('x-api-key') || req.get('x-auth-token') || '';
    if (timingSafeMatch(headerKey, secret)) return true;

    return (req.path || '').split('/').some(segment => timingSafeMatch(segment, secret));
}

export const mcp = onRequest({
    region: 'europe-west1',
    invoker: 'public',
    maxInstances: 3,
    memory: '256MiB',
}, async (req, res) => {
    // claude.ai's connector validation runs in the browser, so the preflight
    // and the actual responses must carry CORS headers.
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, x-auth-token, mcp-session-id, mcp-protocol-version, last-event-id');
    res.set('Access-Control-Expose-Headers', 'mcp-session-id, mcp-protocol-version');
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }

    if (!isAuthorized(req, process.env.MCP_SECRET)) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
    }

    if (req.method !== 'POST') {
        res.status(405).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed. This server runs in stateless mode; use POST.' },
            id: null,
        });
        return;
    }

    try {
        const server = buildServer();
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
        });
        res.on('close', () => {
            transport.close();
            server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    } catch (err) {
        console.error('MCP request failed:', err);
        if (!res.headersSent) {
            res.status(500).json({
                jsonrpc: '2.0',
                error: { code: -32603, message: 'Internal server error' },
                id: null,
            });
        }
    }
});

// ---------- settlement (oppgjør) helpers ----------
// Mirrors src/utils/bufferPlan.js — the buffer build-up plan's equal per-party
// extra that rides on top of the settlement. Kept in sync by hand; the plan
// shape is account.bufferPlan { startMonth, months, monthlyTotal }.

function planCoversMonth(plan, month) {
    if (!plan || !plan.startMonth || !plan.months || !month) return false;
    const [sy, sm] = plan.startMonth.split('-').map(Number);
    const [y, m] = month.split('-').map(Number);
    const idx = (y - sy) * 12 + (m - sm);
    return idx >= 0 && idx < plan.months;
}

function bufferContributionPerParty(plan, month, parties) {
    if (!planCoversMonth(plan, month)) return 0;
    return Math.ceil((plan.monthlyTotal || 0) / Math.max(1, parties || 2));
}

// Mirrors computeSplit in src/utils/settlement.js — the one computation
// Oppgjør and Min Oversikt show — per-person settlement for one month: shared
// rows on a budget line, not held out (row/project/account) and not
// gjennomreise, split by the budget's method, minus each party's utlegg,
// plus each party's private parts of shared purchases («Privat del», which
// leave the split and also settle when only the ACCOUNT is held out),
// rounded up. The buffer plan's per-party extra is added on top (the app shows
// it as a separate line under the same amount). "owner" is the budget's owner
// member (the app's "Du"); with 5050/custom splits the uid never matters. The
// app's roundingMode lives in browser localStorage, so it is a constant here
// — 100 (round up to the nearest hundred), verified against the app 2026-08-21.
// `covering` is coveringIncomeIds() over every covered expense.
const ROUNDING_MODE = 100;

function computeOppgjor({ shared, accounts, projects = [], txs, month, covering = new Set() }) {
    const members = shared.members || [];
    const owner = members.find(m => m.role === 'owner') || members[0] || null;
    const partner = members.find(m => m !== owner) || null;
    const parties = members.length || 2;

    const accountsById = new Map(accounts.map(a => [a.id, a]));
    const projectsById = new Map(projects.map(p => [p.id, p]));
    const monthTx = txs.filter(t => !isCoverNeutral(t, covering));
    const splitTx = monthTx.filter(t => t.budgetItemId && !exclusionReason(t, accountsById, projectsById));
    const sum = (arr, of = (t) => parseFloat(t.amount) || 0) => arr.reduce((s, t) => s + (t.type === 'income' ? -1 : 1) * of(t), 0);
    const totalSharedActual = sum(splitTx, (t) => (parseFloat(t.amount) || 0) - (privatePortionOf(t)?.amount || 0));
    const utleggSelf = sum(splitTx.filter(t => t.paidPrivatelyBy === 'self'));
    const utleggPartner = sum(splitTx.filter(t => t.paidPrivatelyBy === 'partner'));
    const privateTx = monthTx.filter(t => t.budgetItemId && privatePortionOf(t) && !['transaction', 'project'].includes(exclusionReason(t, accountsById, projectsById)));
    const privateOf = (party) => sum(privateTx.filter(t => privatePortionOf(t).party === party), (t) => privatePortionOf(t).amount);
    const privateSelf = privateOf('self');
    const privatePartner = privateOf('partner');

    let userShare = 0.5;
    const method = shared.splitMethod || 'income';
    if (method === 'custom') userShare = (shared.customUserShare || 50) / 100;
    else if (method !== '5050') {
        const totalIncome = members.reduce((s, m) => s + (m.income || 0), 0);
        userShare = totalIncome > 0 ? (owner?.income || 0) / totalIncome : 0.5;
    }

    const bufferAccounts = accounts.filter(a =>
        a.isBillAccount && a.bufferTarget > 0 && (a.defaultBudgetId || a.budgetId) === shared.id
    );
    const bufferPerParty = bufferAccounts.reduce(
        (s, a) => s + bufferContributionPerParty(a.bufferPlan, month, parties), 0
    );

    const rawUser = totalSharedActual * userShare - utleggSelf + privateSelf;
    const rawPartner = totalSharedActual * (1 - userShare) - utleggPartner + privatePartner;
    const roundAmount = (raw) => ROUNDING_MODE > 1
        ? Math.ceil(raw / ROUNDING_MODE) * ROUNDING_MODE
        : Math.round(raw);

    return {
        month,
        splitMethod: method,
        owner: { name: owner?.name || null, amount: roundAmount(rawUser) + bufferPerParty },
        partner: { name: partner?.name || null, amount: roundAmount(rawPartner) + bufferPerParty },
        bufferPerParty,
        utleggOwner: Math.round(utleggSelf * 100) / 100,
        utleggPartner: Math.round(utleggPartner * 100) / 100,
        privateOwner: Math.round(privateSelf * 100) / 100,
        privatePartner: Math.round(privatePartner * 100) / 100,
        totalSharedConsumption: Math.round(totalSharedActual * 100) / 100,
    };
}

// ---------- Home Assistant feed ----------
//
// Read-only JSON for Home Assistant's RESTful integration (`rest:`): one GET
// returns every number HA exposes as sensors. Extending the integration means
// adding a field here plus a sensor block in HA — nothing else.
// Numbers mirror get_month_summary: a budget line's actual is the sum of its
// transactions, with refunds (income on the line) deducted.

export const ha = onRequest({
    region: 'europe-west1',
    invoker: 'public',
    maxInstances: 2,
    memory: '256MiB',
}, async (req, res) => {
    if (!isAuthorized(req, process.env.HA_SECRET)) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
    }
    if (req.method !== 'GET') {
        res.status(405).json({ error: 'Method not allowed — use GET.' });
        return;
    }

    try {
        const month = osloToday().slice(0, 7);
        const [budgets, expenses, accounts, projects] = await Promise.all([
            getCollection('budgets'),
            getCollection('expenses'),
            getCollection('accounts'),
            getCollection('projects'),
        ]);
        const shared = budgets.find(b => b.type === 'shared');
        if (!shared) {
            res.status(500).json({ error: 'No shared budget found.' });
            return;
        }

        // Last month is what gets settled now: its per-party amounts are the
        // ones worth showing, and `reconciled` says whether they are final.
        const prevMonth = (() => { const [y, m] = month.split('-').map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return d.toISOString().slice(0, 7); })();
        const [txs, prevTxs, prevStatuses, coveredExpenses] = await Promise.all([
            queryEq('transactions', { month, budgetId: shared.id }),
            queryEq('transactions', { month: prevMonth, budgetId: shared.id }),
            queryEq('monthStatuses', { month: prevMonth }),
            queryEq('transactions', { coveredByIncoming: true }), // gjennomreise links span months
        ]);
        const covering = coveringIncomeIds(coveredExpenses);
        const lineActual = (name) => {
            const line = expenses.find(e =>
                e.budgetId === shared.id && (e.name || '').trim().toLowerCase() === name
            );
            if (!line) return null;
            const actual = txs.filter(t => t.budgetItemId === line.id)
                .reduce((acc, t) => acc + (t.type === 'income' ? -t.amount : t.amount), 0);
            return Math.round(actual * 100) / 100;
        };

        res.json({
            generatedAt: new Date().toISOString(),
            month,
            shared: {
                budget: shared.name,
                dagligvarer: lineActual('dagligvarer'),
            },
            oppgjor: computeOppgjor({ shared, accounts, projects, txs, month, covering }),
            oppgjorForrigeMaaned: {
                ...computeOppgjor({ shared, accounts, projects, txs: prevTxs, month: prevMonth, covering }),
                reconciled: prevStatuses.some(ms => ms.reconciled),
            },
        });
    } catch (err) {
        console.error('HA feed failed:', err);
        if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    }
});
