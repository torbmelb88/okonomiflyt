import { useState } from 'react';
import { X, CheckCircle2, ReceiptText } from 'lucide-react';
import { useBudget } from '../../contexts/BudgetContext';
import { isMissingReceipt } from '../../utils/receipts';
import TransactionReceipt from '../accounts/TransactionReceipt';

/**
 * The month's grocery purchases without a receipt, each with the two ways out:
 * link a receipt, or confirm that there is none. The list is fixed when the
 * dialog opens, so a handled row stays put and can be undone. Mount it only
 * while open.
 */
export default function MissingReceiptsModal({ transactionIds, onClose }) {
    const { allTransactions, allExpenses: expenses, budgetItemDefs, receipts, accounts, displayName } = useBudget();
    const [ids] = useState(transactionIds);

    const rows = ids
        .map(id => allTransactions.find(t => t.id === id))
        .filter(Boolean)
        .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const remaining = rows.filter(t => isMissingReceipt(t, { expenses, budgetItemDefs, receipts })).length;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/50 backdrop-blur-sm">
            <div role="dialog" aria-modal="true" aria-label="Dagligvarer uten kvittering" className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-lg overflow-hidden flex flex-col max-h-[90vh]">
                <div className="px-4 sm:px-6 py-4 border-b border-gray-100 dark:border-gray-700 flex items-start justify-between gap-3 bg-gray-50 dark:bg-gray-800/50">
                    <div>
                        <h2 className="text-lg font-bold text-gray-900 dark:text-white">Dagligvarer uten kvittering</h2>
                        <p className="text-sm text-gray-500 dark:text-gray-400">
                            {remaining > 0
                                ? `${remaining} igjen. Del kvitteringen fra mobilen, eller bekreft at den mangler.`
                                : 'Alle er sjekket.'}
                        </p>
                    </div>
                    <button onClick={onClose} aria-label="Lukk" className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"><X className="w-5 h-5" /></button>
                </div>

                <ul className="overflow-y-auto divide-y divide-gray-100 dark:divide-gray-700">
                    {rows.map(t => {
                        const missing = isMissingReceipt(t, { expenses, budgetItemDefs, receipts });
                        return (
                            <li key={t.id} className="px-4 sm:px-6 py-3 space-y-2">
                                <div className="flex items-start gap-2">
                                    {missing
                                        ? <ReceiptText className="w-4 h-4 mt-0.5 text-amber-600 dark:text-amber-400 flex-shrink-0" />
                                        : <CheckCircle2 className="w-4 h-4 mt-0.5 text-green-600 dark:text-green-400 flex-shrink-0" />}
                                    <div className="flex-1 min-w-0">
                                        <div className="text-sm font-medium text-gray-900 dark:text-gray-100 break-words">{displayName(t)}</div>
                                        <div className="text-xs text-gray-500 dark:text-gray-400">
                                            {[t.date, accounts.find(a => a.id === t.accountId)?.name].filter(Boolean).join(' · ')}
                                        </div>
                                    </div>
                                    <span className="text-sm font-semibold tabular-nums text-gray-900 dark:text-gray-100 flex-shrink-0">
                                        {t.amount.toLocaleString('no-NO', { minimumFractionDigits: 2 })} {t.currency || 'kr'}
                                    </span>
                                </div>
                                <TransactionReceipt transaction={t} className="" />
                            </li>
                        );
                    })}
                </ul>

                <div className="px-4 sm:px-6 py-3 border-t border-gray-100 dark:border-gray-700 flex justify-end">
                    <button onClick={onClose} className="w-full sm:w-auto px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg">Ferdig</button>
                </div>
            </div>
        </div>
    );
}
