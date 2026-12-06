import { doc, setDoc } from 'firebase/firestore';
import { db } from '../firestore';
import { getFullMembers } from '../lib/members';
import { computeMismatchForSettlement } from '../lib/mismatch';
import {
  getRemainingSettlementAmount,
  getNormalizedExpenseStatus,
  roundCurrency,
  isDarkCherry,
  getDarkCherryRemaining,
} from '../lib/money';
import { markPaidBack } from '../lib/paidBack';
import { todayLocal } from '../lib/recurring';
import { CHERRY_ERRORS } from '../lib/errors';
import type { Dispatch, SetStateAction } from 'react';
import { Expense, Group } from '../types';
import { t } from '../i18n';
import type { LedgerEventKind } from './useNotifications';
import { formatCurrency } from '../lib/format';
import { SupportError } from '../lib/errors';

type AddToast = (title: string, message: string, type?: 'info' | 'success' | 'error') => void;
type Setter<T> = Dispatch<SetStateAction<T>>;

export function useSettlements({
  activeUser,
  group,
  expenses,
  selectedExpense,
  setShowSettleModal,
  syncExpenseUpdate,
  notifyLedgerEvent,
  addToast,
  setSupportError,
}: {
  activeUser: any;
  group: Group | null;
  expenses: Expense[];
  selectedExpense: Expense | null;
  setShowSettleModal: Setter<boolean>;
  syncExpenseUpdate: (updatedExpense: Expense, opts?: { select?: boolean }) => Promise<void>;
  notifyLedgerEvent: (kind: LedgerEventKind, id?: string) => void;
  addToast: AddToast;
  setSupportError: Setter<SupportError | null>;
}) {
  const handleSettleUpProposal = async (
    instrumentType: import('../types').PaymentInstrument,
    amount: number,
    label: string,
    debtorId: string,
    paymentDate?: string
  ) => {
    if (!selectedExpense || !group) return;

    // Validate against the freshest copy, not the one the modal opened with.
    const expense = expenses.find((e) => e.id === selectedExpense.id) || selectedExpense;

    const normalizedAmount = roundCurrency(amount);
    // A pending seat (ghost_N) is a valid debtor; the claim pass rewrites the
    // settlement to their real uid when they join.
    const baseValid =
      getFullMembers(group).some((m) => m.uid === debtorId) &&
      Number.isFinite(normalizedAmount) &&
      normalizedAmount > 0;

    if (isDarkCherry(expense)) {
      // Contributors are bound by the creator's per-payment range; the creator
      // is bound by what is left in the pot.
      const isCreatorLogging = expense.paidBy === activeUser;
      if (isCreatorLogging) {
        const potRemaining = getDarkCherryRemaining(expense, true);
        if (!baseValid || normalizedAmount > potRemaining) {
          addToast(
            t('settleHook.invalidPayment'),
            t('settleHook.between', {
              min: formatCurrency(0.01),
              max: formatCurrency(potRemaining),
            }),
            'info'
          );
          return;
        }
      } else {
        const min = expense.blindMin || 0.01;
        const max = expense.blindMax || Number.MAX_SAFE_INTEGER;
        if (!baseValid || normalizedAmount < min || normalizedAmount > max) {
          addToast(
            t('settleHook.invalidPayment'),
            t('settle.darkRange', { min: formatCurrency(min), max: formatCurrency(max) }),
            'info'
          );
          return;
        }
      }
    } else {
      const remainingAmount = getRemainingSettlementAmount(expense, debtorId, true);
      if (!baseValid || normalizedAmount > remainingAmount) {
        addToast(
          t('settleHook.invalidPayment'),
          t('settleHook.between', {
            min: formatCurrency(0.01),
            max: formatCurrency(remainingAmount),
          }),
          'info'
        );
        return;
      }
    }

    const isCreditor = expense.paidBy === activeUser;

    // A received payment that exactly matches a pending one is a confirmation
    // of it, not a second payment.
    if (isCreditor) {
      const matchingPending = (expense.settlements || []).find(
        (s) =>
          s.status === 'pending' &&
          s.paidBy === debtorId &&
          Math.abs(s.amount - normalizedAmount) < 0.005
      );
      if (matchingPending) {
        setShowSettleModal(false);
        await handleConfirmSettleReceipt(matchingPending.id);
        return;
      }
    }

    const newSettlement: import('../types').Settlement = {
      id: crypto.randomUUID(),
      expenseId: expense.id,
      paidBy: debtorId,
      receivedBy: expense.paidBy,
      amount: normalizedAmount,
      instrumentType: instrumentType,
      label: label,
      timestamp: new Date().toISOString(),
      paymentDate: paymentDate || todayLocal(),
      status: isCreditor ? 'confirmed' : 'pending',
      mismatchType: computeMismatchForSettlement(expense, instrumentType),
    };

    const settlements = [...(expense.settlements || []), newSettlement];

    // Per-debtor status, so one overpaid debtor cannot mask another's shortfall.
    const updatedExp: Expense = { ...expense, settlements };
    updatedExp.status = getNormalizedExpenseStatus(updatedExp);
    try {
      setShowSettleModal(false);
      await syncExpenseUpdate(updatedExp);
      // Toast only after the write: "logged" over a failed save gets a payment sent twice.
      addToast(
        isCreditor ? t('settleHook.paymentLogged') : t('settleHook.settlementLogged'),
        isCreditor ? t('settleHook.received') : t('settleHook.pending'),
        'success'
      );
      notifyLedgerEvent('payment_logged');

      const computedMismatch = computeMismatchForSettlement(expense, instrumentType);
      if (computedMismatch !== 'NOT_CLASSIFIABLE' && computedMismatch !== 'NO_MISMATCH') {
        const mismatchRef = doc(db, 'group_mismatches', group.id, 'events', newSettlement.id);
        await setDoc(mismatchRef, {
          expenseId: expense.id,
          settlementId: newSettlement.id,
          mismatchType: computedMismatch,
          paidBy: debtorId,
          receivedBy: expense.paidBy,
          amount: normalizedAmount,
          timestamp: newSettlement.timestamp,
        }).catch((e) => console.error('Data write failed', e));
      }
    } catch (e: any) {
      console.error(e);
      setSupportError({
        error: CHERRY_ERRORS.settlementSave,
        screen: 'Settle up',
        detail: String(e?.message || e),
      });
    }
  };

  const handleConfirmSettleReceipt = async (settlementId: string) => {
    if (!group || !selectedExpense) return;
    const expense = expenses.find((e) => e.id === selectedExpense.id);
    if (!expense) return;

    const settlements = (expense.settlements || []).map((s) =>
      s.id === settlementId ? { ...s, status: 'confirmed' as const } : s
    );

    const updatedExp: Expense = { ...expense, settlements };
    updatedExp.status = getNormalizedExpenseStatus(updatedExp);
    try {
      await syncExpenseUpdate(updatedExp);
      addToast(t('settleHook.receiptConfirmed'), t('settleHook.receiptConfirmedBody'), 'success');
    } catch (e: any) {
      console.error('Confirm receipt failed', e);
      setSupportError({
        error: CHERRY_ERRORS.settlementSave,
        screen: 'Confirm receipt',
        detail: String(e?.message || e),
      });
    }
  };

  // Voids rather than deletes: the tombstone stops a merge from another
  // device resurrecting the entry.
  const handleVoidSettlement = async (settlementId: string) => {
    if (!group || !selectedExpense) return;
    const expense = expenses.find((e) => e.id === selectedExpense.id);
    if (!expense) return;

    const target = (expense.settlements || []).find((s) => s.id === settlementId);
    if (!target || target.status === 'voided') return;

    const settlements = (expense.settlements || []).map((s) =>
      s.id === settlementId
        ? {
            ...s,
            status: 'voided' as const,
            voidedAt: new Date().toISOString(),
            voidedBy: activeUser,
          }
        : s
    );

    const updatedExp: Expense = { ...expense, settlements };
    updatedExp.status = getNormalizedExpenseStatus(updatedExp);
    try {
      await syncExpenseUpdate(updatedExp);
      addToast(t('settleHook.paymentRemoved'), t('settleHook.paymentRemovedBody'), 'success');
    } catch (e: any) {
      console.error('Void settlement failed', e);
      setSupportError({
        error: CHERRY_ERRORS.settlementSave,
        screen: 'Remove payment entry',
        detail: String(e?.message || e),
      });
    }
  };

  // The one who is owed marks everything a member owes them as paid back:
  // one confirmed payment per open expense, since payments stay attached to
  // what they cleared. Returns whether it saved, so the modal can close.
  const handleMarkPaidBack = async (
    debtorId: string,
    instrumentType: import('../types').PaymentInstrument,
    label: string,
    paymentDate?: string
  ): Promise<boolean> => {
    if (!group || !activeUser) return false;
    const members = getFullMembers(group);
    if (!members.some((m) => m.uid === debtorId)) return false;

    const result = markPaidBack(expenses, {
      creditor: activeUser,
      debtor: debtorId,
      instrumentType,
      label: label || undefined,
      paymentDate: paymentDate || todayLocal(),
      timestamp: new Date().toISOString(),
      newId: () => crypto.randomUUID(),
    });
    if (result.expenses.length === 0) return false;

    try {
      for (const updated of result.expenses) await syncExpenseUpdate(updated, { select: false });
      // Toast only after the writes, as for a single payment.
      addToast(
        t('settleHook.paidBack'),
        t('settleHook.paidBackBody', {
          amount: formatCurrency(result.total),
          name: members.find((m) => m.uid === debtorId)?.name || t('common.someone'),
        }),
        'success'
      );
      notifyLedgerEvent('payment_logged');

      for (const s of result.added) {
        if (s.mismatchType === 'NOT_CLASSIFIABLE' || s.mismatchType === 'NO_MISMATCH') continue;
        await setDoc(doc(db, 'group_mismatches', group.id, 'events', s.id), {
          expenseId: s.expenseId,
          settlementId: s.id,
          mismatchType: s.mismatchType,
          paidBy: s.paidBy,
          receivedBy: s.receivedBy,
          amount: s.amount,
          timestamp: s.timestamp,
        }).catch((e) => console.error('Data write failed', e));
      }
      return true;
    } catch (e: any) {
      console.error('Mark paid back failed', e);
      setSupportError({
        error: CHERRY_ERRORS.settlementSave,
        screen: 'Mark as paid back',
        detail: String(e?.message || e),
      });
      return false;
    }
  };

  return {
    handleSettleUpProposal,
    handleConfirmSettleReceipt,
    handleVoidSettlement,
    handleMarkPaidBack,
  };
}
