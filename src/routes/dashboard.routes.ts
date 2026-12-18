import { Router } from 'express';
import * as dashboardController from '../controllers/dashboard.controller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();
router.use(authenticate);

router.get('/overview', dashboardController.overview);
router.get('/funnel', dashboardController.funnel);
router.get('/activity', dashboardController.activity);
router.get('/distribution', dashboardController.distribution);
router.get('/team', authorize('ADMIN', 'MSP_TL'), dashboardController.team);
// buying vs selling — never for Sales / Accounts
router.get('/profit', authorize('ADMIN', 'MSP_TL'), dashboardController.profit);
// value of open / won deals per brand (latest quote of each lead)
router.get('/brands', authorize('ADMIN', 'MSP_TL'), dashboardController.brands);
// vendor invoices whose credit period ends within 10 days (or has ended) and aren't paid
router.get('/vendor-dues', authorize('ADMIN', 'ACCOUNTS'), dashboardController.vendorDues);
router.get('/user/:userId', dashboardController.userDetail);

export default router;
