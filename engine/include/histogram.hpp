#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>

namespace chaospulse {

/**
 * Bounded HDR-style streaming latency histogram in microseconds.
 *
 * Uses base-2 exponent octaves with 2^kSubBits linear subdivisions per octave.
 * - Tracked range: [1 us, 60,000,000 us] (60 seconds).
 * - Resolution: <= 0.78% relative error across the full dynamic range.
 * - Memory: O(1) fixed footprint (< 24 KB per instance) regardless of sample count.
 * - Thread-safety: designed for lock-free per-worker recording; aggregate at 1 Hz
 *   window boundaries via merge_from().
 */
class Histogram {
public:
    static constexpr uint64_t kMinUs = 1ULL;
    static constexpr uint64_t kMaxUs = 60'000'000ULL; // 60 seconds
    static constexpr int kSubBits = 7;
    static constexpr std::size_t kSubBuckets = 1ULL << kSubBits; // 128
    static constexpr std::size_t kNumOctaves = 20;
    // Covers [0, 2^(kSubBits + kNumOctaves - 1) - 1] = [0, 67,108,863 us] > kMaxUs
    static constexpr std::size_t kNumBuckets = kNumOctaves * kSubBuckets; // 2560

    Histogram() noexcept;

    void record_us(uint64_t value_us) noexcept;
    void record_ms(double value_ms) noexcept;

    void merge_from(const Histogram& other) noexcept;
    void reset() noexcept;

    [[nodiscard]] uint64_t total_count() const noexcept { return total_count_; }
    [[nodiscard]] uint64_t underflow_count() const noexcept { return underflow_count_; }
    [[nodiscard]] uint64_t overflow_count() const noexcept { return overflow_count_; }
    [[nodiscard]] uint64_t min_us() const noexcept { return total_count_ == 0 ? 0 : min_us_; }
    [[nodiscard]] uint64_t max_us() const noexcept { return total_count_ == 0 ? 0 : max_us_; }
    [[nodiscard]] bool empty() const noexcept { return total_count_ == 0; }

    [[nodiscard]] double mean_us() const noexcept;
    [[nodiscard]] double mean_ms() const noexcept { return mean_us() / 1000.0; }
    [[nodiscard]] double max_ms() const noexcept { return static_cast<double>(max_us()) / 1000.0; }
    [[nodiscard]] double min_ms() const noexcept { return static_cast<double>(min_us()) / 1000.0; }

    // Linear-interpolated quantile extraction (q in [0.0, 1.0]).
    [[nodiscard]] double percentile_us(double q) const noexcept;
    [[nodiscard]] double percentile_ms(double q) const noexcept { return percentile_us(q) / 1000.0; }

    // Exact bucket indexing helpers (exposed for unit tests & diagnostics).
    [[nodiscard]] static std::size_t bucket_index(uint64_t value_us) noexcept;
    static void bucket_bounds(std::size_t idx, uint64_t& lo_us, uint64_t& hi_us) noexcept;

    [[nodiscard]] static constexpr std::size_t memory_footprint_bytes() noexcept {
        return sizeof(Histogram);
    }

private:
    void kahan_add(long double val) noexcept;

    std::array<uint64_t, kNumBuckets> buckets_{};
    uint64_t total_count_{0};
    uint64_t underflow_count_{0};
    uint64_t overflow_count_{0};
    uint64_t min_us_{0};
    uint64_t max_us_{0};
    long double sum_us_{0.0L};
    long double sum_comp_{0.0L}; // Kahan compensation term
};

} // namespace chaospulse
