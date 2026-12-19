# ChaosPulse

**Self-Healing API Chaos & Load-Testing Sandbox** — a monorepo combining a C++20 coordinated-omission-aware load engine, a deterministic fault-injection proxy with a production-grade resilience middleware suite, SQLite WAL persistence, automated root-cause analytics, and a real-time React observability war room.

---

## Architecture

```text
┌────────────────────┐      WebSocket / REST      ┌──────────────────────────┐
│  React War Room    │ ◄────────────────────────► │  ChaosPulse API (:3001)  │
│  /web (Vite/TS)    │                            │  Express + WS + SQLite   │
└────────────────────┘                            └────────────┬─────────────┘
                                                               │
                 spawns (NDJSON 1 Hz)                          │ /proxy/:runId/*
                                                               ▼
┌────────────────────┐      keep-alive HTTP       ┌──────────────────────────┐
│ C++20 Load Engine  │ ─────────────────────────► │  Chaos Proxy + Pipeline  │
│ /engine (libcurl)  │                            │  1. Reset / Latency /    │
│ • HDR Histogram    │                            │     5xx / Malformed JSON │
│ • Open-Loop Pacer  │                            │  2. LRU + SWR + SF Cache │
│ • SSRF Guard       │                            │  3. Circuit Breaker      │
└────────────────────┘                            │  4. Idempotency Retry    │
                                                  └────────────┬─────────────┘
                                                               │
                                         ┌─────────────────────┴─────────────────────┐
                                         ▼                                           ▼
                            ┌────────────────────┐                     ┌───────────────────────┐
                            │ flaky-orders-api   │                     │ uncached-catalog-api  │
                            │ :4001 (idempotent  │                     │ :4002 (N+1 delay +    │
                            │  POST + faults)    │                     │  CPU spin toggle)     │
                            └────────────────────┘                     └───────────────────────┘
```

---

## Repository Layout

| Path | Responsibility |
| :--- | :--- |
| `engine/` | C++20 load generator (`Histogram`, `PacingScheduler`, `SafetyGuard`, `LoadEngine`, RFC 8259 JSON validator, NDJSON wire protocol, `ctest` suite, multi-stage `Dockerfile`) |
| `api/` | Control plane, SQLite WAL schema, `/proxy/:runId/*` fault pipeline, `resilience/` (`circuitBreaker`, `retryPolicy`, `cacheLayer`, `pipeline`), `metrics/` (`analytics`, `reportGenerator`), REST + `/ws` server, 18 unit tests |
| `samples/` | `flaky-orders-api` (idempotency-key tracking + runtime fault knobs) and `uncached-catalog-api` (N+1 latency simulation + CPU spin toggle) |
| `web/` | Dark-mode observability war room (`ScenarioBuilder`, `LiveTelemetry`, `CircuitBreakerHud`, `FaultTimeline`, `ComparisonMatrix`, `DiagnosticReport`, `RunHistory`) |
| `docker-compose.yml` | Full stack topology with healthchecks and persistent SQLite volume |
| `.github/workflows/ci.yml` | CMake + `ctest`, API typecheck + tests, Web build, and `docker compose config` validation |

---

## Security & Operational Guardrails

- **Strict SSRF Guard:** Enforced identically in both `engine/src/safety_guard.cpp` and `api/src/chaosProxy.ts`.
  - Allows only `http`/`https`, rejects embedded credentials (`user:pass@`), disables HTTP redirects (`CURLOPT_FOLLOWLOCATION = 0L`, `redirect: 'manual'`).
  - Allows loopback (`127.0.0.0/8`, `::1`), RFC1918 private ranges (`10/8`, `172.16/12`, `192.168/16`), IPv6 ULA/link-local (`fc00::/7`, `fe80::/10`), and explicitly allowlisted service names (`flaky-orders-api`, `uncached-catalog-api`).
  - Blocks cloud metadata (`169.254.0.0/16`), unspecified/multicast ranges, DNS rebinding to public IPs, and all public IPs unless `CHAOSPULSE_ALLOW_PUBLIC=true`.
- **Hard Resource Ceilings:** `concurrency <= 200`, `durationSec <= 120`, `targetRps <= 2000`, `maxBodyBytes <= 1048576`, bounded open sockets per worker.
- **Deterministic Replay:** Optional `seed` drives `std::mt19937_64` (C++) and `mulberry32` (TS) across arrival jitter, fault injection, and retry backoff.

---

## Quick Start

### Option A: Full Stack with Docker Compose
```bash
docker compose up --build
```
- War Room UI: `http://localhost:8080`
- Control Plane API / Health: `http://localhost:3001/api/health`

*(Note: `api/Dockerfile` runs standalone; to embed the compiled C++20 `chaospulse-engine` binary inside the API container, copy it from the `engine` image or build `engine/` separately. When the binary is absent on local dev machines, the API transparently falls back to its real-HTTP Node.js open-loop runner and reports `engineMode: "node-fallback"`.)*

### Option B: Local Development (Windows / macOS / Linux)
```bash
# Terminal 1 — Sample microservices
node samples/flaky-orders-api/server.js
# Terminal 2
node samples/uncached-catalog-api/server.js

# Terminal 3 — Control plane API + ChaosProxy + WebSocket
cd api
npm install
npm test
npm run dev

# Terminal 4 — War room frontend
cd web
npm install
npm run dev
```
Open `http://localhost:5173`. Add `http://127.0.0.1:4001/orders` or `http://127.0.0.1:4002/items?limit=50` via the **+ Target** button when running locally outside Docker.

---

## Verification Commands

```bash
# 1. C++20 engine (Linux / WSL / Docker)
cd engine && cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build --parallel && ctest --test-dir build --output-on-failure

# 2. API TypeScript build + 18 unit tests
cd api && npm test

# 3. Web TypeScript check + Vite production bundle
cd web && npm run build

# 4. Compose schema check
docker compose config --quiet
```

See [BENCHMARKS.md](./BENCHMARKS.md) for benchmark methodology, verification commands, and measured local test results.
