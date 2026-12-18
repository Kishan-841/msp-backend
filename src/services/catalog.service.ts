import { prisma } from '../lib/prisma.js';
import { withoutAudit } from '../lib/auditContext.js';
import { AppError } from '../middleware/errorHandler.js';
import type { LeadCategory } from '../generated/prisma/client.js';

// Product catalogue: Category → Product type → Brand → Model.
//   Hardware → Access Point → TP-Link → EAP225
// Admin / MSP TL manage it on the Products page; everyone reads it (lead form, categorise,
// requirement picker, quote builder, Excel import). Nothing is deleted — deactivate instead,
// so leads and quotes that used a name keep it.

/** The types the app started with — loaded once into an empty catalogue */
const STARTING_TYPES: Record<LeadCategory, string[]> = {
  HARDWARE: ['Firewall', 'Access Point', 'Servers', 'Switches', 'Routers', 'NAS'],
  SOFTWARE: ['Cloud'],
};

const clean = (s: string) => s.trim().replace(/\s+/g, ' ');

/**
 * Runs at startup, idempotent: fills an empty catalogue with the starting types, and links
 * catalogue models saved before this (product / brand as text) to their type and brand.
 */
export async function syncCatalog() {
  await withoutAudit(async () => {
    if ((await prisma.productType.count()) === 0) {
      for (const [category, names] of Object.entries(STARTING_TYPES) as [LeadCategory, string[]][]) {
        for (const [i, name] of names.entries()) {
          await prisma.productType.create({ data: { category, name, sortOrder: i } });
        }
      }
    }
    const unlinked = await prisma.material.findMany({
      where: { OR: [{ productTypeId: null }, { brandId: null, brand: { not: null } }] },
    });
    for (const m of unlinked) {
      let type = await prisma.productType.findFirst({ where: { name: { equals: m.product, mode: 'insensitive' } } });
      if (!type) type = await prisma.productType.create({ data: { category: m.category, name: clean(m.product), sortOrder: 99 } });
      let brandId: string | null = null;
      if (m.brand?.trim()) {
        const name = clean(m.brand);
        const brand =
          (await prisma.brand.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } })) ??
          (await prisma.brand.create({ data: { name } }));
        brandId = brand.id;
      }
      await prisma.material.update({ where: { id: m.id }, data: { productTypeId: type.id, ...(brandId ? { brandId } : {}) } });
    }
  });
}

// ── Read ──────────────────────────────────────────────────────────────────────

