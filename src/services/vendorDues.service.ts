import { prisma } from '../lib/prisma.js';
import { outstandingOf } from './balance.service.js';
import { startOfTodayIST } from '../utils/paginate.js';

// Vendor invoices whose credit period is running out: unpaid, due within the next
// DUE_SOON_DAYS days (or already overdue). Admin / Accounts see them on the dashboard,
// as a to-do and in the morning digest.
export const DUE_SOON_DAYS = 10;

const DAY = 86_400_000;

export async function vendorDues(windowDays = DUE_SOON_DAYS) {
  const today = startOfTodayIST();
  const until = new Date(today.getTime() + (windowDays + 1) * DAY); // through the end of the last day
  const bills = await prisma.purchaseInvoice.findMany({
    where: { paymentStatus: { not: 'PAID' }, approvalStatus: { in: ['NOT_NEEDED', 'APPROVED'] }, dueDate: { not: null, lt: until } },
    select: {
      id: true,
      billNumber: true,
      vendorInvoiceNumber: true,
      invoiceDate: true,
      dueDate: true,
      totalAmount: true,
      vendor: { select: { id: true, name: true, creditDays: true } },
      purchaseOrder: { select: { id: true, poNumber: true } },
      adjustmentNotes: { select: { kind: true, totalAmount: true } },
      allocations: { select: { amount: true } },
    },
    orderBy: { dueDate: 'asc' },
  });
  return bills
    .map(({ adjustmentNotes, allocations, ...b }) => {
      const outstanding = outstandingOf(b.totalAmount, adjustmentNotes, allocations);
      // whole IST days from today to the due date (0 = today, negative = overdue)
      const daysLeft = Math.round((startOfTodayIST(b.dueDate!).getTime() - today.getTime()) / DAY);
      return { ...b, outstanding, daysLeft };
    })
    .filter((b) => b.outstanding > 0.005);
}

/** To-do / sidebar badge: unpaid vendor invoices due within the window, or already overdue */
export async function vendorDuesCount() {
  return (await vendorDues()).length;
}
