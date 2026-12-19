#include "pacing_scheduler.hpp"

#include <chrono>
#include <cmath>
#include <iostream>
#include <vector>

namespace {

int g_failures = 0;

void check(bool cond, const char* expr, int line) {
    if (!cond) {
        std::cerr << "[FAIL] test_scheduler.cpp:" << line << " -> " << expr << "\n";
        ++g_failures;
    }
}

#define CHECK(expr) check((expr), #expr, __LINE__)

bool near(double a, double b, double tol = 1e-6) {
    return std::abs(a - b) <= tol;
}

void test_constant_profile() {
    chaospulse::ScheduleConfig cfg;
    cfg.profile = chaospulse::LoadProfile::Constant;
    cfg.duration_sec = 5.0;
    cfg.target_rps = 20.0;

    chaospulse::PacingScheduler sched(cfg);
    CHECK(sched.total_planned_requests() == 100);
    CHECK(near(sched.rps_at(2.5), 20.0));

    uint64_t count = 0;
    double prev_t = -1.0;
    chaospulse::ScheduledRequest req;
    while (sched.next(req)) {
        CHECK(req.sequence == count);
        CHECK(req.scheduled_offset_sec >= prev_t);
        CHECK(req.scheduled_offset_sec <= cfg.duration_sec);
        prev_t = req.scheduled_offset_sec;
        ++count;
    }
    CHECK(count == 100);
}

void test_ramp_profile() {
    chaospulse::ScheduleConfig cfg;
    cfg.profile = chaospulse::LoadProfile::Ramp;
    cfg.duration_sec = 10.0;
    cfg.start_rps = 10.0;
    cfg.end_rps = 50.0;

    chaospulse::PacingScheduler sched(cfg);
    // Integral = 0.5 * (10 + 50) * 10 = 300
    CHECK(sched.total_planned_requests() == 300);
    CHECK(near(sched.rps_at(0.0), 10.0));
    CHECK(near(sched.rps_at(5.0), 30.0));
    CHECK(near(sched.rps_at(10.0), 50.0));

    // Check inverse roundtrip cumulative_requests(time_for_rank(n)) == n
    for (double rank : {1.0, 25.0, 100.0, 200.0, 299.0}) {
        const double t = sched.time_for_rank(rank);
        CHECK(near(sched.cumulative_requests(t), rank, 1e-5));
    }

    // Also test downward ramp
    cfg.start_rps = 50.0;
    cfg.end_rps = 10.0;
    chaospulse::PacingScheduler down(cfg);
    CHECK(down.total_planned_requests() == 300);
    for (double rank : {1.0, 75.0, 150.0, 295.0}) {
        const double t = down.time_for_rank(rank);
        CHECK(near(down.cumulative_requests(t), rank, 1e-5));
    }
}

void test_spike_profile() {
    chaospulse::ScheduleConfig cfg;
    cfg.profile = chaospulse::LoadProfile::Spike;
    cfg.duration_sec = 10.0;
    cfg.baseline_rps = 10.0;
    cfg.spike_rps = 100.0;
    cfg.spike_start_sec = 4.0;
    cfg.spike_duration_sec = 2.0;

    chaospulse::PacingScheduler sched(cfg);
    // Before: 4*10=40, During: 2*100=200, After: 4*10=40 -> total 280
    CHECK(sched.total_planned_requests() == 280);
    CHECK(near(sched.rps_at(1.0), 10.0));
    CHECK(near(sched.rps_at(4.0), 100.0));
    CHECK(near(sched.rps_at(5.9), 100.0));
    CHECK(near(sched.rps_at(6.0), 10.0));

    uint64_t before = 0, during = 0, after = 0;
    chaospulse::ScheduledRequest req;
    while (sched.next(req)) {
        if (req.scheduled_offset_sec < 4.0) ++before;
        else if (req.scheduled_offset_sec < 6.0) ++during;
        else ++after;
    }
    CHECK(before == 40);
    CHECK(during == 200);
    CHECK(after == 40);
}

void test_step_profile() {
    chaospulse::ScheduleConfig cfg;
    cfg.profile = chaospulse::LoadProfile::Step;
    cfg.duration_sec = 6.0;
    cfg.steps = {
        {0.0, 10.0},
        {2.0, 30.0},
        {4.0, 50.0}
    };

    chaospulse::PacingScheduler sched(cfg);
    // 2*10 + 2*30 + 2*50 = 180
    CHECK(sched.total_planned_requests() == 180);
    CHECK(near(sched.rps_at(1.0), 10.0));
    CHECK(near(sched.rps_at(2.5), 30.0));
    CHECK(near(sched.rps_at(5.0), 50.0));
}

void test_deterministic_seeded_jitter() {
    chaospulse::ScheduleConfig cfg;
    cfg.profile = chaospulse::LoadProfile::Constant;
    cfg.duration_sec = 2.0;
    cfg.target_rps = 25.0;
    cfg.has_seed = true;
    cfg.seed = 987654321ULL;
    cfg.arrival_jitter_ratio = 0.25;

    chaospulse::PacingScheduler s1(cfg);
    chaospulse::PacingScheduler s2(cfg);
    chaospulse::ScheduledRequest r1, r2;
    while (s1.next(r1)) {
        CHECK(s2.next(r2));
        CHECK(r1.sequence == r2.sequence);
        CHECK(r1.scheduled_offset_sec == r2.scheduled_offset_sec);
    }
    CHECK(!s2.next(r2));
}

void test_inflight_limiter_and_queue_lag() {
    chaospulse::InFlightLimiter limiter(2);
    CHECK(limiter.try_acquire());
    CHECK(limiter.try_acquire());
    CHECK(!limiter.try_acquire()); // saturated
    CHECK(limiter.active() == 2);
    limiter.release();
    CHECK(limiter.active() == 1);
    CHECK(limiter.try_acquire());
    limiter.release();
    limiter.release();
    CHECK(limiter.active() == 0);

    const auto t0 = std::chrono::steady_clock::now();
    const auto t1 = t0 + std::chrono::microseconds(12500);
    CHECK(chaospulse::PacingScheduler::queue_lag_us(t0, t1) == 12500ULL);
    CHECK(chaospulse::PacingScheduler::queue_lag_us(t1, t0) == 0ULL);
}

} // namespace

int main() {
    std::cout << "Running test_scheduler...\n";
    test_constant_profile();
    test_ramp_profile();
    test_spike_profile();
    test_step_profile();
    test_deterministic_seeded_jitter();
    test_inflight_limiter_and_queue_lag();

    if (g_failures > 0) {
        std::cerr << "test_scheduler FAILED with " << g_failures << " failure(s).\n";
        return 1;
    }
    std::cout << "test_scheduler PASSED.\n";
    return 0;
}
