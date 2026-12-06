import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { Expense, Group, PaymentInstrument } from '../types';
import { getFullMembers, nameOf } from '../lib/members';
import { roundCurrency } from '../lib/money';
import { owedOnExpense } from '../lib/paidBack';
import { todayLocal } from '../lib/recurring';
import { formatCurrency } from '../lib/format';
import { SETTLEMENT_INSTRUMENTS, instrumentLabel } from '../lib/instruments';
import Modal from './Modal';

interface PaidBackModalProps {
  /** The member who paid the signed-in person back. */
  debtorId: string;
  expenses: Expense[];
  group: Group;
  activeUser: string;
  onClose: () => void;
  onSubmit: (
    debtorId: string,
    paymentInstrument: PaymentInstrument,
    label: string,
    paymentDate: string
  ) => void;
}

// Opened from "Still owed to you": the person who is owed records that one
// member paid everything back, however it happened. The fields are the settle
// modal's (date, payment type, note); the amount is the whole balance.
export default function PaidBackModal({
  debtorId,
  expenses,
  group,
  activeUser,
  onClose,
  onSubmit,
}: PaidBackModalProps) {
  const { t } = useTranslation();
  const [paymentMethod, setPaymentMethod] = useState<PaymentInstrument>('CASH');
  const [notes, setNotes] = useState('');
  const [paymentDate, setPaymentDate] = useState(todayLocal());

  const name = nameOf(debtorId, getFullMembers(group));
  const total = useMemo(
    () =>
      roundCurrency(expenses.reduce((sum, e) => sum + owedOnExpense(e, activeUser, debtorId), 0)),
    [expenses, activeUser, debtorId]
  );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (total <= 0) return;
    onSubmit(debtorId, paymentMethod, notes.trim(), paymentDate || todayLocal());
  };

  return (
    <Modal onClose={onClose} title={t('paidBack.title', { name })} bodyClassName="">
      <form onSubmit={submit} className="p-6 space-y-5">
        <div className="flex flex-col items-center justify-center py-4 bg-natural-sage/20 rounded-2xl border border-dashed border-natural-primary/50">
          <span className="text-[10px] font-bold text-natural-primary uppercase tracking-wider">
            {t('paidBack.amountLabel')}
          </span>
          <span className="text-3xl sm:text-4xl font-display font-semibold text-natural-text mt-1">
            {formatCurrency(total)}
          </span>
        </div>

        <p className="text-xs text-natural-muted">
          {total > 0
            ? t('paidBack.body', { amount: formatCurrency(total), name })
            : t('paidBack.nothing')}
        </p>

        <div>
          <label
            htmlFor="paid-back-date"
            className="block text-xs font-bold text-natural-text uppercase tracking-wider mb-2"
          >
            {t('settle.paymentDate')}
          </label>
          <input
            id="paid-back-date"
            type="date"
            value={paymentDate}
            max={todayLocal()}
            onChange={(e) => setPaymentDate(e.target.value)}
            className="w-full px-3.5 py-2.5 bg-natural-bg/50 hover:bg-natural-bg focus:bg-white border border-natural-border focus:border-natural-primary rounded-xl text-natural-text text-sm outline-none transition-all"
          />
        </div>

        <div>
          <span className="block text-xs font-bold text-natural-text uppercase tracking-wider mb-2">
            {t('settle.paymentType')}
          </span>
          <div className="grid grid-cols-3 gap-2">
            {SETTLEMENT_INSTRUMENTS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={paymentMethod === value}
                onClick={() => setPaymentMethod(value)}
                className={`chip min-h-10 py-2 px-3 text-xs font-semibold rounded-full border text-center transition-all cursor-pointer ${
                  paymentMethod === value
                    ? 'bg-natural-primary border-natural-primary text-white font-bold shadow-md'
                    : 'bg-white border-natural-border text-natural-muted hover:border-natural-muted hover:bg-natural-sidebar'
                }`}
              >
                {instrumentLabel(value)}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label
            htmlFor="paid-back-note"
            className="block text-xs font-bold text-natural-text uppercase tracking-wider mb-2"
          >
            {t('settle.notesLabel')}
          </label>
          <input
            id="paid-back-note"
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={t('settle.notePlaceholder')}
            className="w-full px-3.5 py-2.5 bg-natural-bg/50 hover:bg-natural-bg focus:bg-white border border-natural-border focus:border-natural-primary rounded-xl text-natural-text text-sm outline-none transition-all"
          />
        </div>

        <div className="flex flex-col gap-2 pt-2">
          <button
            type="submit"
            disabled={total <= 0}
            className="w-full h-11 text-sm font-semibold rounded-full flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50 text-white bg-natural-primary hover:bg-natural-primary-ink shadow-md"
            id="paid-back-submit"
          >
            <Check className="h-4 w-4" /> {t('owed.markPaidBack')}
          </button>
          <button type="button" onClick={onClose} className="btn-quiet w-full text-xs">
            {t('common.cancel')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
