export interface User {
  uid: string;
  name: string;
  email: string;
  // A user account can belong to several groups at once and switch between them.
  // `groupIds` is the full membership set; `activeGroupId` is the one currently
  // being viewed. `groupId` is the legacy single-group field, kept mirrored to
  // `activeGroupId` for backward compatibility.
  groupIds?: string[];
  activeGroupId?: string;
  groupId?: string;
  // Cherry + entitlement, written ONLY by the RevenueCat webhook (or a manual
  // promo grant). Read through lib/entitlements.hasPlus - never directly.
  isPlus?: boolean;
  plusEntitlement?: {
    source: 'revenuecat_ios' | 'revenuecat_android' | 'revenuecat_web' | 'promo';
    productId?: string;
    expiresAt?: string;
    updatedAt: string;
  };
  // Cherry +: the most this user wants to owe on a single shared expense; both
  // sides get a heads-up when a split goes over it. 0/absent = off.
  recurringThreshold?: number;
  // Payment handles other members use to pay this user directly. Stored ONLY
  // as paymentHandlesEnc (encrypted client-side with the owner's uid via
  // lib/crypto, like the ledger). The plaintext shape below is the in-memory /
  // legacy form; saving always writes the encrypted field and deletes this one.
  paymentHandles?: {
    venmo?: string; // Venmo username, without the @
    zelle?: string; // email or US phone number enrolled with Zelle
  };
  paymentHandlesEnc?: string;
  income?: string;
  partnerIncome?: string;
  financialProfile?: {
    type: string;
    description: string;
    quote?: string;
    traits?: string[];
    strengths?: string;
    watchouts?: string;
    communicationStyle?: string;
    greetingTone?: string; // guides the weekly dashboard greeting
  };
  // Cached AI-generated weekly greeting. `key` is `${isoWeek}-${memberCount}` so
  // it refreshes weekly and when the group size changes.
  weeklyGreeting?: {
    text: string;
    key: string;
  };
  // Newsletters and offers. Off unless the person turned it on in Settings;
  // the only client writers are the Email switch here and in the iOS app.
  // Not part of the signup consent fields: agreeing to the terms is not
  // agreeing to marketing email. Anything that sends marketing email must
  // read marketingOptIn === true and nothing else, and must write false on
  // an unsubscribe. Timestamps are UTC ISO strings for the last time it was
  // turned on and the last time it was turned off; both are kept.
  marketingOptIn?: boolean;
  marketingOptInAt?: string;
  marketingOptOutAt?: string;
  // The language the person picked ('en' | 'ru' | 'es'), written from the
  // language switcher so emails can follow it later. Absent = browser default.
  locale?: string;
}

export interface SpendingThreshold {
  id: string;
  period: 'week' | 'month';
  amount: number;
  category?: string;
}

export interface Group {
  id: string;
  name?: string;
  inviteCode: string;
  members: User[];
  memberIds?: string[];
  defaultSplit: Record<string, number>; // uid -> percentage
  targetNumPeople?: number;
  availableSplits?: { name: string; split: number }[] | number[];
  // How many seats members have added since the group was created (see
  // lib/members MAX_ADDED_SEATS). Absent on groups that never grew.
  addedSeats?: number;
  categories: string[];
  // Spending caps written by the mobile app (lib/domain/ledger/thresholds.dart):
  // "at most this much, on this category, per week or per month". No category
  // means every category. lib/plan.thresholdsAsBudgets turns them into budget
  // lines when no plan document exists yet.
  spendingThresholds?: SpendingThreshold[];
  memberIncomes?: Record<string, string>;
  keyHash?: string; // SHA-256 of the group backup key (never the key itself)
  // Set whenever someone changes the standing split. The group doc streams to
  // every member, so this is what drives the "split changed" banner on the
  // other members' dashboards (dismissals are local, keyed on `at`).
  splitChange?: {
    by: string; // uid of who changed it
    byName: string;
    at: string; // ISO datetime
    summary: string; // e.g. "Olivia 65% / Sam 35%"
  };
}

// 'dark_cherry' is the blind split (a Plus feature): the creator sets the pot
// target (the expense amount) plus a min/max per logged payment; everyone else
// only ever sees the allowed payment range, never the total or what remains.
// 'deposit' is a payment into the house account: `paidBy` is the depositor,
// `shares` is empty, so nothing is owed to anyone and spending reports leave
// it out (lib/money.isDeposit, lib/deposits). Same value in the Flutter app.
// 'goal' is a contribution to a plan goal (lib/plan): `paidBy` is the
// contributor, `goalId` names the goal and `shares` is `{[contributor]: amount}`
// so nothing is owed to anyone; spending reports and budgets leave it out.
export type SplitType =
  | 'household_default'
  | 'equal'
  | 'custom_percentage'
  | 'custom_amount'
  | 'third_party'
  | 'dark_cherry'
  | 'deposit'
  | 'goal';

// 'TRANSFER' is the legacy catch-all bank/Venmo value; Venmo and Zelle are now
// their own instruments so the settle flow can hand the payer into those apps.
// 'TRADE' is how a debt was settled without money (a favor, an item, covering
// something else); it is offered when recording a payment, never as the way
// an expense was paid for.
export type PaymentInstrument =
  'CASH' | 'CREDIT' | 'DEBIT' | 'TRANSFER' | 'VENMO' | 'ZELLE' | 'TRADE' | 'OTHER';

export type MismatchType =
  | 'NO_MISMATCH'
  | 'FRONTED_ON_CREDIT_SETTLED_IN_CASH'
  | 'FRONTED_IN_CASH_SETTLED_ON_CREDIT'
  | 'NOT_CLASSIFIABLE';

