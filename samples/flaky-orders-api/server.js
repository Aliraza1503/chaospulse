'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 4001);
const HOST = process.env.HOST || '0.0.0.0';

// Deterministic Mulberry32 PRNG when seed is set.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const faultConfig = {
  baseLatencyMs: Number(process.env.BASE_LATENCY_MS || 18),
  jitterMs: Number(process.env.JITTER_MS || 12),
  error5xxRate: Number(process.env.ERROR_5XX_RATE || 0.0),
  malformedJsonRate: Number(process.env.MALFORMED_JSON_RATE || 0.0),
  timeoutRate: Number(process.env.TIMEOUT_RATE || 0.0),
  timeoutDelayMs: Number(process.env.TIMEOUT_DELAY_MS || 4500),
  connectionResetRate: Number(process.env.CONNECTION_RESET_RATE || 0.0),
  idempotencyTtlMs: Number(process.env.IDEMPOTENCY_TTL_MS || 300_000),
  seed: process.env.CHAOS_SEED ? Number(process.env.CHAOS_SEED) : null
};

let rng = faultConfig.seed !== null && Number.isFinite(faultConfig.seed)
  ? mulberry32(faultConfig.seed)
  : Math.random;

function rand() {
  return rng();
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// In-memory store with seeded realistic orders.
const orders = new Map();
const idempotencyStore = new Map(); // key -> { status, body, createdAt, expiresAt, hits }
const MAX_IDEMPOTENCY_KEYS = 10_000;
const MAX_ORDERS = 5_000;

const STATUSES = ['confirmed', 'processing', 'shipped', 'delivered'];
const CURRENCIES = ['USD', 'EUR', 'GBP'];

for (let i = 1; i <= 50; i++) {
  const id = `ord_${String(i).padStart(4, '0')}`;
  orders.set(id, {
    id,
    customerId: `cust_${String((i % 17) + 1).padStart(3, '0')}`,
    sku: `SKU-${String(1000 + (i * 13) % 400)}`,
    quantity: (i % 5) + 1,
    amountCents: 1499 + (i * 733) % 25000,
    currency: CURRENCIES[i % CURRENCIES.length],
    status: STATUSES[i % STATUSES.length],
    createdAt: new Date(Date.now() - (51 - i) * 60_000).toISOString()
  });
}

const stats = {
  totalRequests: 0,
  okResponses: 0,
  injected5xx: 0,
  injectedMalformed: 0,
  injectedTimeouts: 0,
  injectedResets: 0,
  idempotencyHits: 0,
  duplicateReplays: 0,
  createdOrders: 0,
  startedAt: new Date().toISOString()
};

function pruneExpiredIdempotencyKeys() {
  const now = Date.now();
  for (const [k, entry] of idempotencyStore.entries()) {
    if (entry.expiresAt <= now) {
      idempotencyStore.delete(k);
    }
  }
  while (idempotencyStore.size > MAX_IDEMPOTENCY_KEYS) {
    const oldestKey = idempotencyStore.keys().next().value;
    if (!oldestKey) break;
    idempotencyStore.delete(oldestKey);
  }
}

setInterval(pruneExpiredIdempotencyKeys, 30_000).unref();

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 262_144) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function applyFaultPipeline(req, res) {
  if (faultConfig.connectionResetRate > 0 && rand() < faultConfig.connectionResetRate) {
    stats.injectedResets++;
    req.socket.destroy();
    return true;
  }

  let delayMs = Math.max(0, faultConfig.baseLatencyMs);
  if (faultConfig.jitterMs > 0) {
    delayMs += (rand() * 2 - 1) * faultConfig.jitterMs;
  }
  delayMs = Math.max(0, Math.round(delayMs));

  if (faultConfig.timeoutRate > 0 && rand() < faultConfig.timeoutRate) {
    stats.injectedTimeouts++;
    delayMs = Math.max(delayMs, faultConfig.timeoutDelayMs);
  }

  if (delayMs > 0) {
    await sleep(delayMs);
    if (res.destroyed || req.destroyed) {
      return true;
    }
  }

  if (faultConfig.error5xxRate > 0 && rand() < faultConfig.error5xxRate) {
    stats.injected5xx++;
    const codes = [500, 502, 503];
    const code = codes[Math.floor(rand() * codes.length)];
    sendJson(
      res,
      code,
      {
        error: 'UPSTREAM_FAULT_INJECTED',
        service: 'flaky-orders-api',
        status: code,
        timestamp: new Date().toISOString()
      },
      {
        'X-Fault-Injected': `http-${code}`,
        ...(code === 503 ? { 'Retry-After': '1' } : {})
      }
    );
    return true;
  }

  if (faultConfig.malformedJsonRate > 0 && rand() < faultConfig.malformedJsonRate) {
    stats.injectedMalformed++;
    const broken = '{"id":"ord_corrupt","status":"proc';
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(broken),
      'X-Fault-Injected': 'malformed-json'
    });
    res.end(broken);
    return true;
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  const method = (req.method || 'GET').toUpperCase();
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/health' && method === 'GET') {
    sendJson(res, 200, {
      status: 'ok',
      service: 'flaky-orders-api',
      uptimeSec: Math.round(process.uptime()),
      ordersCount: orders.size,
      idempotencyKeysActive: idempotencyStore.size,
      faultConfig,
      stats
    });
    return;
  }

  if (pathname === '/admin/faults' && method === 'GET') {
    sendJson(res, 200, { faultConfig, stats });
    return;
  }

  if (pathname === '/admin/faults' && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      if (typeof body.baseLatencyMs === 'number' && Number.isFinite(body.baseLatencyMs)) {
        faultConfig.baseLatencyMs = clamp(body.baseLatencyMs, 0, 10_000);
      }
      if (typeof body.jitterMs === 'number' && Number.isFinite(body.jitterMs)) {
        faultConfig.jitterMs = clamp(body.jitterMs, 0, 5_000);
      }
      if (typeof body.error5xxRate === 'number' && Number.isFinite(body.error5xxRate)) {
        faultConfig.error5xxRate = clamp(body.error5xxRate, 0, 1);
      }
      if (typeof body.malformedJsonRate === 'number' && Number.isFinite(body.malformedJsonRate)) {
        faultConfig.malformedJsonRate = clamp(body.malformedJsonRate, 0, 1);
      }
      if (typeof body.timeoutRate === 'number' && Number.isFinite(body.timeoutRate)) {
        faultConfig.timeoutRate = clamp(body.timeoutRate, 0, 1);
      }
      if (typeof body.timeoutDelayMs === 'number' && Number.isFinite(body.timeoutDelayMs)) {
        faultConfig.timeoutDelayMs = clamp(body.timeoutDelayMs, 0, 30_000);
      }
      if (typeof body.connectionResetRate === 'number' && Number.isFinite(body.connectionResetRate)) {
        faultConfig.connectionResetRate = clamp(body.connectionResetRate, 0, 1);
      }
      if (typeof body.idempotencyTtlMs === 'number' && Number.isFinite(body.idempotencyTtlMs)) {
        faultConfig.idempotencyTtlMs = clamp(body.idempotencyTtlMs, 1000, 3_600_000);
      }
      if (body.seed === null) {
        faultConfig.seed = null;
        rng = Math.random;
      } else if (typeof body.seed === 'number' && Number.isFinite(body.seed)) {
        faultConfig.seed = Math.floor(body.seed) >>> 0;
        rng = mulberry32(faultConfig.seed);
      }
      if (body.resetStats === true) {
        stats.totalRequests = 0;
        stats.okResponses = 0;
        stats.injected5xx = 0;
        stats.injectedMalformed = 0;
        stats.injectedTimeouts = 0;
        stats.injectedResets = 0;
        stats.idempotencyHits = 0;
        stats.duplicateReplays = 0;
        stats.createdOrders = 0;
      }
      console.log(JSON.stringify({ event: 'faults_updated', faultConfig }));
      sendJson(res, 200, { ok: true, faultConfig });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
    }
    return;
  }

  stats.totalRequests++;

  const faulted = await applyFaultPipeline(req, res);
  if (faulted) {
    return;
  }

  if (pathname === '/orders' && method === 'GET') {
    const limitRaw = Number(parsedUrl.searchParams.get('limit') || 25);
    const limit = clamp(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 25, 1, 200);
    const statusFilter = parsedUrl.searchParams.get('status');
    const items = [];
    for (const order of orders.values()) {
      if (statusFilter && order.status !== statusFilter) continue;
      items.push(order);
      if (items.length >= limit) break;
    }
    stats.okResponses++;
    sendJson(res, 200, {
      service: 'flaky-orders-api',
      count: items.length,
      total: orders.size,
      orders: items
    });
    return;
  }

  if (pathname.startsWith('/orders/') && method === 'GET') {
    const id = decodeURIComponent(pathname.slice('/orders/'.length));
    const order = orders.get(id);
    if (!order) {
      sendJson(res, 404, { error: 'ORDER_NOT_FOUND', id });
      return;
    }
    stats.okResponses++;
    sendJson(res, 200, { order });
    return;
  }

  if (pathname === '/orders' && method === 'POST') {
    try {
      const idempotencyKeyRaw = req.headers['idempotency-key'];
      const idempotencyKey = typeof idempotencyKeyRaw === 'string' ? idempotencyKeyRaw.trim() : '';

      if (idempotencyKey.length > 0) {
        const existing = idempotencyStore.get(idempotencyKey);
        if (existing && existing.expiresAt > Date.now()) {
          existing.hits++;
          stats.idempotencyHits++;
          stats.duplicateReplays++;
          stats.okResponses++;
          console.log(
            JSON.stringify({
              event: 'idempotency_replay',
              idempotencyKey,
              hits: existing.hits,
              orderId: existing.body.order.id
            })
          );
          sendJson(res, existing.status, existing.body, {
            'X-Idempotency-Replay': 'true',
            'X-Idempotency-Key': idempotencyKey
          });
          return;
        }
      }

      const payload = await readJsonBody(req);
      const id = `ord_${crypto.randomUUID().slice(0, 8)}`;
      const order = {
        id,
        customerId: typeof payload.customerId === 'string' ? payload.customerId : 'cust_anon',
        sku: typeof payload.sku === 'string' ? payload.sku : 'SKU-1001',
        quantity:
          typeof payload.quantity === 'number' && Number.isFinite(payload.quantity)
            ? clamp(Math.floor(payload.quantity), 1, 100)
            : 1,
        amountCents:
          typeof payload.amountCents === 'number' && Number.isFinite(payload.amountCents)
            ? clamp(Math.floor(payload.amountCents), 1, 10_000_000)
            : 2999,
        currency: typeof payload.currency === 'string' ? payload.currency.toUpperCase().slice(0, 3) : 'USD',
        status: 'confirmed',
        idempotencyKey: idempotencyKey || null,
        createdAt: new Date().toISOString()
      };

      if (orders.size >= MAX_ORDERS) {
        const oldest = orders.keys().next().value;
        if (oldest) orders.delete(oldest);
      }
      orders.set(id, order);
      stats.createdOrders++;
      stats.okResponses++;

      const responseBody = { ok: true, order };
      if (idempotencyKey.length > 0) {
        const now = Date.now();
        idempotencyStore.set(idempotencyKey, {
          status: 201,
          body: responseBody,
          createdAt: now,
          expiresAt: now + faultConfig.idempotencyTtlMs,
          hits: 0
        });
      }

      sendJson(res, 201, responseBody, idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {});
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
    }
    return;
  }

  sendJson(res, 404, { error: 'ROUTE_NOT_FOUND', method, path: pathname });
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({ event: 'server_started', service: 'flaky-orders-api', host: HOST, port: PORT }));
});

function shutdown(signal) {
  console.log(JSON.stringify({ event: 'shutdown_started', service: 'flaky-orders-api', signal }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
