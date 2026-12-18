import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { authenticate, authorize } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../middleware/errorHandler.js';
import { auditContextMiddleware } from '../lib/auditContext.js';
import { sendSuccess } from '../utils/ApiResponse.js';
import * as importer from '../services/leadImport.service.js';

// Import old leads from Excel — Admin / MSP TL (mounted at /api/v1/leads/import)
const router = Router();
router.use(authenticate, authorize('MSP_TL'));

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const upload = multer({
  storage: multer.memoryStorage(), // read in memory, never stored
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype === XLSX || file.originalname.toLowerCase().endsWith('.xlsx');
    if (ok) cb(null, true);
    else cb(new AppError('Upload the Excel template (.xlsx).', 400));
  },
});
const fileOf = (req: Request) => {
  if (!req.file) throw new AppError('Choose the Excel file to upload.', 400);
  return req.file.buffer;
};
const sendXlsx = (res: Response, name: string, buf: Buffer) => {
  res.setHeader('Content-Type', XLSX);
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(buf);
};

router.get(
  '/template',
  asyncHandler(async (_req, res) => sendXlsx(res, 'lead-import-template.xlsx', await importer.buildTemplate()))
);

// multer reads the upload from a stream — re-enter the request's audit context after it
router.post(
  '/preview',
  upload.single('file'),
  auditContextMiddleware,
  asyncHandler(async (req, res) => sendSuccess(res, await importer.previewImport(fileOf(req), req.user!), 'File checked'))
);

router.post(
  '/',
  upload.single('file'),
  auditContextMiddleware,
  asyncHandler(async (req, res) => {
    const result = await importer.importLeads(fileOf(req), req.user!);
    sendSuccess(res, result, `${result.imported} lead${result.imported === 1 ? '' : 's'} imported`);
  })
);

router.post(
  '/errors',
  upload.single('file'),
  auditContextMiddleware,
  asyncHandler(async (req, res) => sendXlsx(res, 'lead-import-problems.xlsx', await importer.errorReport(fileOf(req), req.user!)))
);

export default router;
