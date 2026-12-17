import { prisma } from '../lib/prisma.js';
import { envelope, startOfTodayIST, type PageParams } from '../utils/paginate.js';
import { leadVisibility } from './access.service.js';
import { AppError } from '../middleware/errorHandler.js';
import { activeUserIds, notifyUsers } from './notification.service.js';
import { sendEmail } from './mailer.service.js';
import type { PurchaseOrderStatus, UserRole } from '../generated/prisma/client.js';
import type { QuoteRequirement } from '../utils/quoteCalc.js';
import { computePoLines, gstTypeFor, orderedQuantities, quoteLines, splitGst, type PoLine, type PoPick } from '../utils/poCalc.js';
import { renderPoDocument } from '../utils/poDocument.js';
import { billedQuantities, outstandingOf } from './balance.service.js';
import { invoiceLines, type InvoiceLine } from '../utils/salesCalc.js';
import { createWithDailyNumber, createWithFyNumber } from '../utils/docNumber.js';
import { withLock } from '../lib/lock.js';
import { recordEvent } from './audit.service.js';

const userSelect = { id: true, name: true, email: true, role: true } as const;

const poInclude = {
  vendor: true,
  quote: { select: { id: true, quoteNumber: true, totalAmount: true, customerPoNumber: true } },
  lead: {
    select: {
      id: true,
      companyName: true,
      contactPerson: true,
      status: true,
      assignedTo: { select: userSelect },
    },
  },
  createdBy: { select: userSelect },
  confirmedBy: { select: userSelect },
  sentBy: { select: userSelect },
  purchaseInvoices: {
    include: {
      createdBy: { select: userSelect },
      adjustmentNotes: { orderBy: { noteDate: 'asc' as const } },
      allocations: {
        include: { payment: { select: { id: true, number: true, paymentDate: true, mode: true, amount: true, tdsAmount: true, ourBankName: true, ourBankAccountNumber: true, partyBankName: true, partyBankAccountNumber: true, partyBankIfsc: true } } },
      },
    },
    orderBy: { invoiceDate: 'desc' as const },
  },
};

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface PoInput {
  vendorId: string;
  /** the quote lines (and how much of each) this vendor supplies, with buying rates */
  lines?: PoPick[];
  /** older clients: one buying rate per quote line — means "every line still open" */
  buyingRates?: number[];
  deliveryAddress?: string;
  expectedDeliveryDate?: string;
  notes?: string;
}

async function notifyRole(role: UserRole, excludeUserId: string, n: { title: string; message: string; type: string; link: string }) {
  await notifyUsers(await activeUserIds(role), excludeUserId, n);
}

/** Vendor + our company decide CGST/SGST vs IGST, so both need a GST state */
async function resolvePoParty(vendorId: string) {
  const [vendor, company] = await Promise.all([
    prisma.vendor.findUnique({ where: { id: vendorId } }),
    prisma.companySettings.findUnique({ where: { id: 1 } }),
  ]);
  if (!vendor) throw new AppError('Vendor not found.', 404);
  if (!vendor.isActive) throw new AppError(`Vendor "${vendor.name}" is inactive.`, 400);
  if (!company?.state) {
    throw new AppError('Set your company state in Settings first (needed for GST on the PO).', 400);
  }
  if (!vendor.state) {
    throw new AppError(`Add a GSTIN or state for vendor "${vendor.name}" first (needed for GST).`, 400);
  }
  return { vendor, company, gstType: gstTypeFor(company.state, vendor.state) };
}


// ---------------------------------------------------------------- reads

export async function listPurchaseOrders(
  userId: string,
  userRole: UserRole,
  filters: { status?: PurchaseOrderStatus; search?: string } = {},
  page?: PageParams
) {
  const where: Record<string, unknown> = {};
  if (filters.status) where.status = filters.status;
  if (filters.search) {
    where.OR = [
      { poNumber: { contains: filters.search, mode: 'insensitive' } },
      { vendor: { name: { contains: filters.search, mode: 'insensitive' } } },
      { lead: { companyName: { contains: filters.search, mode: 'insensitive' } } },
    ];
  }

  // lead visibility for every role, ANDed with the filters
  const scoped = { AND: [where, { lead: leadVisibility({ id: userId, role: userRole }) }] };
  const args = {
    where: scoped,
    include: {
      vendor: { select: { id: true, name: true } },
      lead: { select: { id: true, companyName: true } },
      quote: { select: { id: true, quoteNumber: true } },
      createdBy: { select: userSelect },
    },
    orderBy: { createdAt: 'desc' as const },
  };
  // each row: its margin (not for Sales) and how many vendors' POs share its quote
  const decorate = async <T extends { quoteId: string; items: unknown }>(rows: T[]) => {
    const counts = await prisma.purchaseOrder.groupBy({
      by: ['quoteId'],
      where: { quoteId: { in: [...new Set(rows.map((r) => r.quoteId))] } },
      _count: { _all: true },
    });
    const byQuote = new Map(counts.map((c) => [c.quoteId, c._count._all]));
    return rows.map((r) => ({
      ...r,
      vendorsOnQuote: byQuote.get(r.quoteId) ?? 1,
      ...(userRole === 'SALES' ? {} : { margin: poMargin(r.items) }),
    }));
  };
  if (!page) return decorate(await prisma.purchaseOrder.findMany(args));
  const [items, total] = await Promise.all([
    prisma.purchaseOrder.findMany({ ...args, skip: page.skip, take: page.limit }),
    prisma.purchaseOrder.count({ where: scoped }),
  ]);
  return envelope(await decorate(items), total, page);
}

