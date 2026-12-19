#pragma once

#include "histogram.hpp"
#include "pacing_scheduler.hpp"
#include "safety_guard.hpp"

#include <atomic>
#include <chrono>
#include <csignal>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <mutex>
#include <string>
#include <vector>

namespace chaospulse {

enum class OutcomeKind {
    Ok2xx,
    Err4xx,
    Err429,
    Err5xx,
    Timeout,
    ConnReset,
    BadJsonOrCorrupt
};

struct JsonCheckResult {
    bool valid{false};
    bool truncated{false};
    std::string reason;
};

struct WorkerConfig {
    std::string run_id;
    std::string target_url;
    std::string method{"GET"};
    std::string body;
    std::string content_type{"application/json"};
    std::vector<std::string> headers;

    std::size_t concurrency{10};
    std::size_t max_open_sockets{16};
    std::size_t max_body_bytes{ResourceLimits::kMaxBodyBytes};
    long connect_timeout_ms{3000};
    long request_timeout_ms{10000};
    long grace_period_ms{5000};
    bool expect_json{true};
    bool verify_tls{true};
};

struct WindowTotals {
    uint64_t scheduled_rps{0};
    uint64_t sent{0};
    uint64_t dropped_saturation{0};
    uint64_t ok{0};
    uint64_t err4xx{0};
    uint64_t err429{0};
    uint64_t err5xx{0};
    uint64_t timeouts{0};
    uint64_t conn_resets{0};
    uint64_t bad_json{0};
    uint64_t truncated_bodies{0};
    uint64_t content_length_mismatches{0};
    uint64_t in_flight{0};
    Histogram latency_us;
    Histogram queue_lag_us;

    void merge_from(const WindowTotals& other) noexcept;
    void reset() noexcept;
};

struct RunSummary {
    std::string run_id;
    std::string exit_reason; // "completed" | "stopped" | "error"
    uint64_t total_sent{0};
    uint64_t total_ok{0};
    uint64_t total_err4xx{0};
    uint64_t total_err429{0};
    uint64_t total_err5xx{0};
    uint64_t total_timeouts{0};
    uint64_t total_conn_resets{0};
    uint64_t total_bad_json{0};
    uint64_t total_dropped_saturation{0};
    double overall_p50_ms{0.0};
    double overall_p95_ms{0.0};
    double overall_p99_ms{0.0};
    double overall_p999_ms{0.0};
    double max_observed_ms{0.0};
    double duration_sec{0.0};
    double achieved_rps{0.0};
};

/**
 * Strict zero-dependency RFC 8259 JSON validator with nesting depth guard
 * and explicit truncated-payload detection.
 */
JsonCheckResult validate_json_strict(const std::string& input, std::size_t max_depth = 64) noexcept;

/**
 * Multi-worker HTTP load execution engine with persistent keep-alive connections,
 * lock-light per-worker histogram aggregation, coordinated-omission tracking,
 * and graceful SIGINT/SIGTERM drain support.
 */
class LoadEngine {
public:
    using TickCallback = std::function<void(uint64_t seq,
                                            int64_t ts_ms,
                                            double elapsed_sec,
                                            const WindowTotals& tick)>;

    LoadEngine(WorkerConfig worker_cfg, ScheduleConfig sched_cfg);

    // Executes the full load test synchronously, invoking on_tick every 1000ms
    // (monotonic clock) and returning the final RunSummary after graceful drain.
    // stop_requested can be flipped from another thread; external_sig_stop can
    // point to an async-signal-safe flag set by SIGINT/SIGTERM.
    RunSummary run(std::atomic<bool>& stop_requested,
                   const volatile std::sig_atomic_t* external_sig_stop,
                   const TickCallback& on_tick);

private:
    WorkerConfig worker_cfg_;
    ScheduleConfig sched_cfg_;
};

} // namespace chaospulse
