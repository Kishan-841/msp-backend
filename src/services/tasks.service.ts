import { prisma } from '../lib/prisma.js';
import type { UserRole } from '../generated/prisma/client.js';
import { leadVisibility, type Actor } from './access.service.js';
import { outstandingOf } from './balance.service.js';
import { listReadyToInvoice } from './sales.service.js';
import { listQuotesReadyForPo, listReadyToBill } from './purchaseOrder.service.js';
import { dueCount } from './followup.service.js';
import { vendorDuesCount } from './vendorDues.service.js';

// "What's waiting for me" — one count per kind of pending work, per role.
// Drives the dashboard "Your next steps" panel and the sidebar badges.
// Each count only includes records the user is allowed to act on.

export type TaskKey =
  | 'toCategorize' // MSP TL: leads without a category
  | 'toAssign' // MSP TL: categorized, not assigned
  | 'toCall' // Sales: assigned, never called
  | 'callbacksDue' // Sales: "call later" time has passed
  | 'momPending' // Sales: meeting held, MOM not added
  | 'finalRequirement' // Sales: MOM added, not sent for quote
  | 'quoteRequests' // MSP TL: build a quote
  | 'quoteDrafts' // MSP TL: saved but not submitted
  | 'quotesToApprove' // Admin
  | 'quotesToSend' // Sales: approved, not sent to customer
  | 'awaitingAcceptance' // Sales: sent, customer hasn't accepted yet
  | 'readyForPo' // MSP TL: customer accepted, no PO yet
  | 'posToFix' // MSP TL: draft or rejected by Accounts
  | 'posToConfirm' // Accounts
  | 'posToSend' // Sales: confirmed, not sent to vendor
  | 'posToBill' // Accounts: PO sent, vendor invoice not (fully) recorded
  | 'billsToPay' // Accounts: vendor bills with balance
  | 'vendorPaymentsDue' // Admin / Accounts: unpaid vendor bills due within 10 days or overdue
  | 'billsToApprove' // Admin: vendor invoices billed above the PO rate
  | 'dealsToInvoice' // Accounts: customer can be invoiced
  | 'invoicesUnpaid' // Accounts: customer invoices with balance
  | 'followUpsDue'; // quote sent 3+ days ago / customer invoice overdue, not snoozed // Accounts: customer invoices with balance

const ROLE_TASKS: Record<UserRole, TaskKey[]> = {
  ADMIN: [
    'quotesToApprove',
    'billsToApprove',
    'toCategorize',
    'toAssign',
    'quoteRequests',
    'readyForPo',
    'posToConfirm',
    'posToSend',
    'posToBill',
    'vendorPaymentsDue',
    'quotesToSend',
    'dealsToInvoice',
    'billsToPay',
    'invoicesUnpaid',
    'followUpsDue',
  ],
  MSP_TL: [
    'toCategorize',
    'toAssign',
    'quoteRequests',
    'quoteDrafts',
    'readyForPo',
    'posToFix',
    // Sales work on leads the MSP TL took themselves (counts below are limited to those)
    'callbacksDue',
    'toCall',
    'momPending',
    'finalRequirement',
    'quotesToSend',
    'awaitingAcceptance',
    'posToSend',
    'followUpsDue',
  ],
  SALES: [
    'callbacksDue',
    'toCall',
    'momPending',
    'finalRequirement',
    'quotesToSend',
    'awaitingAcceptance',
    'posToSend',
    'followUpsDue',
  ],
  ACCOUNTS: ['vendorPaymentsDue', 'posToConfirm', 'posToBill', 'billsToPay', 'dealsToInvoice', 'invoicesUnpaid', 'followUpsDue'],
};

export async function getTaskCounts(actor: Actor) {
  const lead = { ...leadVisibility(actor), droppedAt: null };
  // Sales steps: an MSP TL sees every lead but only works the ones assigned to them
  const mine = actor.role === 'MSP_TL' ? { ...lead, assignedToId: actor.id } : lead;
  const now = new Date();
  const want = new Set(ROLE_TASKS[actor.role]);
  const counts: Partial<Record<TaskKey, number>> = {};

  const count = async (key: TaskKey, fn: () => Promise<number>) => {
    if (want.has(key)) counts[key] = await fn();
  };

  await Promise.all([
    count('toCategorize', () => prisma.lead.count({ where: { ...lead, category: null } })),
    count('toAssign', () => prisma.lead.count({ where: { ...lead, status: 'CATEGORIZED', assignedToId: null } })),
    count('toCall', () => prisma.lead.count({ where: { ...mine, status: 'ASSIGNED', callbackAt: null } })),
    count('callbacksDue', () =>
      prisma.lead.count({ where: { ...mine, status: 'ASSIGNED', callbackAt: { lte: now } } })
    ),
    count('momPending', () =>
      prisma.meeting.count({ where: { momContent: null, meetingDate: { lte: now }, lead: mine } })
    ),
    count('finalRequirement', () => prisma.lead.count({ where: { ...mine, status: 'MOM_ADDED' } })),
    count('quoteRequests', () =>
      prisma.lead.count({ where: { ...lead, status: { in: ['QUOTE_REQUESTED', 'QUOTE_REJECTED'] } } })
    ),
    count('quoteDrafts', () => prisma.quote.count({ where: { status: 'DRAFT', lead } })),
    count('quotesToApprove', () => prisma.quote.count({ where: { status: 'SUBMITTED', lead } })),
    count('quotesToSend', () => prisma.quote.count({ where: { status: 'APPROVED', lead: mine } })),
    count('awaitingAcceptance', () => prisma.quote.count({ where: { status: 'SENT', lead: mine } })),
    // accepted quotes with lines not yet on a PO (a quote can need several vendors' POs)
    count('readyForPo', async () => (await listQuotesReadyForPo(actor.id, actor.role)).length),
    count('posToFix', () =>
      prisma.purchaseOrder.count({ where: { status: { in: ['DRAFT', 'REJECTED'] }, lead } })
    ),
    count('posToConfirm', () => prisma.purchaseOrder.count({ where: { status: 'PENDING_ACCOUNTS', lead } })),
    count('posToSend', () => prisma.purchaseOrder.count({ where: { status: 'CONFIRMED', lead: mine } })),
    count('posToBill', async () => (await listReadyToBill()).length),
    count('billsToPay', async () => {
      const bills = await prisma.purchaseInvoice.findMany({
        // waiting for / turned down at approval → not payable yet
        where: { paymentStatus: { not: 'PAID' }, approvalStatus: { in: ['NOT_NEEDED', 'APPROVED'] } },
        select: { totalAmount: true, adjustmentNotes: { select: { kind: true, totalAmount: true } }, allocations: { select: { amount: true } } },
      });
      return bills.filter((b) => outstandingOf(b.totalAmount, b.adjustmentNotes, b.allocations) > 0).length;
    }),
    count('dealsToInvoice', async () => (await listReadyToInvoice()).length),
    count('vendorPaymentsDue', () => vendorDuesCount()),
    count('billsToApprove', () => prisma.purchaseInvoice.count({ where: { approvalStatus: 'PENDING' } })),
    count('followUpsDue', () => dueCount(actor)),
    count('invoicesUnpaid', () =>
      prisma.salesInvoice.count({ where: { paymentStatus: { not: 'PAID' }, lead: leadVisibility(actor) } })
    ),
  ]);

  // keep the role's order (most urgent first) for the dashboard
  return ROLE_TASKS[actor.role].map((key) => ({ key, count: counts[key] ?? 0 }));
}