/** Accepted quotes that don't have a PO yet — MSP TL's "to create" list */
/**
 * Accepted quotes with lines (or quantities) not yet on a PO — MSP TL's "to create" list. A
 * quote stays here until every line is ordered, so a second vendor's PO can follow the first.
 */
export async function listQuotesReadyForPo(userId: string, userRole: UserRole) {
  const quotes = await prisma.quote.findMany({
    where: {
      status: 'ACCEPTED',
      lead: { droppedAt: null, ...(userRole === 'SALES' ? { assignedToId: userId } : {}) },
    },
    include: {
      lead: { select: { id: true, companyName: true, contactPerson: true, assignedTo: { select: userSelect } } },
      purchaseOrders: { select: { id: true, poNumber: true, status: true, items: true, vendor: { select: { name: true } } } },
    },
    orderBy: { acceptedAt: 'asc' },
  });
  return quotes
    .map(({ purchaseOrders, ...q }) => {
      const lines = quoteLines(q.items as unknown as QuoteRequirement[]);
      const ordered = orderedQuantities(lines.length, purchaseOrders);
      const openLines = lines.filter((l, i) => round2(l.quantity - ordered[i]) > 0).length;
      return {
        ...q,
        totalLines: lines.length,
        openLines,
        purchaseOrders: purchaseOrders.map(({ items: _i, ...po }) => po),
      };
    })
    .filter((q) => q.openLines > 0);
}

/** What's left to order on a quote, per quote line (for the PO form) */
export async function quoteOrderStatus(quoteId: string, excludePoId?: string) {
  const quote = await prisma.quote.findUnique({
    where: { id: quoteId },
    include: { purchaseOrders: { select: { id: true, poNumber: true, status: true, items: true, vendor: { select: { name: true } } } } },
  });
  if (!quote) throw new AppError('Quote not found.', 404);
  const lines = quoteLines(quote.items as unknown as QuoteRequirement[]);
  const ordered = orderedQuantities(lines.length, quote.purchaseOrders, excludePoId);
  return {
    lines: lines.map((l, i) => ({ ...l, lineIndex: i, ordered: ordered[i], remaining: round2(l.quantity - ordered[i]) })),
    purchaseOrders: quote.purchaseOrders
      .filter((po) => po.id !== excludePoId)
      .map((po) => ({ id: po.id, poNumber: po.poNumber, status: po.status, vendor: po.vendor.name })),
  };
}

const PO_STAGES = ['CUSTOMER_ACCEPTED', 'PO_PENDING_ACCOUNTS', 'PO_CONFIRMED', 'PO_SENT'] as const;

/**
 * The lead's stage follows its POs: it moves on only when every accepted line of the current
 * order is on a PO, and then as far as the slowest PO (pending Accounts → confirmed → sent).
 * Leads already invoiced / closed are left alone.
 */
export async function refreshLeadPoStage(leadId: string) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      status: true,
      orderNo: true,
      quotes: { where: { status: 'ACCEPTED' }, select: { orderNo: true, items: true, purchaseOrders: { select: { id: true, status: true, items: true } } } },
    },
  });
  if (!lead || !(PO_STAGES as readonly string[]).includes(lead.status)) return;
  const quotes = lead.quotes.filter((q) => q.orderNo === lead.orderNo);
  if (!quotes.length) return;

  let stage: (typeof PO_STAGES)[number] = 'PO_SENT';
  for (const q of quotes) {
    const lines = quoteLines(q.items as unknown as QuoteRequirement[]);
    const ordered = orderedQuantities(lines.length, q.purchaseOrders);
    const allOrdered = lines.every((l, i) => round2(l.quantity - ordered[i]) <= 0);
    const statuses = q.purchaseOrders.map((p) => p.status);
    if (!allOrdered || !statuses.length || statuses.some((st) => st === 'DRAFT' || st === 'REJECTED')) {
      stage = 'CUSTOMER_ACCEPTED';
      break;
    }
    if (statuses.includes('PENDING_ACCOUNTS')) stage = 'PO_PENDING_ACCOUNTS';
    else if (statuses.includes('CONFIRMED') && stage !== 'PO_PENDING_ACCOUNTS') stage = 'PO_CONFIRMED';
  }
  if (stage !== lead.status) await prisma.lead.update({ where: { id: leadId }, data: { status: stage } });
}

