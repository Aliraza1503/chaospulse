'use strict';

const http = require('node:http');

const PORT = Number(process.env.PORT || 4002);
const HOST = process.env.HOST || '0.0.0.0';

const catalogConfig = {
  baseMs: Number(process.env.BASE_MS || 20),
  perItemMs: Number(process.env.PER_ITEM_MS || 2.2),
  cpuSpinEnabled: String(process.env.CPU_SPIN_ENABLED || 'false').toLowerCase() === 'true',
  cpuSpinMs: Number(process.env.CPU_SPIN_MS || 8),
  error5xxRate: Number(process.env.ERROR_5XX_RATE || 0.0)
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Synchronous CPU burn helper to simulate unindexed sorting/serialization contention.
function spinCpu(ms) {
  if (ms <= 0) return 0;
  const end = process.hrtime.bigint() + BigInt(Math.round(ms * 1_000_000));
  let acc = 0;
  let i = 1;
  while (process.hrtime.bigint() < end) {
    acc += Math.sqrt(i * 1.6180339887);
    i++;
  }
  return acc;
}

const CATEGORIES = ['networking', 'storage', 'compute', 'observability', 'security'];
const CATALOG_SIZE = 500;
const items = [];

for (let i = 1; i <= CATALOG_SIZE; i++) {
  const category = CATEGORIES[i % CATEGORIES.length];
  items.push({
    id: `item_${String(i).padStart(4, '0')}`,
    sku: `CP-${category.slice(0, 3).toUpperCase()}-${String(1000 + i)}`,
    name: `${category[0].toUpperCase()}${category.slice(1)} Module v${(i % 9) + 1}.${i % 4}`,
    category,
    priceCents: 2900 + ((i * 1379) % 149000),
    currency: 'USD',
    stock: (i * 17) % 300,
    rating: Number((3.4 + ((i * 7) % 17) * 0.1).toFixed(1)),
    updatedAt: new Date(Date.now() - (CATALOG_SIZE - i) * 120_000).toISOString()
  });
}

const stats = {
  totalRequests: 0,
  itemsServed: 0,
  errorsInjected: 0,
  cpuSpinCalls: 0,
  startedAt: new Date().toISOString()
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 131_072) {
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

const server = http.createServer(async (req, res) => {
  const method = (req.method || 'GET').toUpperCase();
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/health' && method === 'GET') {
    sendJson(res, 200, {
      status: 'ok',
      service: 'uncached-catalog-api',
      uptimeSec: Math.round(process.uptime()),
      catalogSize: items.length,
      config: catalogConfig,
      stats
    });
    return;
  }

  if ((pathname === '/admin/config' || pathname === '/admin/faults') && method === 'POST') {
    try {
      const body = await readJsonBody(req);
      if (typeof body.baseMs === 'number' && Number.isFinite(body.baseMs)) {
        catalogConfig.baseMs = clamp(body.baseMs, 0, 5000);
      }
      if (typeof body.perItemMs === 'number' && Number.isFinite(body.perItemMs)) {
        catalogConfig.perItemMs = clamp(body.perItemMs, 0, 50);
      }
      if (typeof body.cpuSpinEnabled === 'boolean') {
        catalogConfig.cpuSpinEnabled = body.cpuSpinEnabled;
      }
      if (typeof body.cpuSpinMs === 'number' && Number.isFinite(body.cpuSpinMs)) {
        catalogConfig.cpuSpinMs = clamp(body.cpuSpinMs, 0, 250);
      }
      if (typeof body.error5xxRate === 'number' && Number.isFinite(body.error5xxRate)) {
        catalogConfig.error5xxRate = clamp(body.error5xxRate, 0, 1);
      }
      sendJson(res, 200, { ok: true, config: catalogConfig });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message });
    }
    return;
  }

  stats.totalRequests++;

  if (catalogConfig.error5xxRate > 0 && Math.random() < catalogConfig.error5xxRate) {
    stats.errorsInjected++;
    sendJson(res, 503, {
      error: 'CATALOG_DB_OVERLOADED',
      service: 'uncached-catalog-api'
    });
    return;
  }

  if (pathname === '/items' && method === 'GET') {
    const limitRaw = Number(parsedUrl.searchParams.get('limit') || 50);
    const limit = clamp(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 50, 1, CATALOG_SIZE);
    const category = parsedUrl.searchParams.get('category');

    // Simulate N+1 database roundtrip latency: baseMs + limit * perItemMs
    const simulatedQueryMs = Math.round(catalogConfig.baseMs + limit * catalogConfig.perItemMs);
    if (simulatedQueryMs > 0) {
      await sleep(simulatedQueryMs);
    }

    let cpuDigest = 0;
    if (catalogConfig.cpuSpinEnabled && catalogConfig.cpuSpinMs > 0) {
      stats.cpuSpinCalls++;
      cpuDigest = spinCpu(catalogConfig.cpuSpinMs);
    }

    const filtered = category
      ? items.filter((it) => it.category === category).slice(0, limit)
      : items.slice(0, limit);

    stats.itemsServed += filtered.length;
    sendJson(
      res,
      200,
      {
        service: 'uncached-catalog-api',
        limit,
        count: filtered.length,
        simulatedQueryMs,
        cpuSpinEnabled: catalogConfig.cpuSpinEnabled,
        ...(catalogConfig.cpuSpinEnabled ? { cpuDigest: Math.round(cpuDigest) } : {}),
        items: filtered
      },
      {
        'X-Simulated-Query-Ms': String(simulatedQueryMs),
        'Cache-Control': 'public, max-age=30'
      }
    );
    return;
  }

  if (pathname.startsWith('/items/') && method === 'GET') {
    const id = decodeURIComponent(pathname.slice('/items/'.length));
    const item = items.find((it) => it.id === id);
    if (catalogConfig.baseMs > 0) {
      await sleep(Math.round(catalogConfig.baseMs));
    }
    if (!item) {
      sendJson(res, 404, { error: 'ITEM_NOT_FOUND', id });
      return;
    }
    stats.itemsServed++;
    sendJson(res, 200, { item });
    return;
  }

  sendJson(res, 404, { error: 'ROUTE_NOT_FOUND', method, path: pathname });
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({ event: 'server_started', service: 'uncached-catalog-api', host: HOST, port: PORT }));
});

function shutdown(signal) {
  console.log(JSON.stringify({ event: 'shutdown_started', service: 'uncached-catalog-api', signal }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
