import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import { connectDb } from './config/db.js';
import authRoutes from './routes/auth.js';
import progressRoutes from './routes/progress.js';
import userRoutes from './routes/users.js';
import friendRoutes from './routes/friends.js';
import leaderboardRoutes from './routes/leaderboard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Load `.env` from repository root (parent of `server/`), not `server/.env`
const envPath = path.join(__dirname, '..', '..', '.env');
dotenv.config({ path: envPath });

const app = express();
// Render (and Vite's dev proxy) sit in front of the app; trust one hop so rate limits see the real client IP.
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 4000;
const HOST = process.env.HOST || '0.0.0.0';

const clientOrigins = (
  process.env.CLIENT_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  'http://localhost:5173'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: clientOrigins,
    credentials: true
  })
);
app.use(express.json({ limit: '8mb' }));

// Liveness: the process is up and serving HTTP. Deliberately does not touch MongoDB,
// so Render's health check (deploys, restarts) isn't failed by a database outage the
// server recovers from on its own. Point Render's Health Check Path here.
app.get('/api/health/live', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true });
});

const DB_STATES = ['disconnected', 'connected', 'connecting', 'disconnecting'];
const DB_PING_TIMEOUT_MS = 5000;

// Reports whether the API can actually reach MongoDB (not just that the process is up).
// The ping also counts as database activity, so a scheduled check keeps Atlas from idling.
app.get('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const db = DB_STATES[mongoose.connection.readyState] || 'unknown';
  if (db !== 'connected') {
    return res.status(503).json({ ok: false, db });
  }
  const started = Date.now();
  let timer;
  try {
    await Promise.race([
      mongoose.connection.db.admin().ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('ping timed out')), DB_PING_TIMEOUT_MS);
      })
    ]);
    return res.json({ ok: true, db: 'connected', pingMs: Date.now() - started });
  } catch (error) {
    console.error('[health] MongoDB ping failed:', error.message);
    return res.status(503).json({ ok: false, db: 'unreachable' });
  } finally {
    clearTimeout(timer);
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/progress', progressRoutes);
app.use('/api/users', userRoutes);
app.use('/api/friends', friendRoutes);
app.use('/api/leaderboard', leaderboardRoutes);

if (process.env.NODE_ENV === 'production') {
  const distCandidates = [
    path.resolve(__dirname, '../../../client/dist'),
    path.resolve(process.cwd(), '../client/dist'),
    path.resolve(process.cwd(), 'client/dist')
  ];
  const dist = distCandidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html')));

  if (dist) {
    app.use(express.static(dist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(dist, 'index.html'));
    });
  } else {
    console.warn('[static] client/dist not found; skipping static file serving');
  }
}

async function main() {
  app.listen(PORT, HOST, () => {
    console.log(`API listening on http://${HOST}:${PORT}`);
  });

  await connectDbWithRetry();
}

const DB_RETRY_BASE_MS = 5000;
const DB_RETRY_MAX_MS = 60000;

// Keep the API up while MongoDB is unavailable (e.g. a paused Atlas cluster) and keep
// trying to connect, so the service recovers on its own once the database is back.
// Once connected, the driver handles later disconnects and reconnects by itself.
async function connectDbWithRetry() {
  if (!process.env.MONGODB_URI) {
    console.error('Database connection failed: MONGODB_URI is not set. Not retrying.');
    return;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await connectDb();
      console.log(attempt === 1 ? 'Database connected' : `Database connected after ${attempt} attempts`);
      return;
    } catch (e) {
      const delay = Math.min(DB_RETRY_BASE_MS * 2 ** (attempt - 1), DB_RETRY_MAX_MS);
      console.error(`Database connection failed (attempt ${attempt}): ${e.message}. Retrying in ${delay / 1000}s.`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
