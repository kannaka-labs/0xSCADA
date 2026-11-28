/**
 * Security middleware
 */
import type { Request, Response, NextFunction } from 'express';
import { framePolicy, type FramePolicy } from '../config/deployment';

const DEVELOPMENT_CSP =
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com; connect-src 'self' ws://localhost:* wss://localhost:*";

// `default-src 'self'` already covers what the built client needs: its
// scripts and stylesheets are same-origin files, and a same-origin `ws:` or
// `wss:` URL matches `'self'` for connect-src. It does not cover inline
// `<style>` or `<script>` blocks, so the client ships none.
const PRODUCTION_CSP = "default-src 'self'";

/**
 * Build the header middleware for one framing policy. The policy is resolved
 * once, at construction, so a malformed FRAME_ANCESTORS stops startup instead
 * of failing on the first request.
 */
export function createSecurityHeaders(policy: FramePolicy = framePolicy()) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (policy.xFrameOptions) {
      res.setHeader('X-Frame-Options', policy.xFrameOptions);
    }
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    // Relaxed CSP in dev for Vite HMR + inline scripts/styles
    const base = process.env.NODE_ENV === 'development' ? DEVELOPMENT_CSP : PRODUCTION_CSP;
    // `frame-ancestors` does not fall back to `default-src`, so it is only
    // present when a framing policy was configured.
    res.setHeader(
      'Content-Security-Policy',
      policy.frameAncestors ? `${base}; frame-ancestors ${policy.frameAncestors}` : base,
    );
    next();
  };
}

/** Default headers: framing denied, exactly as before FRAME_ANCESTORS existed. */
export const securityHeaders = createSecurityHeaders({
  xFrameOptions: 'DENY',
  frameAncestors: null,
});

interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export const rateLimit = (config: RateLimitConfig) => {
  const requests = new Map<string, number[]>();
  
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const now = Date.now();
    const windowStart = now - config.windowMs;
    
    // Get existing requests for this IP
    const ipRequests = requests.get(ip) || [];
    
    // Filter out old requests
    const recentRequests = ipRequests.filter(time => time > windowStart);
    
    if (recentRequests.length >= config.maxRequests) {
      return res.status(429).json({ error: 'Too many requests' });
    }
    
    // Add this request
    recentRequests.push(now);
    requests.set(ip, recentRequests);
    
    next();
  };
};