import type { QuoteRequirement } from './quoteCalc.js';

// What changed between two revisions of a quote, line by line. Lines are matched by
// requirement + item (make / description) or service description; a repeated line is told
// apart by its position among equals.

export type QuoteChange =
  | { type: 'added' | 'removed'; requirement: string; line: string; kind: 'ITEM' | 'SERVICE' }
  | {
      type: 'changed';
      requirement: string;
      line: string;
      kind: 'ITEM' | 'SERVICE';
      field: string; // quantity | unit | rate | gstPercent | hsnCode | buyingPrice
      from: string | number | null;
      to: string | number | null;
      internal?: boolean; // buying price — MSP TL / Admin only
    }
  | { type: 'notes'; from: string | null; to: string | null }
  | { type: 'total'; field: 'subtotal' | 'totalAmount'; from: number; to: number };

type Line = {
  key: string;
  requirement: string;
  line: string;
  kind: 'ITEM' | 'SERVICE';
  fields: Record<string, string | number | null>;
};

function flatten(reqs: QuoteRequirement[]): Line[] {
  const seen = new Map<string, number>();
  const out: Line[] = [];
  const push = (l: Omit<Line, 'key'>) => {
    const base = `${l.requirement.trim().toLowerCase()}::${l.kind}::${l.line.trim().toLowerCase()}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({ ...l, key: `${base}::${n}` });
  };
  for (const r of reqs ?? []) {
    for (const it of r.items ?? []) {
      push({
        requirement: r.name,
        line: it.description ? `${it.make} — ${it.description}` : it.make,
        kind: 'ITEM',
        fields: {
          quantity: it.quantity,
          unit: it.unit,
          rate: it.unitPrice,
          gstPercent: it.gstPercent,
          hsnCode: it.hsnCode,
          buyingPrice: it.buyingPrice ?? null,
        },
      });
    }
    for (const sv of r.services ?? []) {
      push({
        requirement: r.name,
        line: sv.description,
        kind: 'SERVICE',
        fields: { rate: sv.price, gstPercent: sv.gstPercent, buyingPrice: sv.buyingPrice ?? null },
      });
    }
  }
  return out;
}

export function diffQuote(
  before: { items: QuoteRequirement[]; notes?: string | null; subtotal: number; totalAmount: number },
  after: { items: QuoteRequirement[]; notes?: string | null; subtotal: number; totalAmount: number }
): QuoteChange[] {
  const a = flatten(before.items);
  const b = flatten(after.items);
  const aByKey = new Map(a.map((l) => [l.key, l]));
  const bByKey = new Map(b.map((l) => [l.key, l]));
  const changes: QuoteChange[] = [];

  for (const l of a) {
    if (!bByKey.has(l.key)) changes.push({ type: 'removed', requirement: l.requirement, line: l.line, kind: l.kind });
  }
  for (const l of b) {
    const old = aByKey.get(l.key);
    if (!old) {
      changes.push({ type: 'added', requirement: l.requirement, line: l.line, kind: l.kind });
      continue;
    }
    for (const field of Object.keys(l.fields)) {
      const from = old.fields[field] ?? null;
      const to = l.fields[field] ?? null;
      if (from === to) continue;
      changes.push({
        type: 'changed',
        requirement: l.requirement,
        line: l.line,
        kind: l.kind,
        field,
        from,
        to,
        ...(field === 'buyingPrice' ? { internal: true } : {}),
      });
    }
  }
  if ((before.notes ?? '') !== (after.notes ?? '')) {
    changes.push({ type: 'notes', from: before.notes ?? null, to: after.notes ?? null });
  }
  if (before.subtotal !== after.subtotal) changes.push({ type: 'total', field: 'subtotal', from: before.subtotal, to: after.subtotal });
  if (before.totalAmount !== after.totalAmount) {
    changes.push({ type: 'total', field: 'totalAmount', from: before.totalAmount, to: after.totalAmount });
  }
  return changes;
}