/** Selling (customer price) vs buying (vendor price) for a PO's lines, excl. GST */
function poMargin(items: unknown) {
  const lines = items as PoLine[];
  const selling = round2(lines.reduce((a, l) => a + l.quantity * (l.customerRate ?? 0), 0));
  const buying = round2(lines.reduce((a, l) => a + l.taxableAmount, 0));
  const margin = round2(selling - buying);
  return { selling, buying, margin, marginPct: selling > 0 ? round2((margin / selling) * 100) : null };
}

export async function getPurchaseOrder(id: string) {
  const po = await prisma.purchaseOrder.findUnique({ where: { id }, include: poInclude });
  if (!po) throw new AppError('Purchase order not found.', 404);

  // the whole deal: every vendor's PO on the same quote, each with its margin
  const [siblings, quote] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where: { quoteId: po.quoteId },
      select: { id: true, poNumber: true, status: true, items: true, totalAmount: true, vendor: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.quote.findUnique({ where: { id: po.quoteId }, select: { items: true, subtotal: true } }),
  ]);
  const quoteLineList = quoteLines((quote?.items ?? []) as unknown as QuoteRequirement[]);
  const ordered = orderedQuantities(quoteLineList.length, siblings);
  const dealPos = siblings.map((s) => ({
    id: s.id,
    poNumber: s.poNumber,
    status: s.status,
    vendor: s.vendor.name,
    totalAmount: s.totalAmount,
    lines: (s.items as unknown as PoLine[]).length,
    ...poMargin(s.items),
  }));
  const dealTotals = {
    quoteSelling: round2(quote?.subtotal ?? 0), // whole quote, excl. GST
    ...poMargin(siblings.flatMap((s) => s.items as unknown as PoLine[])),
    openLines: quoteLineList.filter((l, i) => round2(l.quantity - ordered[i]) > 0).length,
  };

  return {
    ...po,
    margin: poMargin(po.items),
    dealPos,
    dealTotals,
    purchaseInvoices: po.purchaseInvoices.map((b) => ({
      ...b,
      outstanding: outstandingOf(b.totalAmount, b.adjustmentNotes, b.allocations),
    })),
  };
}

// ---------------------------------------------------------------- MSP TL: build & submit

export async function createPurchaseOrder(quoteId: string, input: PoInput, userId: string) {
  // serialised per quote: two vendors' POs can't both claim the same open quantity
  return withLock(`quote:${quoteId}`, () => createPurchaseOrderLocked(quoteId, input, userId));
}

/** The picks for a PO, checked against what's still open on the quote */
function resolvePicks(
  quoteItems: unknown,
  pos: { id: string; items: unknown }[],
  input: Pick<PoInput, 'lines' | 'buyingRates'>,
  excludePoId?: string
): PoPick[] {
  const lines = quoteLines(quoteItems as QuoteRequirement[]);
  const ordered = orderedQuantities(lines.length, pos, excludePoId);
  const remaining = lines.map((l, i) => round2(l.quantity - ordered[i]));
  // older clients send one rate per quote line: every line that's still open
  const picks: PoPick[] = input.lines
    ? input.lines
    : lines
        .map((_, i) => ({ lineIndex: i, quantity: remaining[i], rate: input.buyingRates?.[i] ?? 0 }))
        .filter((p) => p.quantity > 0);
  const picked = picks.filter((p) => p.quantity > 0);
  if (!picked.length) throw new AppError('Pick at least one line for this vendor.', 400);
  const seen = new Set<number>();
  for (const p of picked) {
    const line = lines[p.lineIndex];
    if (!line) throw new AppError(`Line ${p.lineIndex + 1} is not on the quote.`, 400);
    if (seen.has(p.lineIndex)) throw new AppError(`"${line.description}" is picked twice.`, 400);
    seen.add(p.lineIndex);
    if (p.quantity > remaining[p.lineIndex] + 1e-9) {
      throw new AppError(
        remaining[p.lineIndex] > 0
          ? `"${line.description}": only ${remaining[p.lineIndex]} ${line.unit} left to order (the rest is on another PO).`
          : `"${line.description}" is already on another PO.`,
        400
      );
    }
  }
  return picked.sort((x, y) => x.lineIndex - y.lineIndex);
}

