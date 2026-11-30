import express from 'express';
import cors from 'cors';
import { initDbAsync, refreshDb, getBackendName } from '../server/db';
import { controlPlaneRouter } from '../server/controlPlaneRoutes';
import { apiRouter } from '../server/routes';
import { hybridCryptoRouter } from '../server/hybridCryptoRoutes';

const ready = initDbAsync();
// Fail closed: if the database can't be loaded, every API call gets 503.
ready.catch(err => console.error('❌ [Warden DB] startup failed:', err));
const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.get('/api/health', (_req, res) => res.json({ status: 'operational', service: 'WardenAI Zero-Trust Control Plane for Autonomous Agents', company: 'Creignificent LLC', enforcement_flow: 'Agent → WardenAI → Policy Decision → Human Review if Needed → Real Tool Execution → Audit Log', persistence: getBackendName(), hybrid_crypto: process.env.WARDEN_HYBRID_CRYPTO_ENABLED === 'true' ? 'enabled' : 'disabled', timestamp: new Date().toISOString() }));
app.use('/api', (_req, res, next) => {
  initDbAsync().then(() => refreshDb()).then(() => next(), () => res.status(503).json({ error: 'Database unavailable' }));
});
app.use('/api', hybridCryptoRouter);
app.use('/api', controlPlaneRouter);
app.use('/api', apiRouter);
export default app;
