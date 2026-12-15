import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { healthCheck, pool } from './db.js';
import { PgSessionStore } from './session-store.js';
import { notFound, errorHandler } from './middleware.js';
import authRoutes from './routes/auth.js';
import masterRoutes from './routes/masters.js';
import noteRoutes from './routes/notes.js';
import payNoteRoutes from './routes/paynotes.js';
import dashboardRoutes from './routes/dashboard.js';
import quotationRoutes from './routes/quotations.js';
import accountsRoutes from './routes/accounts.js';
import documentRoutes from './routes/documents.js';
import integrationRoutes from './routes/integrations.js';
import { startMonthlyLearningScheduler } from './extraction-learning.js';
import { startReqflowSender } from './integrations/reqflow-writeback.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const isProduction = process.env.NODE_ENV === 'production';
const secureCookieSetting = String(process.env.SESSION_COOKIE_SECURE || '').trim().toLowerCase();
const secureSessionCookie = secureCookieSetting === 'true'
  || (secureCookieSetting !== 'false' && isProduction);
const configuredSessionHours = Number(process.env.SESSION_HOURS || 12);
const sessionMaxAge = Number.isFinite(configuredSessionHours) && configuredSessionHours > 0
  ? configuredSessionHours * 60 * 60 * 1000
  : 12 * 60 * 60 * 1000;

const app = express();

if (isProduction && !process.env.APPNOTE_DB_URL) {
  console.error('APPNOTE_DB_URL must point to the AppNote database in production. Refusing to use the development default.');
  process.exit(1);
}

app.set('trust proxy', 1);
app.disable('x-powered-by');

// Browser protections. The policy names exactly what the page loads: its own
// scripts and styles, the pdf.js worker, blob: links for downloads and the
// print frame, and the PDFs shown in frames on the Quotations tab.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "frame-src 'self' blob:",
  "object-src 'self' blob:",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');
app.use((req, res, next) => {
  res.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Referrer-Policy', 'same-origin');
  // Only once the site is served over HTTPS (secure cookies on).
  if (secureSessionCookie) res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});

app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));

const sessionSecret = process.env.SESSION_SECRET;
if (isProduction && !sessionSecret) {
  console.error('SESSION_SECRET must be set before running in production. Refusing to start.');
  process.exit(1);
}

app.use(session({
  name: 'ang.sid',
  secret: sessionSecret || 'development-only-secret-do-not-use-in-production',
  store: new PgSessionStore({ pool, ttlMs: sessionMaxAge }),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureSessionCookie,
    maxAge: sessionMaxAge,
  },
}));

app.get('/api/health', async (req, res) => {
  const db = await healthCheck();
  res.status(db.ok ? 200 : 503).json({
    ok: db.ok,
    version: '0.2.0',
    database: db,
    extraction_mode: process.env.EXTRACTION_MODE || 'off',
    extraction_engine: String(process.env.EXTRACTION_MODE || 'off').toLowerCase() === 'ai'
      ? 'local docAI service'
      : String(process.env.EXTRACTION_MODE || 'off').toLowerCase() === 'auto'
        ? 'local readers with docAI escalation'
        : 'local-python-rules',
  });
});

app.use('/api/auth', authRoutes);
app.use('/api', masterRoutes);
app.use('/api/notes', noteRoutes);
app.use('/api/paynotes', payNoteRoutes);
app.use('/api', dashboardRoutes);
app.use('/api', quotationRoutes);
app.use('/api', accountsRoutes);
app.use('/api', documentRoutes);
app.use('/api/integrations', integrationRoutes);

// The Pay Note arithmetic runs in the browser too, from the same file, so the
// figures on screen are the figures saved. Only these pure modules are served.
const SHARED_MODULES = new Set(['paynote-calc.js', 'domain.js']);
app.get('/shared/:file', (req, res, next) => {
  if (!SHARED_MODULES.has(req.params.file)) return next();
  res.type('application/javascript');
  res.set('Cache-Control', isProduction ? 'public, max-age=3600' : 'no-cache');
  return res.sendFile(path.join(__dirname, req.params.file));
});

// The in-page PDF viewer draws documents with pdf.js. Only its two browser
// builds are exposed, straight from the installed package.
const PDFJS_BUILD = path.join(path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'))), 'build');
const PDFJS_FILES = new Set(['pdf.min.mjs', 'pdf.worker.min.mjs']);
app.get('/vendor/pdfjs/:file', (req, res, next) => {
  if (!PDFJS_FILES.has(req.params.file)) return next();
  res.type('application/javascript');
  res.set('Cache-Control', isProduction ? 'public, max-age=86400' : 'no-cache');
  // The package can sit under a dot folder (pnpm installs into node_modules/.pnpm),
  // which sendFile otherwise refuses with a 404. Only the two names above get here.
  return res.sendFile(path.join(PDFJS_BUILD, req.params.file), { dotfiles: 'allow' }, (error) => {
    if (!error) return;
    console.error(`[pdfjs] Could not send ${req.params.file} from ${PDFJS_BUILD}: ${error.message}`);
    if (!res.headersSent) next(error);
  });
});

app.use(express.static(path.join(__dirname, '..', 'public'), {
  maxAge: isProduction ? '1h' : 0,
}));

// Anything else that is not an API call gets the single-page app.
app.get(/^(?!\/api\/).*/, (req, res, next) => {
  if (req.method !== 'GET') return next();
  return res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.use('/api', notFound);
app.use(errorHandler);

const server = app.listen(PORT, HOST, () => {
  const address = HOST === '0.0.0.0' ? `all network interfaces on port ${PORT}` : `http://${HOST}:${PORT}`;
  console.log(`Approval Note Generator v0.2 listening on ${address}`);
  startMonthlyLearningScheduler();
  console.log('Quotation learning is scheduled for the first Saturday monthly at 12:00 a.m. IST.');
  console.log(startReqflowSender()
    ? 'Reqflow updates are on (ALLOW_REQFLOW_EDITS): requisitions follow their approval notes.'
    : 'Reqflow updates are off (ALLOW_REQFLOW_EDITS is not true).');
  healthCheck().then((db) => {
    if (db.ok) console.log(`Database connected: ${db.database}`);
    else console.error(`Database is not reachable: ${db.error}\nCheck APPNOTE_DB_URL and PostgreSQL availability. To create missing AppNote tables, run "npm run db:init"; do not use "npm run db:reset" on a database that contains data.`);
  });
});

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down.`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export default app;