async function createPurchaseOrderLocked(quoteId: string, input: PoInput, userId: string) {
  const quote = await prisma.quote.findUnique({
    where: { id: quoteId },
    include: { lead: true, purchaseOrders: { select: { id: true, items: true } } },
  });
  if (!quote) throw new AppError('Quote not found.', 404);
  if (quote.lead.droppedAt) throw new AppError('This lead has been dropped — no further actions allowed.', 400);
  if (quote.status !== 'ACCEPTED') {
    throw new AppError('A PO can only be created after the customer accepts the quote.', 400);
  }

  const { gstType } = await resolvePoParty(input.vendorId);
  const picks = resolvePicks(quote.items, quote.purchaseOrders, input);
  const totals = buildPo(quote.items, picks, gstType);

  // PO-YYYYMMDD-NNNN (IST day), next after the highest existing — safe after deletes
  const po = await createWithDailyNumber(
    'PO',
    async (startsWith) =>
      (
        await prisma.purchaseOrder.findFirst({
          where: { poNumber: { startsWith } },
          orderBy: { poNumber: 'desc' },
          select: { poNumber: true },
        })
      )?.poNumber ?? null,
    (poNumber) =>
      prisma.purchaseOrder.create({
    data: {
      poNumber,
      quoteId,
      leadId: quote.leadId,
      vendorId: input.vendorId,
      ...totals,
      items: totals.items as unknown as object,
      deliveryAddress: input.deliveryAddress || null,
      expectedDeliveryDate: input.expectedDeliveryDate ? new Date(input.expectedDeliveryDate) : null,
      notes: input.notes || null,
      createdById: userId,
    },
    include: poInclude,
  }),
    'poNumber'
  );

  await prisma.activityLog.create({
    data: {
      leadId: quote.leadId,
      userId,
      action: `PO ${po.poNumber} drafted for ${po.vendor.name}`,
      details: `${picks.length} line(s)`,
    },
  });
  await refreshLeadPoStage(quote.leadId);

  return po;
}

function buildPo(quoteItems: unknown, picks: PoPick[], gstType: 'INTRA' | 'INTER') {
  try {
    return computePoLines(quoteItems as QuoteRequirement[], picks, gstType);
  } catch (err) {
    throw new AppError((err as Error).message, 400);
  }
}

export async function updatePurchaseOrder(id: string, input: Partial<PoInput>) {
  const head = await prisma.purchaseOrder.findUnique({ where: { id }, select: { quoteId: true } });
  if (!head) throw new AppError('Purchase order not found.', 404);
  return withLock(`quote:${head.quoteId}`, () => updatePurchaseOrderLocked(id, input));
}

async function updatePurchaseOrderLocked(id: string, input: Partial<PoInput>) {
  const existing = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: { quote: { include: { purchaseOrders: { select: { id: true, items: true } } } } },
  });
  if (!existing) throw new AppError('Purchase order not found.', 404);
  if (existing.status !== 'DRAFT' && existing.status !== 'REJECTED') {
    throw new AppError('Only draft or rejected POs can be edited.', 400);
  }

  const data: Record<string, unknown> = {};
  if (input.deliveryAddress !== undefined) data.deliveryAddress = input.deliveryAddress || null;
  if (input.expectedDeliveryDate !== undefined)
    data.expectedDeliveryDate = input.expectedDeliveryDate ? new Date(input.expectedDeliveryDate) : null;
  if (input.notes !== undefined) data.notes = input.notes || null;

  // A vendor change can flip CGST/SGST ↔ IGST, so totals are recomputed on either change
  if (input.vendorId !== undefined || input.lines !== undefined || input.buyingRates !== undefined) {
    const vendorId = input.vendorId ?? existing.vendorId;
    const { gstType } = await resolvePoParty(vendorId);
    const current = existing.items as unknown as PoLine[];
    let picks: PoPick[];
    if (input.lines) {
      picks = resolvePicks(existing.quote.items, existing.quote.purchaseOrders, { lines: input.lines }, id);
    } else {
      // same lines; rates from buyingRates (one per PO line) or as they are
      picks = current.map((l, i) => ({
        lineIndex: l.quoteLineIndex ?? i,
        quantity: l.quantity,
        rate: input.buyingRates?.[i] ?? l.rate,
      }));
    }
    const totals = buildPo(existing.quote.items, picks, gstType);
    Object.assign(data, totals, { items: totals.items as unknown as object, vendorId });
  }

  return prisma.purchaseOrder.update({ where: { id }, data, include: poInclude });
}

/** A draft or sent-back PO can be thrown away — its lines go back to "to order" */
export async function deletePurchaseOrder(id: string, userId: string) {
  const existing = await prisma.purchaseOrder.findUnique({ where: { id }, include: { purchaseInvoices: { select: { id: true } } } });
  if (!existing) throw new AppError('Purchase order not found.', 404);
  if (existing.status !== 'DRAFT' && existing.status !== 'REJECTED') {
    throw new AppError('Only draft or rejected POs can be deleted.', 400);
  }
  if (existing.purchaseInvoices.length) throw new AppError('This PO has vendor invoices — it cannot be deleted.', 400);
  await prisma.purchaseOrder.delete({ where: { id } });
  await prisma.activityLog.create({
    data: { leadId: existing.leadId, userId, action: `PO ${existing.poNumber} deleted` },
  });
  await refreshLeadPoStage(existing.leadId);
  return { id };
}