export interface Contribution {
  userId: string;
  amount: number;
  instrumentType: PaymentInstrument;
  label?: string; // e.g., "Chase Sapphire"
}

export interface Comment {
  id: string;
  userId: string;
  text: string;
  timestamp: string;
}

export interface Settlement {
  id: string;
  expenseId: string;
  paidBy: string; // The person paying the settlement
  receivedBy: string; // The person receiving the settlement
  amount: number;
  instrumentType: PaymentInstrument;
  label?: string; // e.g., "Chase Checking"
  timestamp: string; // when the settlement was logged in-app
  paymentDate?: string; // the actual date the payment was made (user-provided)
  // Status only ever moves forward: pending -> confirmed -> voided. A voided
  // settlement is a tombstone for an entry logged in error, it stays in the
  // audit trail (so merges can't resurrect it) but no longer counts toward
  // anyone's balance.
  status: 'pending' | 'confirmed' | 'voided';
  voidedAt?: string;
  voidedBy?: string; // uid of whoever removed the entry
  mismatchType?: MismatchType;
}

export interface Credit {
  id: string;
  groupId: string;
  userId: string;
  amount: number;
  timestamp: string;
  notes?: string;
}

export interface SettleDetails {
  paymentMethod: string; // e.g. "Venmo", "Cash", "Bank Transfer", "Other"
  paidAt: string; // Date string
  confirmedAt?: string; // Date string when confirmed
  paidBy: string; // uid of who paid the settle amount
  receivedBy: string; // uid of who received the settle amount
  amount: number; // The exact settlement amount
  notes?: string;
}

export interface Expense {
  id: string;
  groupId: string;
  title: string;
  amount: number;
  date: string;
  category: string;
  paidBy: string; // legacy: uid of who paid the full original expense
  contributions?: Contribution[];
  splitType: SplitType;
  shares: Record<string, number>; // uid -> amount owed
  thirdPersonName?: string;
  thirdPersonEmail?: string;
  thirdPersonShare?: number;
  // Per-transaction "cherries" - extra people added to a single expense's split
  // (not permanent group members). Each gets a dollar share of this expense only.
  extraParticipants?: { name: string; share: number }[];
  // splitType 'goal' only: the plan goal this contribution funds.
  goalId?: string;
  // Dark Cherry (blind split) only: bounds for a single logged payment. The pot
  // target is `amount`; participants see only these bounds.
  blindMin?: number;
  blindMax?: number;
  // Set on instances auto-logged by the recurring autopilot: the id of the
  // recurring expense that spawned this one (used to prevent duplicates).
  recurringSourceId?: string;
  isRecurring?: boolean;
  // `<n>_weeks` for 1..12 and `<n>_months` for 1, 2, 3, 6 and 12, which is what
  // the picker writes now. The four legacy spellings are still read from
  // records written before the list grew; see lib/recurring.ts, which is the
  // only place that interprets any of them.
  recurringInterval?: string;
  nextRecurringDate?: string;
  status:
    | 'OPEN'
    | 'PENDING'
    | 'PARTIALLY_SETTLED'
    | 'CLOSED'
    | 'unsettled'
    | 'pending_confirmation'
    | 'settled'; // legacy values retained for existing records
  settleDetails?: SettleDetails; // legacy
  settlements?: Settlement[];
  comments?: Comment[];
  createdAt: string;
  // Bumped only when the expense *content* (title/amount/shares/split/...)
  // changes, never by settlements or comments. Merges use it to decide whose
  // content fields win, so a device that hasn't seen the latest edit can't
  // revert it when it broadcasts a settlement confirmation.
  editedAt?: string;
  notes?: string;
}

// ---- Household Vault ----
// A recurring bill catalogued in the vault (not necessarily in the ledger):
// name + which day of the month it's due, so the vault calendar can show it.
export interface VaultBill {
  id: string;
  name: string;
  amount?: number;
  dueDay: number; // 1-31, clamped to the month's length when rendered
  category?: string;
  notes?: string;
}

// Metadata for an encrypted document stored in the vault. The file body lives
// in its own Firestore doc (group_vault/{groupId}/files/{id}), E2E-encrypted.
export interface VaultDocMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number; // original byte size
  uploadedBy: string;
  uploadedAt: string;
  // Optional, set after upload so the file can be found by what it is for
  // rather than by whatever the scanner called it. Same field in the iOS app.
  category?: string;
}

// A note in the vault's notebook: typed or photographed, optionally organised
// by the model into the fields below. Same shape as the iOS VaultNote; both
// clients read and write the same encrypted payload, so neither may drop it.
export interface VaultNote {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  createdBy: string;
  vendor?: string;
  amount?: number;
  dueDate?: string; // YYYY-MM-DD
  recurrence?: string; // none | weekly | biweekly | monthly | quarterly | yearly
  accountHint?: string;
  category?: string;
  tags?: string[];
  sourceType?: 'typed' | 'photo';
  lowConfidenceFields?: string[];
}

export interface VaultExtraction {
  title: string;
  body: string;
  vendor?: string;
  amount?: number;
  dueDate?: string;
  recurrence?: string;
  accountHint?: string;
  category?: string;
  tags?: string[];
  confidence?: Record<string, 'high' | 'medium' | 'low'>;
}

export interface VaultData {
  bills: VaultBill[];
  docs: VaultDocMeta[];
  notes?: VaultNote[];
}

export const DEFAULT_CATEGORIES = [
  'Rent',
  'Utilities',
  'Internet',
  'Groceries',
  'Dining Out',
  'Home Improvement',
  'Subscription',
  'Other',
];
