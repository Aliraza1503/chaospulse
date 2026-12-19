#pragma once

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <random>
#include <string>
#include <vector>

namespace chaospulse {

enum class LoadProfile {
    Constant,
    Ramp,
    Spike,
    Step
};

struct StepStage {
    double at_sec{0.0};
    double rps{1.0};
};

struct ScheduleConfig {
    LoadProfile profile{LoadProfile::Constant};
    double duration_sec{10.0};
    double target_rps{100.0};

    // Ramp profile parameters
    double start_rps{50.0};
    double end_rps{200.0};

    // Spike profile parameters
    double baseline_rps{50.0};
    double spike_rps{300.0};
    double spike_start_sec{5.0};
    double spike_duration_sec{3.0};

    // Step profile parameters
    std::vector<StepStage> steps{};

    // Deterministic reproducibility
    bool has_seed{false};
    uint64_t seed{42};
    // Optional jitter fraction of instantaneous inter-arrival interval [0.0, 0.45]
    double arrival_jitter_ratio{0.0};
};

struct ScheduledRequest {
    uint64_t sequence{0};
    double scheduled_offset_sec{0.0};
    double target_rps_at_send{0.0};
};

/**
 * Lock-free bounded concurrency gate used to prevent unbounded thread/socket growth
 * when the target saturates. Saturation is counted explicitly as droppedSaturation.
 */
class InFlightLimiter {
public:
    explicit InFlightLimiter(std::size_t max_in_flight) noexcept;

    [[nodiscard]] bool try_acquire() noexcept;
    void release() noexcept;

    [[nodiscard]] std::size_t active() const noexcept {
        return active_.load(std::memory_order_acquire);
    }
    [[nodiscard]] std::size_t limit() const noexcept { return max_in_flight_; }

private:
    const std::size_t max_in_flight_;
    std::atomic<std::size_t> active_{0};
};

/**
 * Deterministic, coordinated-omission-aware open-loop pacing scheduler.
 *
 * Computes the exact scheduled send offset t_i by inverting the integral of the
 * configured RPS curve: integral_0^{t_i} rps(u) du = i + 0.5.
 * Because scheduled timestamps never shift when workers fall behind, queueing/dispatch
 * lag (actual_start - scheduled_start) stays explicitly measurable.
 */
class PacingScheduler {
public:
    explicit PacingScheduler(ScheduleConfig config);

    // Instantaneous scheduled RPS at time t_sec (clamped to [0, duration_sec]).
    [[nodiscard]] double rps_at(double t_sec) const noexcept;

    // Exact expected cumulative requests in [0, t_sec].
    [[nodiscard]] double cumulative_requests(double t_sec) const noexcept;

    // Pure mathematical inversion of cumulative_requests(t) = rank (without jitter).
    // Returns a value > duration_sec if rank lies past the run duration.
    [[nodiscard]] double time_for_rank(double rank) const noexcept;

    // Total planned request count across [0, duration_sec].
    [[nodiscard]] uint64_t total_planned_requests() const noexcept { return total_planned_; }

    // Fetch next scheduled request; returns false once the schedule is exhausted.
    bool next(ScheduledRequest& out) noexcept;

    void reset() noexcept;

    [[nodiscard]] const ScheduleConfig& config() const noexcept { return config_; }

    // Parse profile name ("constant", "ramp", "spike", "step").
    static bool parse_profile(const std::string& name, LoadProfile& out) noexcept;
    static const char* profile_name(LoadProfile p) noexcept;

    // Queueing lag helper in microseconds (clamped to 0 if early).
    [[nodiscard]] static uint64_t queue_lag_us(
        std::chrono::steady_clock::time_point scheduled_tp,
        std::chrono::steady_clock::time_point actual_start_tp) noexcept;

private:
    void normalize_steps();

    ScheduleConfig config_;
    std::vector<StepStage> normalized_steps_;
    uint64_t total_planned_{0};
    uint64_t next_seq_{0};
    double last_scheduled_sec_{0.0};
    std::mt19937_64 rng_;
};

} // namespace chaospulse