export async function submitPurchaseOrder(id: string, userId: string) {
  const existing = await prisma.purchaseOrder.findUnique({ where: { id }, include: { lead: true } });
  if (!existing) throw new AppError('Purchase order not found.', 404);
  if (existing.status !== 'DRAFT' && existing.status !== 'REJECTED') {
    throw new AppError('Only draft or rejected POs can be submitted to Accounts.', 400);
  }

  if ((existing.items as unknown as PoLine[]).some((l) => !(l.rate > 0))) {
    throw new AppError('Enter the buying price for every line before sending to Accounts.', 400);
  }

  const po = await prisma.purchaseOrder.update({
    where: { id },
    data: { status: 'PENDING_ACCOUNTS', submittedAt: new Date(), rejectionReason: null },
    include: poInclude,
  });
  await refreshLeadPoStage(existing.leadId);
  await prisma.activityLog.create({
    data: { leadId: existing.leadId, userId, action: `PO ${existing.poNumber} sent to Accounts for confirmation` },
  });
  await notifyRole('ACCOUNTS', userId, {
    title: 'PO needs confirmation',
    message: `${existing.poNumber} for ${existing.lead.companyName} is waiting for Accounts`,
    type: 'PO_SUBMITTED',
    link: `/purchase-orders/${id}`,
  });

  return po;
}

// ---------------------------------------------------------------- Accounts: confirm / reject

export async function confirmPurchaseOrder(id: string, userId: string) {
  const existing = await prisma.purchaseOrder.findUnique({ where: { id }, include: { lead: true } });
  if (!existing) throw new AppError('Purchase order not found.', 404);
  if (existing.status !== 'PENDING_ACCOUNTS') {
    throw new AppError('Only POs pending Accounts can be confirmed.', 400);
  }

  const po = await prisma.purchaseOrder.update({
    where: { id },
    data: { status: 'CONFIRMED', confirmedById: userId, confirmedAt: new Date() },
    include: poInclude,
  });
  await refreshLeadPoStage(existing.leadId);
  await prisma.activityLog.create({
    data: { leadId: existing.leadId, userId, action: `PO ${existing.poNumber} confirmed by Accounts` },
  });
  await notifyUsers([existing.lead.assignedToId, existing.createdById], userId, {
    title: 'PO confirmed',
    message: `${existing.poNumber} is confirmed — ready to send to the vendor`,
    type: 'PO_CONFIRMED',
    link: `/purchase-orders/${id}`,
  });

  return po;
}

export async function rejectPurchaseOrder(id: string, userId: string, reason: string) {
  const existing = await prisma.purchaseOrder.findUnique({ where: { id } });
  if (!existing) throw new AppError('Purchase order not found.', 404);
  if (existing.status !== 'PENDING_ACCOUNTS') {
    throw new AppError('Only POs pending Accounts can be rejected.', 400);
  }

  const po = await prisma.purchaseOrder.update({
    where: { id },
    data: { status: 'REJECTED', rejectionReason: reason, confirmedById: userId, confirmedAt: new Date() },
    include: poInclude,
  });
  // Back with MSP TL to fix and resubmit
  await refreshLeadPoStage(existing.leadId);
  await prisma.activityLog.create({
    data: { leadId: existing.leadId, userId, action: `PO ${existing.poNumber} rejected by Accounts`, details: reason },
  });
  // the PO's author, and every MSP TL (an Admin may have drafted it)
  await notifyUsers([existing.createdById, ...(await activeUserIds('MSP_TL'))], userId, {
    title: 'PO sent back by Accounts',
    message: `${existing.poNumber} needs changes: ${reason}`,
    type: 'PO_REJECTED',
    link: `/purchase-orders/${id}`,
  });

  return po;
}

// ---------------------------------------------------------------- Sales: send to vendor

export async function markPurchaseOrderSent(id: string, userId: string, note?: string) {
  const existing = await prisma.purchaseOrder.findUnique({ where: { id } });
  if (!existing) throw new AppError('Purchase order not found.', 404);
  if (existing.status !== 'CONFIRMED') {
    // The core rule of the flow: nothing goes to the vendor without Accounts
    throw new AppError('A PO can be sent to the vendor only after Accounts confirms it.', 400);
  }

  const po = await prisma.purchaseOrder.update({
    where: { id },
    data: { status: 'SENT_TO_VENDOR', sentById: userId, sentAt: new Date() },
    include: poInclude,
  });
  await refreshLeadPoStage(existing.leadId);

  await prisma.activityLog.create({
    data: {
      leadId: existing.leadId,
      userId,
      action: note ? `PO ${existing.poNumber} sent to vendor (${note})` : `PO ${existing.poNumber} sent to vendor`,
    },
  });
  // Accounts records the vendor's invoice (our PINV number) when it arrives, then pays it
  await notifyRole('ACCOUNTS', userId, {
    title: 'PO sent to vendor',
    message: `${existing.poNumber} went to the vendor — record the vendor invoice when it arrives, and raise the customer invoice`,
    type: 'VENDOR_BILL',
    link: '/accounts?side=vendors&view=ready',
  });
  // the MSP TL who built the PO hears that it went out
  await notifyUsers([existing.createdById], userId, {
    title: 'PO sent to vendor',
    message: `${existing.poNumber} has gone to the vendor`,
    type: 'PO_SENT',
    link: `/purchase-orders/${id}`,
  });

  return prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: poInclude });
}

