// "Mark as paid back" (lib/paidBack): the one who is owed clears everything a
// member owes them. Mirrors test/paid_back_test.dart in the iOS repo. Run
// with `npm run test:parity`.
import { markPaidBack, owedOnExpense } from '../src/lib/paidBack';
import { getRemainingSettlementAmount, isExpenseFullySettled } from '../src/lib/money';
import { Expense, Settlement } from '../src/types';

let bad = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`
  );
};

const base = (over: Partial<Expense>): Expense =>
  ({
    id: 'e',
    title: 'Rent',
    amount: 100,
    date: '2026-08-01',
    category: 'Rent',
    paidBy: 'alice',
    shares: { alice: 65, bob: 35 },
    settlements: [],
    status: 'OPEN',
    ...over,
  }) as Expense;

const pay = (over: Partial<Settlement>): Settlement =>
  ({
    id: 's',
    expenseId: 'e',
    paidBy: 'bob',
    receivedBy: 'alice',
    amount: 10,
    instrumentType: 'VENMO',
    timestamp: '2026-08-02T00:00:00Z',
    status: 'pending',
    ...over,
  }) as Settlement;

let n = 0;
const input = {
  creditor: 'alice',
  debtor: 'bob',
  instrumentType: 'TRADE' as const,
  label: 'Concert tickets',
  paymentDate: '2026-08-05',
  timestamp: '2026-08-05T10:00:00Z',
  newId: () => `new${++n}`,
};

const ledger: Expense[] = [
  base({ id: 'rent' }),
  // Bob logged 10 that Alice never confirmed, and still owes 25 beyond it.
  base({ id: 'power', settlements: [pay({ expenseId: 'power' })] }),
  // Bob paid this one: nothing here is owed to Alice.
  base({ id: 'food', paidBy: 'bob' }),
  // A third member's share is not Bob's to clear.
  base({ id: 'trip', shares: { alice: 40, bob: 30, cara: 30 } }),
  // Already confirmed in full.
  base({
    id: 'done',
    settlements: [pay({ expenseId: 'done', amount: 35, status: 'confirmed' })],
  }),
  base({ id: 'pot', splitType: 'dark_cherry' as any }),
  base({ id: 'unclaimed', paidBy: '' }),
];

check('owed on a plain expense', owedOnExpense(ledger[0], 'alice', 'bob'), 35);
check('a pending payment is still owed', owedOnExpense(ledger[1], 'alice', 'bob'), 35);
check('nothing owed on their own expense', owedOnExpense(ledger[2], 'alice', 'bob'), 0);
check('nothing owed on a Dark Cherry', owedOnExpense(ledger[5], 'alice', 'bob'), 0);

const result = markPaidBack(ledger, input);
check(
  'touches only what Bob owes Alice',
  result.expenses.map((e) => e.id),
  ['rent', 'power', 'trip']
);
check('total is the whole balance', result.total, 100);
check(
  'adds what the pending payment did not cover',
  result.added.map((s) => [s.expenseId, s.amount, s.status, s.instrumentType, s.label]),
  [
    ['rent', 35, 'confirmed', 'TRADE', 'Concert tickets'],
    ['power', 25, 'confirmed', 'TRADE', 'Concert tickets'],
    ['trip', 30, 'confirmed', 'TRADE', 'Concert tickets'],
  ]
);
const power = result.expenses[1];
check(
  'confirms the payment already logged',
  (power.settlements || []).map((s) => s.status),
  ['confirmed', 'confirmed']
);
check(
  'paid from debtor to creditor',
  [result.added[0].paidBy, result.added[0].receivedBy],
  ['bob', 'alice']
);
check('a two-person expense closes', isExpenseFullySettled(result.expenses[0]), true);
check('status follows', result.expenses[0].status, 'CLOSED');
const trip = result.expenses[2];
check('the other member still owes', getRemainingSettlementAmount(trip, 'cara', false), 30);
check('so that expense stays open', isExpenseFullySettled(trip), false);
check('the original ledger is untouched', ledger[0].settlements, []);

const again = markPaidBack(
  ledger.map((e) => result.expenses.find((u) => u.id === e.id) || e),
  input
);
check('a second run changes nothing', [again.expenses.length, again.total], [0, 0]);

if (bad) {
  console.error(`${bad} paid-back check(s) failed`);
  process.exit(1);
}
console.log('paid-back checks passed');
