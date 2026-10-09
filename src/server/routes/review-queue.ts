import type { Express } from 'express';
import { context } from '../http/context.js';
import { getReviewItem, listReviewItems, recheckReviewChange, reviewItem, ReviewQueueError, type ReviewKind } from '../review-queue.js';

export function registerReviewQueueRoutes(app: Express): void {
  app.get('/api/v1/review-queue', (req, res, next) => {
    try {
      if (Object.keys(req.query).some((key) => !['type','status','limit','cursor'].includes(key)) || Object.values(req.query).some((value) => typeof value !== 'string')) throw new ReviewQueueError('INVALID_ARGUMENT', '검토함 조회 조건을 확인하세요.');
      const { principal, scope } = context(res);
      res.json(listReviewItems(principal, scope, { type: req.query.type as string | undefined, status: req.query.status as string | undefined,
        limit: req.query.limit === undefined ? undefined : Number(req.query.limit), cursor: req.query.cursor as string | undefined }));
    } catch (error) { next(error); }
  });
  app.get('/api/v1/review-queue/:type/:id', (req, res, next) => {
    try { const { principal, scope } = context(res); res.json(getReviewItem(principal, scope, String(req.params.type) as ReviewKind, String(req.params.id))); }
    catch (error) { next(error); }
  });
  app.post('/api/v1/review-queue/change/:id/recheck', (req, res, next) => {
    try { const { principal, scope } = context(res); res.status(202).json(recheckReviewChange(principal, scope, String(req.params.id), req.body)); }
    catch (error) { next(error); }
  });
  app.patch('/api/v1/review-queue/:type/:id', (req, res, next) => {
    try { const { principal, scope } = context(res); res.json(reviewItem(principal, scope, String(req.params.type) as ReviewKind, String(req.params.id), req.body)); }
    catch (error) { next(error); }
  });
}