/** The one PO document (HTML) — used by the print page and the vendor email */
async function buildPoDocument(id: string, intro?: string) {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: { vendor: true },
  });
  if (!po) throw new AppError('Purchase order not found.', 404);
  const company = await prisma.companySettings.findUnique({ where: { id: 1 } });
  if (!company) throw new AppError('Set your company details in Settings first.', 400);

  const html = renderPoDocument({
    poNumber: po.poNumber,
    poDate: po.confirmedAt ?? po.createdAt,
    status: po.status,
    company,
    vendor: po.vendor,
    items: po.items as unknown as PoLine[],
    gstType: po.gstType,
    subtotal: po.subtotal,
    cgstAmount: po.cgstAmount,
    sgstAmount: po.sgstAmount,
    igstAmount: po.igstAmount,
    totalAmount: po.totalAmount,
    deliveryAddress: po.deliveryAddress,
    expectedDeliveryDate: po.expectedDeliveryDate,
    notes: po.notes,
    intro,
  });
  return { po, company, html };
}

export async function getPoDocument(id: string) {
  const { html } = await buildPoDocument(id);
  return { html };
}

export async function emailPurchaseOrder(
  id: string,
  userId: string,
  options: { recipient?: string; previewOnly?: boolean } = {}
) {
  const status = (await prisma.purchaseOrder.findUnique({ where: { id }, select: { status: true } }))?.status;
  if (!status) throw new AppError('Purchase order not found.', 404);
  if (status !== 'CONFIRMED' && status !== 'SENT_TO_VENDOR') {
    throw new AppError('A PO can be sent to the vendor only after Accounts confirms it.', 400);
  }
  const sender = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  if (!sender) throw new AppError('Sender not found.', 404);

  // Same document as the print page, with a short covering note on top
  const { po, company, html } = await buildPoDocument(
    id,
    `Dear Sir/Madam,\n\nPlease find below our Purchase Order. Kindly confirm receipt and share the dispatch date.\n\nRegards,\n${sender.name} (${sender.email})`
  );
  const recipient = options.recipient?.trim() || po.vendor.email;

  if (options.previewOnly) return { html, recipient, delivered: false, preview: true };

  const result = await sendEmail({
    to: recipient,
    subject: `Purchase Order ${po.poNumber} from ${company.name}`,
    html,
  });
  const how = `emailed to ${recipient}${result.delivered ? '' : ' — dev mode, not actually sent'}`;
  await recordEvent('EMAIL', 'EMAIL_SENT', {
    entityType: 'PurchaseOrder',
    entityId: po.id,
    entityLabel: po.poNumber,
    leadId: po.leadId,
    meta: { to: recipient, subject: `Purchase Order ${po.poNumber}`, delivered: result.delivered, vendor: po.vendor.name },
  });

  if (po.status === 'CONFIRMED') {
    await markPurchaseOrderSent(id, userId, how);
  } else {
    await prisma.activityLog.create({
      data: { leadId: po.leadId, userId, action: `PO ${po.poNumber} re-sent: ${how}` },
    });
  }

  return { html, recipient, delivered: result.delivered };
}

// ---------------------------------------------------------------- Accounts: vendor's bill

/**
 * Accounts records the vendor's invoice (PINV) after the PO goes out — see createPurchaseInvoice.
 * number/date when it arrives; amounts can be corrected until a payment is recorded.
 */
// ── Vendor bills (purchase invoices) ─────────────────────────────────────────
// Recorded by Accounts against a PO that went to the vendor — our own number
// (PINV/FY/NNNN), the lines/quantities the vendor billed at the PO buying rates,
// optionally the vendor's own invoice no. Partial billing allowed, over-billing blocked.

/** A PO's lines in bill form (buying rate; the customer rate never leaves the PO) */
function poBillLines(poItems: unknown): InvoiceLine[] {
  return (poItems as PoLine[]).map((l, lineIndex) => ({
    lineIndex,
    kind: l.kind,
    requirement: l.requirement,
    description: l.description,
    hsnCode: l.hsnCode,
    quantity: l.quantity,
    unit: l.unit,
    rate: l.rate,
    gstPercent: l.gstPercent,
    taxableAmount: l.taxableAmount,
    gstAmount: l.gstAmount,
    total: l.total,
  }));
}

/** POs sent to the vendor that still have quantities not billed */
export async function listReadyToBill() {
  const pos = await prisma.purchaseOrder.findMany({
    where: { status: 'SENT_TO_VENDOR' },
    include: {
      vendor: { select: { id: true, name: true, gstNumber: true, creditDays: true } },
      lead: { select: { id: true, companyName: true } },
      purchaseInvoices: { select: { items: true } },
    },
    orderBy: { sentAt: 'asc' },
  });
  return pos
    .map(({ purchaseInvoices, items, lead, ...po }) => {
      const lines = poBillLines(items);
      const billed = billedQuantities(lines, purchaseInvoices);
      const remaining = lines.map((l, i) => round2(l.quantity - billed[i]));
      const remainingValue = round2(
        lines.reduce((a, l, i) => a + remaining[i] * l.rate * (1 + l.gstPercent / 100), 0)
      );
      return {
        id: po.id,
        poNumber: po.poNumber,
        sentAt: po.sentAt,
        gstType: po.gstType,
        vendor: po.vendor,
        lead, // internal reference only — never on anything sent to the vendor
        lines,
        billed,
        remaining,
        remainingValue,
        billCount: purchaseInvoices.length,
      };
    })
    .filter((p) => p.remaining.some((r) => r > 0));
}

