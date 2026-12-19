# ChaosPulse Benchmarks & Methodology

This document records **only verified measurements** and reproducible commands so every number can be regenerated directly on your hardware without fabricated metrics.

---

## 1. C++20 Engine Memory & Resolution Bounds

| Component | Design Bound | Complexity |
| :--- | :--- | :--- |
| `Histogram` (`engine/include/histogram.hpp`) | 20 octaves × 128 linear sub-buckets (`2,560` `uint64_t` bins) + Kahan `long double` accumulators | **O(1)** time per sample, **O(1)** memory (~20.5 KB fixed footprint regardless of `N = 10^7`) |
| Dynamic Range | `1 us` to `60,000,000 us` (60 s) + separate `underflow_count` / `overflow_count` | Relative bucket width **≤ 0.78%** |
| `InFlightLimiter` | Lock-free CAS loop on `std::atomic<std::size_t>` | **O(1)** contention-bounded |
| `PacingScheduler` | Closed-form integral inversion for `constant`, `ramp`, `spike`, and `step` curves | **O(1)** (`constant`/`ramp`/`spike`), **O(steps)** (`step`) |
| `CacheLayer` (`api/src/resilience/cacheLayer.ts`) | Doubly-linked list + `Map` LRU + single-flight `inFlight` Map | **O(1)** lookup, insert, promotion, and eviction |

---

## 2. Verified Local Test Results (2026-12-19, Windows x64, Node `v20.20.2`)

### API Unit Test Suite (`cd api && npm test`)
- **Result:** `18 / 18` passed, `0` failed, `0` TypeScript errors (`tsc --strict`).
- **Duration:** `135.7 ms` (total test suite runtime).
- Suites covered:
  - `CircuitBreaker` (sliding-window pruning, `CLOSED → OPEN → HALF_OPEN → CLOSED`, failed-probe re-open, probe concurrency cap)
  - `RetryPolicy` (idempotency gate, `Retry-After` delta-seconds & HTTP-date bounds, deterministic `mulberry32` full-jitter bounds, `4xx` non-retry, `ECONNRESET`/`AbortError`)
  - `CacheLayer` (sorted query + `Vary` key normalization, O(1) LRU eviction, 20-way single-flight coalescing → 1 upstream call, SWR + stale-on-open bounds)
  - `Analytics` (sustained latency & error-rate saturation cliff, single-glitch rejection, post-spike MTTR & `unrecovered` flag, retry-storm warning `> 1.6x`, A/B delta calculations)

### Live End-to-End Integration Smoke (`flaky-orders-api` + `chaospulse-api` + SQLite WAL)
- **SSRF Guard:** `POST /api/targets` with `http://169.254.169.254/latest/meta-data/` rejected with HTTP `400`.
- **Sample Microservice Smoke:** `GET /orders?limit=3`, `POST /orders` duplicate `Idempotency-Key` replay (`X-Idempotency-Replay: true`), runtime malformed JSON injection (`200` + invalid JSON), `503` injection, N+1 delay calculation (`simulatedQueryMs: 17` for `baseMs=5, perItemMs=1, limit=12`), CPU spin loop verified.
- **2-Second Hardened Load Run (`node-fallback` engine mode):**
  - Target: `flaky-orders-api` via `/proxy/:runId` with `error5xxRate = 0.20`, `latencyMs = 5`, `jitterMs = 3`, `targetRps = 20`, `concurrency = 10`, `seed = 42`.
  - Requests sent: `40` across `3` persisted 1 Hz telemetry ticks.
  - Observed cache hit rate: **`97.30%`** (absorbing reads during injected `5xx` faults).
  - Diagnostic report generated: `2,438` bytes Markdown.

---

## 3. Reproducible A/B Spike Benchmark Recipe

To capture baseline vs. hardened benchmarks on your Docker/Linux host (with the compiled C++20 `chaospulse-engine`):

```bash
# 1. Start full stack
docker compose up -d --build

# 2. Verify C++20 engine mode & health
curl -s http://localhost:3001/api/health

# 3. Trigger identical-seed A/B Spike Runner (seed=20261219)
curl -s -X POST http://localhost:3001/api/comparisons/ab \
  -H "Content-Type: application/json" \
  -d '{
    "targetId": "tgt_flaky_orders",
    "seed": 20261219,
    "labelPrefix": "Benchmark A/B Spike",
    "schedule": {
      "profile": "spike",
      "durationSec": 25,
      "targetRps": 50,
      "baselineRps": 40,
      "spikeRps": 200,
      "spikeStartSec": 8,
      "spikeDurationSec": 6,
      "concurrency": 60
    },
    "chaos": {
      "connectionResetRate": 0.02,
      "latencyMs": 20,
      "jitterMs": 15,
      "error5xxRate": 0.20,
      "malformedJsonRate": 0.02,
      "upstreamTimeoutMs": 2500
    }
  }'

# 4. Export comparison report as Markdown or CSV
curl -s "http://localhost:3001/api/comparisons/<comparisonId>/report?format=markdown" -o report.md
curl -s "http://localhost:3001/api/comparisons/<comparisonId>/report?format=csv" -o deltas.csv
```

Record your host CPU, Docker engine version, `comparisonId`, `Δp50`, `Δp95`, `Δp99`, `ΔerrorRate`, `ΔMTTR`, `cacheHitRate`, and `retryAmplification` directly from the exported `report.md`.
