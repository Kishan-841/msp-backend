import { Router } from 'express';
import { z } from 'zod';
import { authenticate, authorize } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { sendCreated, sendSuccess } from '../utils/ApiResponse.js';
import * as catalog from '../services/catalog.service.js';

// Product catalogue — everyone reads it; Admin / MSP TL change it (Products page)
const router = Router();
router.use(authenticate);

const name = z.string().trim().min(1, 'Enter a name').max(120);
const manage = authorize('MSP_TL'); // Admin passes every authorize()

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const all = req.query.includeInactive === 'true' && (req.user!.role === 'ADMIN' || req.user!.role === 'MSP_TL');
    sendSuccess(res, await catalog.getCatalog(all), 'Catalogue retrieved');
  })
);

router.post(
  '/types',
  manage,
  asyncHandler(async (req, res) => {
    const input = z.object({ category: z.enum(['HARDWARE', 'SOFTWARE']), name }).parse(req.body);
    sendCreated(res, await catalog.createType(input), 'Product type added');
  })
);
router.put(
  '/types/:id',
  manage,
  asyncHandler(async (req, res) => {
    const input = z.object({ name: name.optional(), isActive: z.boolean().optional() }).parse(req.body);
    sendSuccess(res, await catalog.updateType(String(req.params.id), input), 'Product type updated');
  })
);

router.post(
  '/brands',
  manage,
  asyncHandler(async (req, res) => {
    sendCreated(res, await catalog.createBrand(z.object({ name }).parse(req.body)), 'Brand added');
  })
);
router.put(
  '/brands/:id',
  manage,
  asyncHandler(async (req, res) => {
    const input = z.object({ name: name.optional(), isActive: z.boolean().optional() }).parse(req.body);
    sendSuccess(res, await catalog.updateBrand(String(req.params.id), input), 'Brand updated');
  })
);

const brandRef = { brandId: z.uuid().optional(), brandName: z.string().trim().max(120).optional() };
router.post(
  '/models',
  manage,
  asyncHandler(async (req, res) => {
    const input = z.object({ productTypeId: z.uuid(), name, ...brandRef }).parse(req.body);
    sendCreated(res, await catalog.createModel(input, req.user!.id), 'Model added');
  })
);
router.put(
  '/models/:id',
  manage,
  asyncHandler(async (req, res) => {
    const input = z.object({ name: name.optional(), isActive: z.boolean().optional(), ...brandRef }).parse(req.body);
    sendSuccess(res, await catalog.updateModel(String(req.params.id), input), 'Model updated');
  })
);

export default router;