/** Locked per PO: two clicks can't both pass the "how much is left to bill" check */
export async function createPurchaseInvoice(
  purchaseOrderId: string,
  input: Parameters<typeof createPurchaseInvoiceLocked>[1],
  userId: string
) {
  return withLock(`bill:po:${purchaseOrderId}`, () => createPurchaseInvoiceLocked(purchaseOrderId, input, userId));
}

async function createPurchaseInvoiceLocked(
  purchaseOrderId: string,
  input: {
    invoiceDate: string;
    dueDate?: string;
    vendorInvoiceNumber?: string;
    lines: { lineIndex: number; quantity: number; rate?: number }[];
    notes?: string;
  },
  userId: string
) {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id: purchaseOrderId },
    include: { purchaseInvoices: { select: { items: true } }, vendor: { select: { creditDays: true } } },
  });
  if (!po) throw new AppError('Purchase order not found.', 404);
  if (po.status !== 'SENT_TO_VENDOR') {
    throw new AppError('A vendor invoice can be recorded once the PO has been sent to the vendor.', 400);
  }

  const allLines = poBillLines(po.items);
  const billed = billedQuantities(allLines, po.purchaseInvoices);
  const lines = input.lines.filter((l) => l.quantity > 0);
  if (lines.length === 0) throw new AppError('Bill at least one line.', 400);
  for (const l of lines) {
    const line = allLines[l.lineIndex];
    if (!line) throw new AppError(`Line ${l.lineIndex + 1} does not exist on the PO.`, 400);
    const remaining = round2(line.quantity - billed[l.lineIndex]);
    if (l.quantity > remaining + 1e-9) {
      throw new AppError(`"${line.description}": only ${remaining} ${line.unit} left to bill.`, 400);
    }
  }

  const vendorInvoiceNumber = input.vendorInvoiceNumber?.trim() || null;
  if (vendorInvoiceNumber) {
    const duplicate = await prisma.purchaseInvoice.findFirst({ where: { vendorId: po.vendorId, vendorInvoiceNumber } });
    if (duplicate) throw new AppError(`Vendor invoice ${vendorInvoiceNumber} is already recorded as ${duplicate.billNumber}.`, 409);
  }

  for (const l of lines) {
    if (l.rate !== undefined && !(l.rate > 0)) throw new AppError(`"${allLines[l.lineIndex].description}": enter the rate the vendor billed.`, 400);
  }
  const calc = invoiceLines(allLines, lines, po.gstType);
  // billed above the PO's buying rate on any line → Admin approves before it can be paid
  const above = calc.items.filter((l) => l.poRate !== undefined && l.rate > l.poRate);
  const needsApproval = above.length > 0;
  const invoiceDate = new Date(input.invoiceDate);

  const bill = await createWithFyNumber(
    'PINV',
    invoiceDate,
    async (startsWith) =>
      (
        await prisma.purchaseInvoice.findFirst({
          where: { billNumber: { startsWith } },
          orderBy: { billNumber: 'desc' },
          select: { billNumber: true },
        })
      )?.billNumber ?? null,
    (billNumber) =>
      prisma.purchaseInvoice.create({
        data: {
          billNumber,
          purchaseOrderId,
          vendorId: po.vendorId,
          vendorInvoiceNumber,
          items: calc.items as unknown as object,
          invoiceDate,
          // no due date given → bill date + the vendor's credit period
          dueDate: input.dueDate
            ? new Date(input.dueDate)
            : po.vendor.creditDays != null
              ? new Date(invoiceDate.getTime() + po.vendor.creditDays * 86_400_000)
              : null,
          taxableAmount: calc.subtotal,
          gstType: po.gstType,
          cgstAmount: calc.cgstAmount,
          sgstAmount: calc.sgstAmount,
          igstAmount: calc.igstAmount,
          totalAmount: calc.totalAmount,
          notes: input.notes || null,
          approvalStatus: needsApproval ? 'PENDING' : 'NOT_NEEDED',
          createdById: userId,
        },
      }),
    'billNumber'
  );

  await prisma.activityLog.create({
    data: {
      leadId: po.leadId,
      userId,
      action: `Vendor invoice ${bill.billNumber}${vendorInvoiceNumber ? ` (vendor no. ${vendorInvoiceNumber})` : ''} recorded for ${po.poNumber} (${calc.totalAmount})`,
      ...(needsApproval
        ? { details: `Billed above the PO rate on ${above.length} line(s) — waiting for Admin approval.` }
        : {}),
    },
  });
  if (needsApproval) {
    const extra = round2(above.reduce((a, l) => a + (l.rate - (l.poRate ?? l.rate)) * l.quantity, 0));
    await notifyRole('ADMIN', userId, {
      title: 'Vendor invoice above PO rate',
      message: `${bill.billNumber} for ${po.poNumber}: billed ₹${extra.toLocaleString('en-IN')} more than the PO (excl. GST) — approve or reject it.`,
      type: 'VENDOR_BILL_APPROVAL',
      link: '/accounts?side=vendors&view=bills&status=AWAITING_APPROVAL',
    });
  }
  return bill;
}

