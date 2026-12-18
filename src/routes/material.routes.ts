import { Router } from 'express';
import * as materialController from '../controllers/material.controller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Sales / MSP TL browse catalogue models while picking a requirement. Only Admin / MSP TL add
// them (the Products page manages the catalogue — Sales picks from it).
router.use(authenticate, authorize('SALES', 'MSP_TL'));
router.get('/', materialController.list);
router.post('/', authorize('MSP_TL'), materialController.create);

export default router;
