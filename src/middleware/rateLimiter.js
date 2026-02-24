'use strict';

const rateLimit = require('express-rate-limit');

// Applied to /api/check/* — keyed per API key so one game can't starve others
const gameApiLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 60_000,
  max:      parseInt(process.env.RATE_LIMIT_MAX)        || 100,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { error: 'Rate limit exceeded. Please slow down your requests.' },
  keyGenerator: (req) => req.headers['x-api-key'] || req.ip,
});

// Applied to /admin/* — stricter ceiling, keyed per IP
const adminLimiter = rateLimit({
  windowMs: 60_000,
  max:      60,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { error: 'Too many admin requests. Please try again later.' },
});

module.exports = { gameApiLimiter, adminLimiter };
