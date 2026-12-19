#include "histogram.hpp"

#include <algorithm>
#include <bit>
#include <cmath>
#include <limits>

namespace chaospulse {

Histogram::Histogram() noexcept {
    reset();
}

void Histogram::reset() noexcept {
    buckets_.fill(0);
    total_count_ = 0;
    underflow_count_ = 0;
    overflow_count_ = 0;
    min_us_ = std::numeric_limits<uint64_t>::max();
    max_us_ = 0;
    sum_us_ = 0.0L;
    sum_comp_ = 0.0L;
}

std::size_t Histogram::bucket_index(uint64_t value_us) noexcept {
    if (value_us < kSubBuckets) {
        return static_cast<std::size_t>(value_us);
    }
    const int exp = std::bit_width(value_us) - 1; // >= kSubBits
    const std::size_t octave = static_cast<std::size_t>(exp - (kSubBits - 1));
    if (octave >= kNumOctaves) {
        return kNumBuckets - 1;
    }
    const int shift = exp - kSubBits; // >= 0
    const std::size_t sub = static_cast<std::size_t>((value_us >> shift) & (kSubBuckets - 1));
    return octave * kSubBuckets + sub;
}

void Histogram::bucket_bounds(std::size_t idx, uint64_t& lo_us, uint64_t& hi_us) noexcept {
    if (idx >= kNumBuckets) {
        idx = kNumBuckets - 1;
    }
    const std::size_t octave = idx / kSubBuckets;
    const std::size_t sub = idx % kSubBuckets;
    if (octave == 0) {
        lo_us = static_cast<uint64_t>(sub);
        hi_us = lo_us + 1;
        return;
    }
    const int exp = static_cast<int>(octave) + (kSubBits - 1);
    const int shift = exp - kSubBits;
    const uint64_t width = 1ULL << shift;
    const uint64_t base = 1ULL << exp;
    lo_us = base + static_cast<uint64_t>(sub) * width;
    hi_us = lo_us + width;
}

void Histogram::kahan_add(long double val) noexcept {
    const long double y = val - sum_comp_;
    const long double t = sum_us_ + y;
    sum_comp_ = (t - sum_us_) - y;
    sum_us_ = t;
}

void Histogram::record_us(uint64_t value_us) noexcept {
    if (total_count_ == 0) {
        min_us_ = value_us;
        max_us_ = value_us;
    } else {
        if (value_us < min_us_) min_us_ = value_us;
        if (value_us > max_us_) max_us_ = value_us;
    }

    ++total_count_;
    kahan_add(static_cast<long double>(value_us));

    if (value_us < kMinUs) {
        ++underflow_count_;
        return;
    }
    if (value_us > kMaxUs) {
        ++overflow_count_;
        return;
    }
    ++buckets_[bucket_index(value_us)];
}

void Histogram::record_ms(double value_ms) noexcept {
    if (!std::isfinite(value_ms) || value_ms <= 0.0) {
        record_us(0);
        return;
    }
    const double scaled = value_ms * 1000.0;
    if (scaled >= static_cast<double>(std::numeric_limits<uint64_t>::max())) {
        record_us(std::numeric_limits<uint64_t>::max());
        return;
    }
    record_us(static_cast<uint64_t>(std::llround(scaled)));
}

void Histogram::merge_from(const Histogram& other) noexcept {
    if (other.total_count_ == 0) {
        return;
    }
    for (std::size_t i = 0; i < kNumBuckets; ++i) {
        buckets_[i] += other.buckets_[i];
    }
    if (total_count_ == 0) {
        min_us_ = other.min_us_;
        max_us_ = other.max_us_;
    } else {
        if (other.min_us_ < min_us_) min_us_ = other.min_us_;
        if (other.max_us_ > max_us_) max_us_ = other.max_us_;
    }
    total_count_ += other.total_count_;
    underflow_count_ += other.underflow_count_;
    overflow_count_ += other.overflow_count_;
    // Neumaier-safe merge of Kahan-accumulated sums
    kahan_add(other.sum_us_);
    kahan_add(-other.sum_comp_);
}

double Histogram::mean_us() const noexcept {
    if (total_count_ == 0) {
        return 0.0;
    }
    return static_cast<double>(sum_us_ / static_cast<long double>(total_count_));
}

double Histogram::percentile_us(double q) const noexcept {
    if (total_count_ == 0) {
        return 0.0;
    }
    if (q <= 0.0) {
        return static_cast<double>(min_us_);
    }
    if (q >= 1.0) {
        return static_cast<double>(max_us_);
    }

    const double target_rank = q * static_cast<double>(total_count_);
    uint64_t cumulative = 0;

    // Underflow bin covers [min_us_, 1) (effectively 0 us)
    if (underflow_count_ > 0) {
        cumulative += underflow_count_;
        if (static_cast<double>(cumulative) >= target_rank) {
            return static_cast<double>(min_us_);
        }
    }

    for (std::size_t i = 0; i < kNumBuckets; ++i) {
        const uint64_t count = buckets_[i];
        if (count == 0) {
            continue;
        }
        const uint64_t prev = cumulative;
        cumulative += count;
        if (static_cast<double>(cumulative) >= target_rank) {
            uint64_t lo = 0;
            uint64_t hi = 0;
            bucket_bounds(i, lo, hi);
            // Clamp bucket range to observed [min_us_, max_us_] for tight bounds
            const double eff_lo = static_cast<double>(std::max(lo, min_us_));
            const double eff_hi = static_cast<double>(std::min(hi > 0 ? hi - 1 : 0, max_us_));
            if (eff_hi <= eff_lo) {
                return eff_lo;
            }
            const double frac = (target_rank - static_cast<double>(prev)) /
                                static_cast<double>(count);
            return eff_lo + std::clamp(frac, 0.0, 1.0) * (eff_hi - eff_lo);
        }
    }

    // Overflow bin covers (kMaxUs, max_us_]
    if (overflow_count_ > 0) {
        const double prev_d = static_cast<double>(cumulative);
        const double frac = (target_rank - prev_d) / static_cast<double>(overflow_count_);
        const double eff_lo = static_cast<double>(std::max(kMaxUs + 1, min_us_));
        const double eff_hi = static_cast<double>(std::max(eff_lo, static_cast<double>(max_us_)));
        return eff_lo + std::clamp(frac, 0.0, 1.0) * (eff_hi - eff_lo);
    }

    return static_cast<double>(max_us_);
}

} // namespace chaospulse
