import { prisma } from '../lib/prisma.js';
import type { QuoteRequirement } from '../utils/quoteCalc.js';

// Brand-wise value: for every live deal (each lead's latest quote per order, not rejected, lead
// not dropped), the value excl. GST of the quote lines of each brand — split into open
// (quote in progress) and won (customer accepted) — and how many leads that is.
// A line's brand: the catalogue model it came from, else its "Make" matched to a brand name.
// Services and lines with no known brand are grouped as "No brand".

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export async function brandSummary() {
  const [quotes, models, brands] = await Promise.all([
    prisma.quote.findMany({
      where: { status: { not: 'REJECTED' }, lead: { droppedAt: null } },
      select: { leadId: true, orderNo: true, status: true, createdAt: true, items: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.material.findMany({ select: { id: true, brandId: true } }),
    prisma.brand.findMany({ select: { id: true, name: true } }),
  ]);

  // the latest quote of each lead's order is the deal's current value
  const latest = new Map<string, (typeof quotes)[number]>();
  for (const q of quotes) {
    const key = `${q.leadId}:${q.orderNo}`;
    if (!latest.has(key)) latest.set(key, q);
  }

  const modelBrand = new Map(models.map((m) => [m.id, m.brandId]));
  const brandByName = new Map(brands.map((b) => [b.name.toLowerCase(), b]));
  const brandById = new Map(brands.map((b) => [b.id, b]));
  const rows = new Map<
    string,
    { id: string | null; name: string; open: number; won: number; leads: Set<string>; openLeads: Set<string>; wonLeads: Set<string> }
  >();
  const row = (id: string | null, name: string) => {
    const key = id ?? 'none';
    if (!rows.has(key)) rows.set(key, { id, name, open: 0, won: 0, leads: new Set(), openLeads: new Set(), wonLeads: new Set() });
    return rows.get(key)!;
  };

  for (const q of latest.values()) {
    const won = q.status === 'ACCEPTED';
    for (const req of (q.items as unknown as QuoteRequirement[]) ?? []) {
      for (const it of req.items ?? []) {
        const viaModel = it.materialId ? modelBrand.get(it.materialId) : undefined;
        const brand = (viaModel && brandById.get(viaModel)) || brandByName.get((it.make ?? '').trim().toLowerCase());
        const r = brand ? row(brand.id, brand.name) : row(null, 'No brand');
        if (won) r.won += it.taxableAmount;
        else r.open += it.taxableAmount;
        r.leads.add(q.leadId);
        (won ? r.wonLeads : r.openLeads).add(q.leadId);
      }
      const services = (req.services ?? []).reduce((a, s) => a + s.taxableAmount, 0);
      if (services > 0) {
        const r = row(null, 'No brand');
        if (won) r.won += services;
        else r.open += services;
        r.leads.add(q.leadId);
        (won ? r.wonLeads : r.openLeads).add(q.leadId);
      }
    }
  }

  const list = [...rows.values()]
    .map((r) => ({
      brandId: r.id,
      brand: r.name,
      openValue: round2(r.open),
      wonValue: round2(r.won),
      totalValue: round2(r.open + r.won),
      leads: r.leads.size,
      openLeads: r.openLeads.size,
      wonLeads: r.wonLeads.size,
    }))
    // real brands by value, "No brand" last
    .sort((a, b) => (a.brandId === null ? 1 : b.brandId === null ? -1 : b.totalValue - a.totalValue));
  return {
    brands: list,
    totals: {
      openValue: round2(list.reduce((a, r) => a + r.openValue, 0)),
      wonValue: round2(list.reduce((a, r) => a + r.wonValue, 0)),
    },
  };
}