export async function getCatalog(includeInactive = false) {
  const active = includeInactive ? {} : { isActive: true };
  const [types, brands] = await Promise.all([
    prisma.productType.findMany({
      where: active,
      orderBy: [{ category: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        models: {
          where: active,
          orderBy: [{ brand: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true, isActive: true, brandRef: { select: { id: true, name: true, isActive: true } } },
        },
      },
    }),
    prisma.brand.findMany({
      where: active,
      orderBy: { name: 'asc' },
      include: { _count: { select: { models: true } } },
    }),
  ]);
  return {
    types: types.map((t) => ({
      id: t.id,
      category: t.category,
      name: t.name,
      isActive: t.isActive,
      models: t.models.map((m) => ({ id: m.id, name: m.name, isActive: m.isActive, brand: m.brandRef })),
    })),
    brands: brands.map((b) => ({ id: b.id, name: b.name, isActive: b.isActive, models: b._count.models })),
  };
}

/** Active product-type names per category (Excel import, validation) */
export async function typeNames(): Promise<Record<LeadCategory, string[]>> {
  const types = await prisma.productType.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
  return {
    HARDWARE: types.filter((t) => t.category === 'HARDWARE').map((t) => t.name),
    SOFTWARE: types.filter((t) => t.category === 'SOFTWARE').map((t) => t.name),
  };
}

// ── Product types ─────────────────────────────────────────────────────────────

async function assertTypeNameFree(name: string, exceptId?: string) {
  const clash = await prisma.productType.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (clash) throw new AppError(`There is already a product type called "${clash.name}".`, 409);
}

export async function createType(input: { category: LeadCategory; name: string }) {
  const name = clean(input.name);
  if (!name) throw new AppError('Enter a name.', 400);
  await assertTypeNameFree(name);
  const last = await prisma.productType.findFirst({ where: { category: input.category }, orderBy: { sortOrder: 'desc' } });
  return prisma.productType.create({ data: { category: input.category, name, sortOrder: (last?.sortOrder ?? -1) + 1 } });
}

/** Rename / (de)activate. A rename carries over to models and to leads that picked the type. */
export async function updateType(id: string, input: { name?: string; isActive?: boolean }) {
  const type = await prisma.productType.findUnique({ where: { id } });
  if (!type) throw new AppError('Product type not found.', 404);
  const name = input.name !== undefined ? clean(input.name) : undefined;
  if (name !== undefined && !name) throw new AppError('Enter a name.', 400);
  if (name && name !== type.name) {
    await assertTypeNameFree(name, id);
    await prisma.material.updateMany({ where: { productTypeId: id }, data: { product: name } });
    // leads keep product types by name in `subcategory`
    await prisma.$executeRaw`UPDATE "Lead" SET "subcategory" = array_replace("subcategory", ${type.name}, ${name}) WHERE ${type.name} = ANY("subcategory")`;
  }
  return prisma.productType.update({
    where: { id },
    data: { ...(name ? { name } : {}), ...(input.isActive !== undefined ? { isActive: input.isActive } : {}) },
  });
}

// ── Brands ────────────────────────────────────────────────────────────────────

async function findOrCreateBrand(nameIn: string) {
  const name = clean(nameIn);
  if (!name) throw new AppError('Enter a brand.', 400);
  const existing = await prisma.brand.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
  if (existing) {
    if (!existing.isActive) return prisma.brand.update({ where: { id: existing.id }, data: { isActive: true } });
    return existing;
  }
  return prisma.brand.create({ data: { name } });
}

export async function createBrand(input: { name: string }) {
  const name = clean(input.name);
  const clash = await prisma.brand.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
  if (clash?.isActive) throw new AppError(`"${clash.name}" is already a brand.`, 409);
  return findOrCreateBrand(name);
}

export async function updateBrand(id: string, input: { name?: string; isActive?: boolean }) {
  const brand = await prisma.brand.findUnique({ where: { id } });
  if (!brand) throw new AppError('Brand not found.', 404);
  const name = input.name !== undefined ? clean(input.name) : undefined;
  if (name !== undefined && !name) throw new AppError('Enter a name.', 400);
  if (name && name !== brand.name) {
    const clash = await prisma.brand.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, id: { not: id } } });
    if (clash) throw new AppError(`"${clash.name}" is already a brand.`, 409);
    await prisma.material.updateMany({ where: { brandId: id }, data: { brand: name } });
  }
  return prisma.brand.update({
    where: { id },
    data: { ...(name ? { name } : {}), ...(input.isActive !== undefined ? { isActive: input.isActive } : {}) },
  });
}

// ── Models ────────────────────────────────────────────────────────────────────

export async function createModel(input: { productTypeId: string; brandId?: string; brandName?: string; name: string }, userId: string) {
  const type = await prisma.productType.findUnique({ where: { id: input.productTypeId } });
  if (!type) throw new AppError('Product type not found.', 404);
  const name = clean(input.name);
  if (!name) throw new AppError('Enter the model name.', 400);
  const brand = input.brandId
    ? await prisma.brand.findUnique({ where: { id: input.brandId } })
    : input.brandName
      ? await findOrCreateBrand(input.brandName)
      : null;
  if (!brand) throw new AppError('Pick or enter the brand.', 400);

  const clash = await prisma.material.findFirst({ where: { product: type.name, name: { equals: name, mode: 'insensitive' } } });
  if (clash) {
    if (clash.isActive) throw new AppError(`"${clash.name}" is already under ${type.name}.`, 409);
    return prisma.material.update({
      where: { id: clash.id },
      data: { isActive: true, name, brandId: brand.id, brand: brand.name, productTypeId: type.id },
    });
  }
  return prisma.material.create({
    data: {
      category: type.category,
      product: type.name,
      productTypeId: type.id,
      name,
      brand: brand.name,
      brandId: brand.id,
      createdById: userId,
    },
  });
}

export async function updateModel(id: string, input: { name?: string; brandId?: string; brandName?: string; isActive?: boolean }) {
  const model = await prisma.material.findUnique({ where: { id } });
  if (!model) throw new AppError('Model not found.', 404);
  const data: Record<string, unknown> = {};
  if (input.name !== undefined) {
    const name = clean(input.name);
    if (!name) throw new AppError('Enter the model name.', 400);
    const clash = await prisma.material.findFirst({
      where: { product: model.product, name: { equals: name, mode: 'insensitive' }, id: { not: id } },
    });
    if (clash) throw new AppError(`"${clash.name}" is already under ${model.product}.`, 409);
    data.name = name;
  }
  if (input.brandId || input.brandName) {
    const brand = input.brandId
      ? await prisma.brand.findUnique({ where: { id: input.brandId } })
      : await findOrCreateBrand(input.brandName!);
    if (!brand) throw new AppError('Brand not found.', 404);
    data.brandId = brand.id;
    data.brand = brand.name;
  }
  if (input.isActive !== undefined) data.isActive = input.isActive;
  return prisma.material.update({ where: { id }, data });
}
