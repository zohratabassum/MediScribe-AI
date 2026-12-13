import { Router } from 'express';
import { requireAuth, requireVerifiedDoctor } from '../middleware/auth.js';

const router = Router();
const DEFAULT_RESULT_LIMIT = 8;
const MAX_RESULT_LIMIT = 10;
const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 80;

router.get('/status', requireAuth, requireVerifiedDoctor, (req, res) => {
  return res.json({
    catalog: req.app.locals.medicineCatalog.getPublicState()
  });
});

router.get('/search', requireAuth, requireVerifiedDoctor, async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const query = req.query.q;
  if (typeof query !== 'string') {
    return res.status(400).json({ error: 'A single medicine query is required' });
  }

  const trimmedQuery = query.trim();
  const queryLength = [...trimmedQuery].length;
  if (queryLength < MIN_QUERY_LENGTH || queryLength > MAX_QUERY_LENGTH) {
    return res.status(400).json({
      error: `Medicine query must contain between ${MIN_QUERY_LENGTH} and ${MAX_QUERY_LENGTH} characters`
    });
  }

  let limit = DEFAULT_RESULT_LIMIT;
  if (req.query.limit !== undefined) {
    if (typeof req.query.limit !== 'string' || !/^\d+$/u.test(req.query.limit)) {
      return res.status(400).json({ error: `limit must be an integer from 1 to ${MAX_RESULT_LIMIT}` });
    }
    limit = Number(req.query.limit);
    if (limit < 1 || limit > MAX_RESULT_LIMIT) {
      return res.status(400).json({ error: `limit must be an integer from 1 to ${MAX_RESULT_LIMIT}` });
    }
  }

  let matcher;
  try {
    matcher = await req.app.locals.medicineCatalog.getMatcher();
  } catch {
    return res.status(503).json({
      error: 'Medicine search is temporarily unavailable',
      catalog: req.app.locals.medicineCatalog.getPublicState()
    });
  }

  let result;
  try {
    result = matcher.search(trimmedQuery, limit);
  } catch (error) {
    return next(error);
  }
  return res.json({
    ...result,
    catalog: req.app.locals.medicineCatalog.getPublicState()
  });
});

export default router;
