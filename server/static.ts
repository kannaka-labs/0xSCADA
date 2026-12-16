/**
 * Static file serving
 */
import express from 'express';
import fs from 'fs';
import path from 'path';
import { rateLimit as expressRateLimit } from 'express-rate-limit';
import { rateLimitMiddleware } from './middleware/api-gateway';
import { normalizeBasePath, withBasePath } from '../shared/base-path';

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 200;

export interface ServeStaticOptions {
  /** URL prefix the application is served under. Defaults to `/`. */
  basePath?: string;
  /** Plant profile: land on the plant screen and answer unknown API paths with 404. */
  plantProfile?: boolean;
  /** Directory holding the built client. Defaults to `dist/client`. */
  clientPath?: string;
}

/** Written by the client build next to index.html (see vite.config.ts). */
export const BUILD_INFO_FILE = 'build-info.json';

/**
 * The prefix the client bundle was built for, or null when the build did not
 * record one. Asset URLs, the router base and API paths are fixed at build
 * time, so a bundle built for one prefix cannot be served under another.
 */
export function builtBasePath(clientPath: string): string | null {
  try {
    const info = JSON.parse(
      fs.readFileSync(path.join(clientPath, BUILD_INFO_FILE), 'utf8'),
    ) as { basePath?: unknown };
    return typeof info.basePath === 'string' ? normalizeBasePath(info.basePath) : null;
  } catch {
    return null;
  }
}

export const serveStatic = (app: express.Application, options: ServeStaticOptions = {}) => {
  const basePath = options.basePath ?? '/';
  // Rate limit for static file serving (generous limit).
  //
  // Two limiters at the same window and limit, for the reason documented on the
  // `/api/` pair in `middleware/api-gateway.ts`: `rateLimitMiddleware` is the
  // real one — it can be Redis-backed and so bounds the fleet rather than one
  // process — but it is hand-rolled, so static analysis cannot recognise it and
  // reports every handler behind it as unlimited. `express-rate-limit` is
  // modelled by CodeQL. It is per-process, so it can only ever be stricter than
  // the shared bound, never looser.
  const staticRateLimit = rateLimitMiddleware({ windowMs: WINDOW_MS, maxRequests: MAX_REQUESTS });
  const scannerVisibleLimit = expressRateLimit({
    windowMs: WINDOW_MS,
    limit: MAX_REQUESTS,
    // `rateLimitMiddleware` owns the response headers and the 429 body.
    standardHeaders: false,
    legacyHeaders: false,
  });

  // Serve built client files
  const clientPath = options.clientPath ?? path.join(process.cwd(), 'dist', 'client');

  // A bundle built for another prefix would load its HTML and then request
  // every script from the wrong path: a blank page with a healthy server
  // behind it. Refuse to start instead.
  const built = builtBasePath(clientPath);
  if (built !== null && built !== basePath) {
    throw new Error(
      `The client in ${clientPath} was built for BASE_PATH=${built} but the server ` +
      `is serving BASE_PATH=${basePath}. Rebuild with the same BASE_PATH.`,
    );
  }
  if (!fs.existsSync(path.join(clientPath, 'index.html'))) {
    console.warn(
      `[static] ${path.join(clientPath, 'index.html')} is missing; ` +
      'run "npm run build" to build the client',
    );
  }

  if (options.plantProfile) {
    // The plant screen is the landing page of the plant profile.
    app.get('/', (_req, res) => {
      res.redirect(302, withBasePath(basePath, '/plant'));
    });
  }

  app.use(
    staticRateLimit,
    scannerVisibleLimit,
    express.static(clientPath, {
      // A directory redirect is built from the unprefixed request path, so
      // under a prefix it would point outside the application.
      redirect: basePath === '/',
      setHeaders: (res, filePath) => {
        // Files under assets/ carry a content hash in their name. index.html
        // names them, so it must be revalidated for a new build to be seen.
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }),
  );

  if (options.plantProfile) {
    // The profile mounts a subset of the API. Without this an unmounted API
    // path would fall through to the SPA fallback and answer 200 with HTML.
    app.use('/api', (_req, res) => {
      res.status(404).json({ error: 'Not found' });
    });
  }

  // SPA fallback - serve index.html for unmatched routes
  app.get('*', staticRateLimit, scannerVisibleLimit, (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(clientPath, 'index.html'));
  });
};
