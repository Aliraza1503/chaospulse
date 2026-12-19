#include "pacing_scheduler.hpp"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <random>

namespace chaospulse {

InFlightLimiter::InFlightLimiter(std::size_t max_in_flight) noexcept
    : max_in_flight_(std::max<std::size_t>(1, max_in_flight)) {}

bool InFlightLimiter::try_acquire() noexcept {
    std::size_t cur = active_.load(std::memory_order_relaxed);
    while (cur < max_in_flight_) {
        if (active_.compare_exchange_weak(
                cur, cur + 1, std::memory_order_acq_rel, std::memory_order_relaxed)) {
            return true;
        }
    }
    return false;
}

void InFlightLimiter::release() noexcept {
    const std::size_t prev = active_.fetch_sub(1, std::memory_order_acq_rel);
    if (prev == 0) {
        // Guard against accidental double-release
        active_.store(0, std::memory_order_release);
    }
}

PacingScheduler::PacingScheduler(ScheduleConfig config)
    : config_(std::move(config)) {
    config_.duration_sec = std::max(0.1, config_.duration_sec);
    config_.target_rps = std::max(0.0, config_.target_rps);
    config_.start_rps = std::max(0.0, config_.start_rps);
    config_.end_rps = std::max(0.0, config_.end_rps);
    config_.baseline_rps = std::max(0.0, config_.baseline_rps);
    config_.spike_rps = std::max(0.0, config_.spike_rps);
    config_.spike_start_sec = std::clamp(config_.spike_start_sec, 0.0, config_.duration_sec);
    config_.spike_duration_sec = std::max(0.0, config_.spike_duration_sec);
    config_.arrival_jitter_ratio = std::clamp(config_.arrival_jitter_ratio, 0.0, 0.45);

    if (config_.profile == LoadProfile::Step) {
        normalize_steps();
    }

    if (config_.has_seed) {
        rng_.seed(config_.seed);
    } else {
        std::random_device rd;
        const uint64_t s = (static_cast<uint64_t>(rd()) << 32) ^ static_cast<uint64_t>(rd());
        rng_.seed(s);
    }

    const double total = cumulative_requests(config_.duration_sec);
    total_planned_ = total > 0.0 ? static_cast<uint64_t>(std::floor(total)) : 0ULL;
    reset();
}

void PacingScheduler::normalize_steps() {
    normalized_steps_.clear();
    normalized_steps_.reserve(config_.steps.size() + 1);
    for (const auto& s : config_.steps) {
        StepStage clean;
        clean.at_sec = std::clamp(s.at_sec, 0.0, config_.duration_sec);
        clean.rps = std::max(0.0, s.rps);
        normalized_steps_.push_back(clean);
    }
    std::stable_sort(normalized_steps_.begin(), normalized_steps_.end(),
                     [](const StepStage& a, const StepStage& b) {
                         return a.at_sec < b.at_sec;
                     });
    if (normalized_steps_.empty()) {
        normalized_steps_.push_back(StepStage{0.0, config_.target_rps});
    } else if (normalized_steps_.front().at_sec > 0.0) {
        normalized_steps_.insert(normalized_steps_.begin(), StepStage{0.0, config_.target_rps});
    }

    // Deduplicate identical timestamps by keeping the last declared stage at that timestamp.
    std::vector<StepStage> deduped;
    deduped.reserve(normalized_steps_.size());
    for (const auto& s : normalized_steps_) {
        if (!deduped.empty() && std::abs(deduped.back().at_sec - s.at_sec) < 1e-9) {
            deduped.back().rps = s.rps;
        } else {
            deduped.push_back(s);
        }
    }
    normalized_steps_ = std::move(deduped);
}

void PacingScheduler::reset() noexcept {
    next_seq_ = 0;
    last_scheduled_sec_ = 0.0;
    if (config_.has_seed) {
        rng_.seed(config_.seed);
    }
}

double PacingScheduler::rps_at(double t_sec) const noexcept {
    const double t = std::clamp(t_sec, 0.0, config_.duration_sec);
    switch (config_.profile) {
        case LoadProfile::Constant:
            return config_.target_rps;
        case LoadProfile::Ramp: {
            const double frac = t / config_.duration_sec;
            return config_.start_rps + (config_.end_rps - config_.start_rps) * frac;
        }
        case LoadProfile::Spike: {
            const double spike_end =
                std::min(config_.duration_sec, config_.spike_start_sec + config_.spike_duration_sec);
            if (t >= config_.spike_start_sec && t < spike_end) {
                return config_.spike_rps;
            }
            return config_.baseline_rps;
        }
        case LoadProfile::Step: {
            double active_rps = normalized_steps_.empty() ? config_.target_rps : normalized_steps_.front().rps;
            for (const auto& s : normalized_steps_) {
                if (t >= s.at_sec) {
                    active_rps = s.rps;
                } else {
                    break;
                }
            }
            return active_rps;
        }
    }
    return config_.target_rps;
}

double PacingScheduler::cumulative_requests(double t_sec) const noexcept {
    const double t = std::clamp(t_sec, 0.0, config_.duration_sec);
    if (t <= 0.0) {
        return 0.0;
    }

    switch (config_.profile) {
        case LoadProfile::Constant:
            return config_.target_rps * t;

        case LoadProfile::Ramp: {
            const double slope = (config_.end_rps - config_.start_rps) / config_.duration_sec;
            return config_.start_rps * t + 0.5 * slope * t * t;
        }

        case LoadProfile::Spike: {
            const double s0 = config_.spike_start_sec;
            const double s1 = std::min(config_.duration_sec, s0 + config_.spike_duration_sec);
            if (t <= s0) {
                return config_.baseline_rps * t;
            }
            const double before = config_.baseline_rps * s0;
            if (t <= s1) {
                return before + config_.spike_rps * (t - s0);
            }
            const double during = config_.spike_rps * (s1 - s0);
            return before + during + config_.baseline_rps * (t - s1);
        }

        case LoadProfile::Step: {
            double total = 0.0;
            for (std::size_t i = 0; i < normalized_steps_.size(); ++i) {
                const double seg_start = normalized_steps_[i].at_sec;
                if (seg_start >= t) {
                    break;
                }
                const double seg_end = (i + 1 < normalized_steps_.size())
                                           ? std::min(t, normalized_steps_[i + 1].at_sec)
                                           : t;
                total += normalized_steps_[i].rps * (seg_end - seg_start);
            }
            return total;
        }
    }
    return config_.target_rps * t;
}

double PacingScheduler::time_for_rank(double rank) const noexcept {
    if (rank < 0.0) {
        return 0.0;
    }

    switch (config_.profile) {
        case LoadProfile::Constant:
            if (config_.target_rps <= 0.0) {
                return config_.duration_sec + 1.0;
            }
            return rank / config_.target_rps;

        case LoadProfile::Ramp: {
            const double slope = (config_.end_rps - config_.start_rps) / config_.duration_sec;
            if (std::abs(slope) < 1e-12) {
                if (config_.start_rps <= 0.0) {
                    return config_.duration_sec + 1.0;
                }
                return rank / config_.start_rps;
            }
            const double disc = config_.start_rps * config_.start_rps + 2.0 * slope * rank;
            if (disc < 0.0) {
                return config_.duration_sec + 1.0;
            }
            const double t = (-config_.start_rps + std::sqrt(disc)) / slope;
            if (t < 0.0 || !std::isfinite(t)) {
                return config_.duration_sec + 1.0;
            }
            return t;
        }

        case LoadProfile::Spike: {
            const double s0 = config_.spike_start_sec;
            const double s1 = std::min(config_.duration_sec, s0 + config_.spike_duration_sec);
            const double n1 = config_.baseline_rps * s0;
            if (rank < n1 && config_.baseline_rps > 0.0) {
                return rank / config_.baseline_rps;
            }
            const double n2 = n1 + config_.spike_rps * (s1 - s0);
            if (rank < n2 && config_.spike_rps > 0.0) {
                return s0 + (rank - n1) / config_.spike_rps;
            }
            if (config_.baseline_rps <= 0.0) {
                return config_.duration_sec + 1.0;
            }
            return s1 + (rank - n2) / config_.baseline_rps;
        }

        case LoadProfile::Step: {
            double acc = 0.0;
            for (std::size_t i = 0; i < normalized_steps_.size(); ++i) {
                const double seg_start = normalized_steps_[i].at_sec;
                const double seg_end = (i + 1 < normalized_steps_.size())
                                           ? normalized_steps_[i + 1].at_sec
                                           : config_.duration_sec;
                const double seg_rps = normalized_steps_[i].rps;
                const double seg_count = seg_rps * (seg_end - seg_start);
                if (seg_rps > 0.0 && rank <= acc + seg_count) {
                    return seg_start + (rank - acc) / seg_rps;
                }
                acc += seg_count;
            }
            return config_.duration_sec + 1.0;
        }
    }
    return config_.duration_sec + 1.0;
}

bool PacingScheduler::next(ScheduledRequest& out) noexcept {
    // Use midpoint rank (i + 0.5) for unbiased discrete sampling within each interval.
    const double t_base = time_for_rank(static_cast<double>(next_seq_) + 0.5);
    if (t_base > config_.duration_sec || !std::isfinite(t_base)) {
        return false;
    }

    double t = t_base;
    const double local_rps = rps_at(t_base);
    if (config_.arrival_jitter_ratio > 0.0 && local_rps > 0.0) {
        const double max_delta = config_.arrival_jitter_ratio / local_rps;
        std::uniform_real_distribution<double> dist(-max_delta, max_delta);
        t = std::clamp(t_base + dist(rng_), last_scheduled_sec_, config_.duration_sec);
    } else if (t < last_scheduled_sec_) {
        t = last_scheduled_sec_;
    }

    last_scheduled_sec_ = t;
    out.sequence = next_seq_;
    out.scheduled_offset_sec = t;
    out.target_rps_at_send = local_rps;
    ++next_seq_;
    return true;
}

bool PacingScheduler::parse_profile(const std::string& name, LoadProfile& out) noexcept {
    std::string lower;
    lower.reserve(name.size());
    for (char ch : name) {
        lower.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(ch))));
    }
    if (lower == "constant") {
        out = LoadProfile::Constant;
        return true;
    }
    if (lower == "ramp") {
        out = LoadProfile::Ramp;
        return true;
    }
    if (lower == "spike") {
        out = LoadProfile::Spike;
        return true;
    }
    if (lower == "step") {
        out = LoadProfile::Step;
        return true;
    }
    return false;
}

const char* PacingScheduler::profile_name(LoadProfile p) noexcept {
    switch (p) {
        case LoadProfile::Constant:
            return "constant";
        case LoadProfile::Ramp:
            return "ramp";
        case LoadProfile::Spike:
            return "spike";
        case LoadProfile::Step:
            return "step";
    }
    return "constant";
}

uint64_t PacingScheduler::queue_lag_us(
    std::chrono::steady_clock::time_point scheduled_tp,
    std::chrono::steady_clock::time_point actual_start_tp) noexcept {
    if (actual_start_tp <= scheduled_tp) {
        return 0;
    }
    const auto delta = std::chrono::duration_cast<std::chrono::microseconds>(
        actual_start_tp - scheduled_tp);
    return delta.count() > 0 ? static_cast<uint64_t>(delta.count()) : 0ULL;
}

} // namespace chaospulse
