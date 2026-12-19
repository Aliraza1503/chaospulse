#include "histogram.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <random>
#include <vector>

namespace {

int g_failures = 0;

void check(bool cond, const char* expr, int line) {
    if (!cond) {
        std::cerr << "[FAIL] test_histogram.cpp:" << line << " -> " << expr << "\n";
        ++g_failures;
    }
}

#define CHECK(expr) check((expr), #expr, __LINE__)

double exact_percentile(const std::vector<uint64_t>& sorted, double q) {
    if (sorted.empty()) return 0.0;
    const double idx = q * static_cast<double>(sorted.size() - 1);
    const std::size_t lo = static_cast<std::size_t>(std::floor(idx));
    const std::size_t hi = std::min(lo + 1, sorted.size() - 1);
    const double frac = idx - static_cast<double>(lo);
    return static_cast<double>(sorted[lo]) +
           frac * static_cast<double>(sorted[hi] - sorted[lo]);
}

bool within_rel_tol(double actual, double expected, double rel_tol, double abs_tol = 2.0) {
    const double diff = std::abs(actual - expected);
    return diff <= std::max(abs_tol, rel_tol * std::abs(expected));
}

void test_memory_footprint() {
    CHECK(chaospulse::Histogram::memory_footprint_bytes() < 256ULL * 1024ULL);
    std::cout << "  histogram sizeof = " << chaospulse::Histogram::memory_footprint_bytes() << " bytes\n";
}

void test_empty_and_reset() {
    chaospulse::Histogram h;
    CHECK(h.empty());
    CHECK(h.total_count() == 0);
    CHECK(h.min_us() == 0);
    CHECK(h.max_us() == 0);
    CHECK(h.mean_us() == 0.0);
    CHECK(h.percentile_ms(0.50) == 0.0);

    h.record_us(1500);
    h.record_us(2500);
    CHECK(h.total_count() == 2);
    h.reset();
    CHECK(h.empty());
    CHECK(h.total_count() == 0);
    CHECK(h.percentile_ms(0.99) == 0.0);
}

void test_bucket_bijection() {
    const std::vector<uint64_t> probes{
        1, 2, 63, 64, 127, 128, 129, 255, 256, 511, 1024, 10'000,
        1'000'000, 15'000'000, chaospulse::Histogram::kMaxUs
    };
    for (uint64_t v : probes) {
        const std::size_t idx = chaospulse::Histogram::bucket_index(v);
        CHECK(idx < chaospulse::Histogram::kNumBuckets);
        uint64_t lo = 0;
        uint64_t hi = 0;
        chaospulse::Histogram::bucket_bounds(idx, lo, hi);
        CHECK(v >= lo && v < hi);
    }
}

void test_skewed_lognormal_accuracy() {
    std::mt19937_64 rng(1337);
    std::lognormal_distribution<double> dist(std::log(25'000.0), 1.1); // median ~25ms, heavy tail

    constexpr std::size_t N = 50'000;
    std::vector<uint64_t> samples;
    samples.reserve(N);
    chaospulse::Histogram h;

    long double exact_sum = 0.0L;
    for (std::size_t i = 0; i < N; ++i) {
        const double raw = std::clamp(dist(rng), 10.0, 50'000'000.0);
        const uint64_t us = static_cast<uint64_t>(std::llround(raw));
        samples.push_back(us);
        h.record_us(us);
        exact_sum += static_cast<long double>(us);
    }
    std::sort(samples.begin(), samples.end());

    const double exact_mean = static_cast<double>(exact_sum / static_cast<long double>(N));
    CHECK(h.total_count() == N);
    CHECK(h.min_us() == samples.front());
    CHECK(h.max_us() == samples.back());
    CHECK(within_rel_tol(h.mean_us(), exact_mean, 1e-9, 1.0));

    for (double q : {0.50, 0.95, 0.99, 0.999}) {
        const double est = h.percentile_us(q);
        const double exp = exact_percentile(samples, q);
        CHECK(within_rel_tol(est, exp, 0.025, 5.0)); // <= 2.5% vs <0.78% bin width
    }
}

void test_bimodal_distribution() {
    chaospulse::Histogram h;
    std::vector<uint64_t> samples;
    samples.reserve(20'000);

    // 90% fast path (10ms..15ms), 10% slow tail (450ms..550ms)
    for (int i = 0; i < 18'000; ++i) {
        const uint64_t us = 10'000ULL + static_cast<uint64_t>(i % 5'000);
        h.record_us(us);
        samples.push_back(us);
    }
    for (int i = 0; i < 2'000; ++i) {
        const uint64_t us = 450'000ULL + static_cast<uint64_t>(i % 100'000);
        h.record_us(us);
        samples.push_back(us);
    }
    std::sort(samples.begin(), samples.end());

    CHECK(within_rel_tol(h.percentile_us(0.50), exact_percentile(samples, 0.50), 0.02));
    CHECK(within_rel_tol(h.percentile_us(0.95), exact_percentile(samples, 0.95), 0.02));
    CHECK(within_rel_tol(h.percentile_us(0.99), exact_percentile(samples, 0.99), 0.02));
}

void test_merge_matches_single() {
    chaospulse::Histogram h1;
    chaospulse::Histogram h2;
    chaospulse::Histogram single;

    for (uint64_t i = 1; i <= 5000; ++i) {
        const uint64_t v = i * 100ULL;
        h1.record_us(v);
        single.record_us(v);
    }
    for (uint64_t i = 5001; i <= 10'000; ++i) {
        const uint64_t v = i * 100ULL;
        h2.record_us(v);
        single.record_us(v);
    }

    h1.merge_from(h2);
    CHECK(h1.total_count() == single.total_count());
    CHECK(h1.min_us() == single.min_us());
    CHECK(h1.max_us() == single.max_us());
    CHECK(within_rel_tol(h1.mean_us(), single.mean_us(), 1e-12, 0.01));
    CHECK(std::abs(h1.percentile_ms(0.50) - single.percentile_ms(0.50)) < 1e-9);
    CHECK(std::abs(h1.percentile_ms(0.95) - single.percentile_ms(0.95)) < 1e-9);
    CHECK(std::abs(h1.percentile_ms(0.99) - single.percentile_ms(0.99)) < 1e-9);
    CHECK(std::abs(h1.percentile_ms(0.999) - single.percentile_ms(0.999)) < 1e-9);
}

void test_underflow_and_overflow() {
    chaospulse::Histogram h;
    h.record_us(0);
    h.record_us(5'000);
    h.record_us(80'000'000); // > 60s max
    CHECK(h.total_count() == 3);
    CHECK(h.underflow_count() == 1);
    CHECK(h.overflow_count() == 1);
    CHECK(h.min_us() == 0);
    CHECK(h.max_us() == 80'000'000ULL);
    CHECK(h.percentile_ms(0.0) == 0.0);
    CHECK(h.percentile_ms(1.0) == 80'000.0);
}

} // namespace

int main() {
    std::cout << "Running test_histogram...\n";
    test_memory_footprint();
    test_empty_and_reset();
    test_bucket_bijection();
    test_skewed_lognormal_accuracy();
    test_bimodal_distribution();
    test_merge_matches_single();
    test_underflow_and_overflow();

    if (g_failures > 0) {
        std::cerr << "test_histogram FAILED with " << g_failures << " failure(s).\n";
        return 1;
    }
    std::cout << "test_histogram PASSED.\n";
    return 0;
}
