// "They paid me back": the person who is owed clears everything one member
// still owes them, in one go. Payments stay attached to the expense they
// cleared, so this writes one confirmed settlement per open expense rather
// than a lump sum. Mirrors lib/domain/ledger/paid_back.dart in the iOS repo.
import { Expense, PaymentInstrument, Settlement } from '../types';
import { computeMismatchForSettlement } from './mismatch';
import {
  getNormalizedExpenseStatus,
  getRemainingSettlementAmount,
  isDarkCherry,
  isSavings,
  isUnclaimed,
  roundCurrency,
} from './money';

export interface PaidBackInput {
  creditor: string;
  debtor: string;
  instrumentType: PaymentInstrument;
  /** Free text, e.g. what was traded. */
  label?: string;
  /** The day the money (or the favor) changed hands, YYYY-MM-DD. */
  paymentDate: string;
  /** ISO time the entry was logged. */
  timestamp: string;
  newId: () => string;
}

export interface PaidBackResult {
  /** The expenses that changed, ready to save. */
  expenses: Expense[];
  /** The settlements this added (not the pending ones it confirmed). */
  added: Settlement[];
  /** What was cleared in total, confirmed pending payments included. */
  total: number;
}

/** What [debtor] still owes [creditor] on this expense, by confirmed payments
 *  only: the number the "Still owed to you" list shows. */
export const owedOnExpense = (expense: Expense, creditor: string, debtor: string): number => {
  if (isDarkCherry(expense) || isSavings(expense) || isUnclaimed(expense)) return 0;
  if (expense.paidBy !== creditor || debtor === creditor) return 0;
  const remaining = getRemainingSettlementAmount(expense, debtor, false);
  return remaining > 0.01 ? remaining : 0;
};

/** Clears every open item between the two. A payment the debtor already
 *  logged is confirmed, not doubled; the rest is recorded as received. */
export function markPaidBack(expenses: Expense[], input: PaidBackInput): PaidBackResult {
  const changed: Expense[] = [];
  const added: Settlement[] = [];
  let total = 0;

  for (const expense of expenses) {
    const owed = owedOnExpense(expense, input.creditor, input.debtor);
    if (owed <= 0) continue;
    total = roundCurrency(total + owed);

    const settlements: Settlement[] = (expense.settlements || []).map((s) =>
      s.status === 'pending' && s.paidBy === input.debtor
        ? { ...s, status: 'confirmed' as const }
        : s
    );
    // What the pending payments did not already cover.
    const rest = getRemainingSettlementAmount(expense, input.debtor, true);
    if (rest > 0.005) {
      const settlement: Settlement = {
        id: input.newId(),
        expenseId: expense.id,
        paidBy: input.debtor,
        receivedBy: input.creditor,
        amount: rest,
        instrumentType: input.instrumentType,
        ...(input.label ? { label: input.label } : {}),
        timestamp: input.timestamp,
        paymentDate: input.paymentDate,
        status: 'confirmed',
        mismatchType: computeMismatchForSettlement(expense, input.instrumentType),
      };
      settlements.push(settlement);
      added.push(settlement);
    }

    const updated: Expense = { ...expense, settlements };
    updated.status = getNormalizedExpenseStatus(updated);
    changed.push(updated);
  }

  return { expenses: changed, added, total };
}
