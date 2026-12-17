// Pass-through money («dekkes av innbetaling»): an outgoing transfer that is
// funded by an incoming payment on the same account, e.g. barnetrygd landing
// on the joint bill account and going straight on to the child's savings
// account and the joint account. Neither leg is anyone's consumption, so
// both are kept out of the settlement (Oppgjør) and the transfer sums in
// Min Oversikt — but only once the incoming payment is actually linked.
// The whole point is verification: an expense flagged as covered without a
// linked income is a red flag, and so is a group whose amounts don't add up.
//
// Model: the expense carries `coveredByIncoming: true` and
// `coveredByTransactionIds: [incomeId, …]`. The links live there only. They
// are many-to-many (one barnetrygd covers two transfers; a transfer may be
// covered by two payments), so the amount check runs per connected group.
// The income carries `coversOutgoing: true` when the user has said it is
// pass-through money — possible before the transfers have left the account,
// when there is nothing to link yet. Such a payment is neutral from the
// start, and its group is 'waiting' until all of it has gone out again.
// An income auto-reconciled by a link gets `reconciledByCover: true` so an
// unlink can put it back to «uavstemt» without touching rows the user
// reconciled themselves (a marked income stays marked, and waits again).

export const isCoveredExpense = (t) => t?.type === 'expense' && !!t.coveredByIncoming;

/** An income the user has marked as pass-through, linked to a transfer or not. */
export const isMarkedCoverIncome = (t) => t?.type === 'income' && !!t.coversOutgoing;

export const coverLinkIds = (t) => Array.isArray(t?.coveredByTransactionIds) ? t.coveredByTransactionIds : [];

/** Ids of every income referenced by a covered expense. */
export function coveringIncomeIds(all) {
    const ids = new Set();
    for (const t of Array.isArray(all) ? all : []) {
        if (isCoveredExpense(t)) coverLinkIds(t).forEach(id => ids.add(id));
    }
    return ids;
}

/** Pass-through income: marked as such, or named by a covered expense. */
export const isCoveringIncome = (t, all) => isMarkedCoverIncome(t) || (t?.type === 'income' && coveringIncomeIds(all).has(t.id));

/** Expenses that name this income as (part of) their cover. */
export const expensesCoveredBy = (income, all) =>
    (Array.isArray(all) ? all : []).filter(t => isCoveredExpense(t) && coverLinkIds(t).includes(income?.id));

/** Incomes linked to this expense that actually exist (dangling ids are ignored). */
export const coveringIncomesOf = (expense, all) => {
    const ids = new Set(coverLinkIds(expense));
    return (Array.isArray(all) ? all : []).filter(t => t.type === 'income' && ids.has(t.id));
};

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Connected groups of covered expenses and their incomes, each with the sums
 * and a status:
 *   'ok'       — in = out
 *   'waiting'  — money came in that has not (all) gone out again yet
 *   'missing'  — a transfer with no income linked
 *   'mismatch' — more went out than came in
 */
export function coverGroups(all) {
    const list = Array.isArray(all) ? all : [];
    const byId = new Map(list.map(t => [t.id, t]));
    const seen = new Set();
    const groups = [];
    // Expenses first: a marked income reached through one of them is already
    // seen, so only those with no transfer linked start a group of their own.
    for (const start of [...list.filter(isCoveredExpense), ...list.filter(isMarkedCoverIncome)]) {
        if (seen.has(start.id)) continue;
        const expenses = [], incomes = [];
        const stack = [start];
        seen.add(start.id);
        while (stack.length) {
            const t = stack.pop();
            if (t.type === 'income') {
                incomes.push(t);
                for (const e of list) {
                    if (isCoveredExpense(e) && !seen.has(e.id) && coverLinkIds(e).includes(t.id)) { seen.add(e.id); stack.push(e); }
                }
            } else {
                expenses.push(t);
                for (const id of coverLinkIds(t)) {
                    const inc = byId.get(id);
                    if (inc && inc.type === 'income' && !seen.has(inc.id)) { seen.add(inc.id); stack.push(inc); }
                }
            }
        }
        const out = round2(expenses.reduce((s, t) => s + (parseFloat(t.amount) || 0), 0));
        const inn = round2(incomes.reduce((s, t) => s + (parseFloat(t.amount) || 0), 0));
        const status = incomes.length === 0 ? 'missing' : Math.abs(inn - out) < 0.01 ? 'ok' : inn > out ? 'waiting' : 'mismatch';
        groups.push({ expenses, incomes, out, in: inn, diff: round2(inn - out), status });
    }
    return groups;
}

/** The group a covered expense or covering income belongs to, or null. */
export function coverGroupOf(t, all) {
    if (!t) return null;
    return coverGroups(all).find(g => g.expenses.some(e => e.id === t.id) || g.incomes.some(i => i.id === t.id)) || null;
}

// «Gjennomreise» is the one word for this concept everywhere in the UI.
export const COVER_STATUS_LABEL = {
    ok: 'Gjennomreise',
    waiting: 'Gjennomreise · venter på overføring',
    missing: 'Gjennomreise · innbetaling mangler',
    mismatch: 'Gjennomreise · summene stemmer ikke',
};

/** True for the red statuses: money went out without (enough) money coming in. */
export const isCoverProblem = (g) => g?.status === 'missing' || g?.status === 'mismatch';

/**
 * Groups with a red flag that touch the month (by the expenses' month — the
 * outgoing transfer is what gets verified, and the payment may have landed
 * late the month before).
 */
export const coverIssues = (all, month) =>
    coverGroups(all).filter(g => isCoverProblem(g) && g.expenses.some(e => e.month === month));

/**
 * Groups where money is still waiting to go out, by the month of either side:
 * the payment's own, and that of a transfer that has taken part of it.
 */
export const coverWaiting = (all, month) =>
    coverGroups(all).filter(g => g.status === 'waiting' && [...g.incomes, ...g.expenses].some(t => t.month === month));

/**
 * True when the row is pass-through money and must stay out of every
 * settlement/transfer sum: a covered expense, or an income that covers one
 * (or is marked to, and waits for the transfer).
 * `covering` is the Set from coveringIncomeIds(all), precomputed by callers
 * that loop over many rows.
 */
export const isCoverNeutral = (t, covering) =>
    isCoveredExpense(t) || isMarkedCoverIncome(t) || (t?.type === 'income' && !!covering?.has(t.id));
