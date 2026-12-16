// Receipt follow-up for groceries. Every purchase booked on a grocery budget
// item should either have a receipt linked, or be explicitly confirmed as
// having none (`receiptUnavailable: true` on the transaction). A linked
// receipt always wins over the flag.

// Same rule as the companion app uses to find the grocery post when booking a
// receipt (ReceiptShareActivity.kt): the name contains «dagligvare».
const isGroceryName = (name) => !!name && name.toLowerCase().includes('dagligvare');

export const hasReceipt = (t, receipts) =>
    !!t.receiptId || receipts.some(r => r.transactionId === t.id);

// The library def's current name wins over the instance's stored copy.
export const isGroceryPurchase = (t, expenses, budgetItemDefs) => {
    if (t.type !== 'expense' || !t.budgetItemId) return false;
    const inst = expenses.find(e => e.id === t.budgetItemId);
    if (!inst) return false;
    const def = inst.defId ? budgetItemDefs.find(d => d.id === inst.defId) : null;
    return isGroceryName(def?.name || inst.name);
};

// True when the row still needs a receipt or a «har ikke kvittering».
export const isMissingReceipt = (t, { expenses, budgetItemDefs, receipts }) =>
    !t.receiptUnavailable &&
    isGroceryPurchase(t, expenses, budgetItemDefs) &&
    !hasReceipt(t, receipts);