/** Admin: accept or turn down a vendor invoice billed above the PO's buying rates */
export async function decidePurchaseInvoice(id: string, userId: string, approve: boolean, reason?: string) {
  const bill = await prisma.purchaseInvoice.findUnique({
    where: { id },
    include: { purchaseOrder: { select: { leadId: true, poNumber: true } } },
  });
  if (!bill) throw new AppError('Vendor bill not found.', 404);
  if (bill.approvalStatus !== 'PENDING') throw new AppError('This vendor invoice is not waiting for approval.', 400);
  if (!approve && !reason?.trim()) throw new AppError('Give a reason for rejecting.', 400);

  const updated = await prisma.purchaseInvoice.update({
    where: { id },
    data: {
      approvalStatus: approve ? 'APPROVED' : 'REJECTED',
      approvalById: userId,
      approvalAt: new Date(),
      approvalNote: approve ? null : reason!.trim(),
    },
  });
  await prisma.activityLog.create({
    data: {
      leadId: bill.purchaseOrder.leadId,
      userId,
      action: `Vendor invoice ${bill.billNumber} ${approve ? 'approved' : 'rejected'} (above PO rate)`,
      ...(approve ? {} : { details: reason }),
    },
  });
  await notifyUsers([bill.createdById, ...(await activeUserIds('ACCOUNTS'))], userId, {
    title: approve ? 'Vendor invoice approved' : 'Vendor invoice rejected',
    message: approve
      ? `${bill.billNumber} (above the PO rate) is approved — it can be paid now.`
      : `${bill.billNumber} was rejected: ${reason}. Ask the vendor for a corrected invoice, then delete this one and record the new one.`,
    type: approve ? 'VENDOR_BILL' : 'PO_REJECTED',
    link: '/accounts?side=vendors&view=bills',
  });
  return updated;
}

/** Details only — amounts come from the billed lines (corrections: credit/debit note, or delete while unpaid) */
export async function updatePurchaseInvoice(
  id: string,
  input: {
    vendorInvoiceNumber?: string;
    invoiceDate?: string;
    dueDate?: string;
    notes?: string;
  },
  userId: string
) {
  const bill = await prisma.purchaseInvoice.findUnique({
    where: { id },
    include: { purchaseOrder: { select: { leadId: true, poNumber: true } } },
  });
  if (!bill) throw new AppError('Vendor bill not found.', 404);

  if (input.vendorInvoiceNumber) {
    const duplicate = await prisma.purchaseInvoice.findFirst({
      where: { vendorId: bill.vendorId, vendorInvoiceNumber: input.vendorInvoiceNumber, id: { not: id } },
    });
    if (duplicate) throw new AppError(`Vendor invoice ${input.vendorInvoiceNumber} is already recorded as ${duplicate.billNumber}.`, 409);
  }

  const data: Record<string, unknown> = {};
  if (input.vendorInvoiceNumber !== undefined) data.vendorInvoiceNumber = input.vendorInvoiceNumber || null;
  if (input.invoiceDate) data.invoiceDate = new Date(input.invoiceDate);
  if (input.dueDate !== undefined) data.dueDate = input.dueDate ? new Date(input.dueDate) : null;
  if (input.notes !== undefined) data.notes = input.notes || null;

  const updated = await prisma.purchaseInvoice.update({
    where: { id },
    data,
    include: { createdBy: { select: userSelect } },
  });
  await prisma.activityLog.create({
    data: {
      leadId: bill.purchaseOrder.leadId,
      userId,
      action: `Vendor invoice ${bill.billNumber} updated${input.vendorInvoiceNumber ? ` (vendor no. ${input.vendorInvoiceNumber})` : ''}`,
    },
  });
  return updated;
}

/** Undo a wrongly recorded bill — only while nothing is paid or noted against it */
export async function deletePurchaseInvoice(id: string, userId: string) {
  const bill = await prisma.purchaseInvoice.findUnique({
    where: { id },
    include: {
      allocations: { select: { id: true } },
      adjustmentNotes: { select: { id: true } },
      purchaseOrder: { select: { leadId: true } },
    },
  });
  if (!bill) throw new AppError('Vendor bill not found.', 404);
  if (bill.allocations.length || bill.adjustmentNotes.length) {
    throw new AppError('This bill has payments or notes against it and cannot be deleted — use a credit note.', 400);
  }
  await prisma.$transaction([
    prisma.attachment.deleteMany({ where: { entityType: 'PURCHASE_INVOICE', entityId: id } }),
    prisma.purchaseInvoice.delete({ where: { id } }),
  ]);
  await prisma.activityLog.create({
    data: { leadId: bill.purchaseOrder.leadId, userId, action: `Vendor invoice ${bill.billNumber} deleted` },
  });
}
