#include "http_worker.hpp"

#include <curl/curl.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <thread>

namespace chaospulse {

void WindowTotals::merge_from(const WindowTotals& other) noexcept {
    sent += other.sent;
    dropped_saturation += other.dropped_saturation;
    ok += other.ok;
    err4xx += other.err4xx;
    err429 += other.err429;
    err5xx += other.err5xx;
    timeouts += other.timeouts;
    conn_resets += other.conn_resets;
    bad_json += other.bad_json;
    truncated_bodies += other.truncated_bodies;
    content_length_mismatches += other.content_length_mismatches;
    latency_us.merge_from(other.latency_us);
    queue_lag_us.merge_from(other.queue_lag_us);
}

void WindowTotals::reset() noexcept {
    scheduled_rps = 0;
    sent = 0;
    dropped_saturation = 0;
    ok = 0;
    err4xx = 0;
    err429 = 0;
    err5xx = 0;
    timeouts = 0;
    conn_resets = 0;
    bad_json = 0;
    truncated_bodies = 0;
    content_length_mismatches = 0;
    in_flight = 0;
    latency_us.reset();
    queue_lag_us.reset();
}

namespace {

// Strict RFC 8259 recursive-descent validator with max depth limit and truncation tracking.
class JsonValidator {
public:
    JsonValidator(const char* data, std::size_t len, std::size_t max_depth) noexcept
        : data_(data), len_(len), max_depth_(max_depth) {}

    JsonCheckResult validate() noexcept {
        skip_ws();
        if (pos_ >= len_) {
            return {false, true, "empty or whitespace-only JSON body"};
        }
        if (!parse_value(0)) {
            return {false, truncated_, reason_};
        }
        skip_ws();
        if (pos_ < len_) {
            return {false, false, "trailing non-whitespace content after JSON value"};
        }
        return {true, false, {}};
    }

private:
    bool fail(const char* msg, bool truncated = false) noexcept {
        if (reason_.empty()) {
            reason_ = msg;
            truncated_ = truncated;
        }
        return false;
    }

    void skip_ws() noexcept {
        while (pos_ < len_) {
            const unsigned char ch = static_cast<unsigned char>(data_[pos_]);
            if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
                ++pos_;
            } else {
                break;
            }
        }
    }

    bool parse_value(std::size_t depth) noexcept {
        if (depth > max_depth_) {
            return fail("JSON nesting depth exceeded maximum limit");
        }
        skip_ws();
        if (pos_ >= len_) {
            return fail("unexpected end of JSON input", true);
        }
        const char ch = data_[pos_];
        switch (ch) {
            case '{': return parse_object(depth + 1);
            case '[': return parse_array(depth + 1);
            case '"': return parse_string();
            case 't': return parse_literal("true");
            case 'f': return parse_literal("false");
            case 'n': return parse_literal("null");
            default:
                if (ch == '-' || (ch >= '0' && ch <= '9')) {
                    return parse_number();
                }
                return fail("invalid token in JSON input");
        }
    }

    bool parse_literal(const char* lit) noexcept {
        const std::size_t n = std::strlen(lit);
        for (std::size_t i = 0; i < n; ++i) {
            if (pos_ >= len_) {
                return fail("truncated JSON literal", true);
            }
            if (data_[pos_] != lit[i]) {
                return fail("malformed JSON literal");
            }
            ++pos_;
        }
        return true;
    }

    static bool is_hex(char ch) noexcept {
        return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
    }

    bool parse_string() noexcept {
        if (pos_ >= len_ || data_[pos_] != '"') {
            return fail("expected '\"'");
        }
        ++pos_;
        while (pos_ < len_) {
            const unsigned char ch = static_cast<unsigned char>(data_[pos_++]);
            if (ch == '"') {
                return true;
            }
            if (ch < 0x20) {
                return fail("unescaped control character in JSON string");
            }
            if (ch == '\\') {
                if (pos_ >= len_) {
                    return fail("truncated escape sequence in JSON string", true);
                }
                const char esc = data_[pos_++];
                switch (esc) {
                    case '"':
                    case '\\':
                    case '/':
                    case 'b':
                    case 'f':
                    case 'n':
                    case 'r':
                    case 't':
                        break;
                    case 'u':
                        for (int i = 0; i < 4; ++i) {
                            if (pos_ >= len_) {
                                return fail("truncated unicode escape in JSON string", true);
                            }
                            if (!is_hex(data_[pos_++])) {
                                return fail("invalid hex digit in unicode escape");
                            }
                        }
                        break;
                    default:
                        return fail("invalid escape character in JSON string");
                }
            }
        }
        return fail("unterminated JSON string", true);
    }

    bool parse_number() noexcept {
        if (data_[pos_] == '-') {
            ++pos_;
            if (pos_ >= len_) {
                return fail("truncated JSON number after '-'", true);
            }
        }
        if (data_[pos_] == '0') {
            ++pos_;
        } else if (data_[pos_] >= '1' && data_[pos_] <= '9') {
            while (pos_ < len_ && data_[pos_] >= '0' && data_[pos_] <= '9') {
                ++pos_;
            }
        } else {
            return fail("invalid JSON number");
        }

        if (pos_ < len_ && data_[pos_] == '.') {
            ++pos_;
            if (pos_ >= len_) {
                return fail("truncated JSON number fraction", true);
            }
            if (data_[pos_] < '0' || data_[pos_] > '9') {
                return fail("missing digits after decimal point in JSON number");
            }
            while (pos_ < len_ && data_[pos_] >= '0' && data_[pos_] <= '9') {
                ++pos_;
            }
        }

        if (pos_ < len_ && (data_[pos_] == 'e' || data_[pos_] == 'E')) {
            ++pos_;
            if (pos_ < len_ && (data_[pos_] == '+' || data_[pos_] == '-')) {
                ++pos_;
            }
            if (pos_ >= len_) {
                return fail("truncated JSON number exponent", true);
            }
            if (data_[pos_] < '0' || data_[pos_] > '9') {
                return fail("missing digits in JSON number exponent");
            }
            while (pos_ < len_ && data_[pos_] >= '0' && data_[pos_] <= '9') {
                ++pos_;
            }
        }
        return true;
    }

    bool parse_array(std::size_t depth) noexcept {
        ++pos_; // skip '['
        skip_ws();
        if (pos_ >= len_) {
            return fail("unterminated JSON array", true);
        }
        if (data_[pos_] == ']') {
            ++pos_;
            return true;
        }
        while (true) {
            if (!parse_value(depth)) {
                return false;
            }
            skip_ws();
            if (pos_ >= len_) {
                return fail("unterminated JSON array", true);
            }
            if (data_[pos_] == ']') {
                ++pos_;
                return true;
            }
            if (data_[pos_] != ',') {
                return fail("expected ',' or ']' in JSON array");
            }
            ++pos_;
        }
    }

    bool parse_object(std::size_t depth) noexcept {
        ++pos_; // skip '{'
        skip_ws();
        if (pos_ >= len_) {
            return fail("unterminated JSON object", true);
        }
        if (data_[pos_] == '}') {
            ++pos_;
            return true;
        }
        while (true) {
            skip_ws();
            if (pos_ >= len_) {
                return fail("unterminated JSON object", true);
            }
            if (!parse_string()) {
                return false;
            }
            skip_ws();
            if (pos_ >= len_) {
                return fail("expected ':' after object key", true);
            }
            if (data_[pos_] != ':') {
                return fail("expected ':' after object key");
            }
            ++pos_;
            if (!parse_value(depth)) {
                return false;
            }
            skip_ws();
            if (pos_ >= len_) {
                return fail("unterminated JSON object", true);
            }
            if (data_[pos_] == '}') {
                ++pos_;
                return true;
            }
            if (data_[pos_] != ',') {
                return fail("expected ',' or '}' in JSON object");
            }
            ++pos_;
        }
    }

    const char* data_;
    std::size_t len_;
    std::size_t max_depth_;
    std::size_t pos_{0};
    bool truncated_{false};
    std::string reason_;
};

struct ResponseCapture {
    std::string body;
    std::size_t max_bytes{ResourceLimits::kMaxBodyBytes};
    std::size_t total_received{0};
    bool overflowed{false};
    bool has_content_length{false};
    int64_t declared_content_length{-1};
};

std::size_t write_callback(char* ptr, std::size_t size, std::size_t nmemb, void* userdata) {
    const std::size_t total = size * nmemb;
    auto* cap = static_cast<ResponseCapture*>(userdata);
    if (cap->total_received + total > cap->max_bytes) {
        cap->overflowed = true;
        return 0; // Abort transfer cleanly via CURLE_WRITE_ERROR
    }
    cap->body.append(ptr, total);
    cap->total_received += total;
    return total;
}

bool starts_with_ci(const char* data, std::size_t len, const char* prefix) noexcept {
    const std::size_t plen = std::strlen(prefix);
    if (len < plen) return false;
    for (std::size_t i = 0; i < plen; ++i) {
        if (std::tolower(static_cast<unsigned char>(data[i])) !=
            std::tolower(static_cast<unsigned char>(prefix[i]))) {
            return false;
        }
    }
    return true;
}

std::size_t header_callback(char* buffer, std::size_t size, std::size_t nitems, void* userdata) {
    const std::size_t total = size * nitems;
    auto* cap = static_cast<ResponseCapture*>(userdata);
    constexpr const char* kPrefix = "content-length:";
    if (starts_with_ci(buffer, total, kPrefix)) {
        const std::size_t plen = std::strlen(kPrefix);
        std::size_t pos = plen;
        while (pos < total && (buffer[pos] == ' ' || buffer[pos] == '\t')) {
            ++pos;
        }
        int64_t val = 0;
        bool saw_digit = false;
        while (pos < total && std::isdigit(static_cast<unsigned char>(buffer[pos]))) {
            saw_digit = true;
            val = val * 10 + (buffer[pos] - '0');
            ++pos;
        }
        if (saw_digit) {
            cap->has_content_length = true;
            cap->declared_content_length = val;
        }
    }
    return total;
}

struct TaskItem {
    uint64_t sequence{0};
    std::chrono::steady_clock::time_point scheduled_tp{};
};

struct WorkerSlot {
    std::mutex mu;
    WindowTotals current;
};

int64_t now_epoch_ms() noexcept {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

std::string uppercase_copy(std::string s) {
    for (char& ch : s) {
        ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
    }
    return s;
}

struct CurlGlobalGuard {
    CurlGlobalGuard() { curl_global_init(CURL_GLOBAL_DEFAULT); }
    ~CurlGlobalGuard() { curl_global_cleanup(); }
};

void ensure_curl_global() {
    static CurlGlobalGuard guard;
    (void)guard;
}

} // namespace

JsonCheckResult validate_json_strict(const std::string& input, std::size_t max_depth) noexcept {
    JsonValidator validator(input.data(), input.size(), max_depth);
    return validator.validate();
}

LoadEngine::LoadEngine(WorkerConfig worker_cfg, ScheduleConfig sched_cfg)
    : worker_cfg_(std::move(worker_cfg)), sched_cfg_(std::move(sched_cfg)) {
    worker_cfg_.concurrency =
        std::clamp<std::size_t>(worker_cfg_.concurrency, 1, ResourceLimits::kMaxConcurrency);
    worker_cfg_.max_open_sockets =
        std::clamp<std::size_t>(worker_cfg_.max_open_sockets, 1, ResourceLimits::kMaxConcurrency);
    worker_cfg_.max_body_bytes =
        std::clamp<std::size_t>(worker_cfg_.max_body_bytes, 1, ResourceLimits::kMaxBodyBytes);
    worker_cfg_.method = uppercase_copy(worker_cfg_.method.empty() ? "GET" : worker_cfg_.method);
}

RunSummary LoadEngine::run(std::atomic<bool>& stop_requested,
                           const volatile std::sig_atomic_t* external_sig_stop,
                           const TickCallback& on_tick) {
    ensure_curl_global();

    PacingScheduler scheduler(sched_cfg_);
    InFlightLimiter limiter(worker_cfg_.concurrency);

    const std::size_t num_workers = worker_cfg_.concurrency;
    const long max_connects_per_worker = static_cast<long>(
        std::max<std::size_t>(1, std::min<std::size_t>(worker_cfg_.max_open_sockets, 8)));

    std::vector<std::unique_ptr<WorkerSlot>> slots;
    slots.reserve(num_workers);
    for (std::size_t i = 0; i < num_workers; ++i) {
        slots.push_back(std::make_unique<WorkerSlot>());
    }

    std::mutex queue_mu;
    std::condition_variable queue_cv;
    std::deque<TaskItem> queue;
    bool scheduling_done = false;
    bool force_abort = false;

    std::atomic<uint64_t> dropped_saturation_window{0};
    std::atomic<uint64_t> total_dropped_saturation{0};

    // Build shared immutable header list per worker cleanly inside each worker thread.
    auto worker_fn = [&](std::size_t worker_idx) {
        CURL* curl = curl_easy_init();
        curl_slist* header_list = nullptr;

        if (curl != nullptr) {
            curl_easy_setopt(curl, CURLOPT_URL, worker_cfg_.target_url.c_str());
            curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
            // Disable redirects to prevent SSRF bypass via 301/302/307 to internal/metadata hosts.
            curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
            curl_easy_setopt(curl, CURLOPT_MAXCONNECTS, max_connects_per_worker);
            curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, worker_cfg_.connect_timeout_ms);
            curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, worker_cfg_.request_timeout_ms);
            curl_easy_setopt(curl, CURLOPT_TCP_KEEPALIVE, 1L);
            curl_easy_setopt(curl, CURLOPT_USERAGENT, "ChaosPulse-Engine/1.0");
            curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "");
            curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, write_callback);
            curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, header_callback);
            curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, worker_cfg_.verify_tls ? 1L : 0L);
            curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, worker_cfg_.verify_tls ? 2L : 0L);
#if defined(LIBCURL_VERSION_NUM) && LIBCURL_VERSION_NUM >= 0x075500
            curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "http,https");
#else
            curl_easy_setopt(curl, CURLOPT_PROTOCOLS, CURLPROTO_HTTP | CURLPROTO_HTTPS);
#endif

            if (worker_cfg_.method == "HEAD") {
                curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
            } else if (worker_cfg_.method != "GET") {
                curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, worker_cfg_.method.c_str());
                if (!worker_cfg_.body.empty()) {
                    curl_easy_setopt(curl, CURLOPT_POSTFIELDS, worker_cfg_.body.c_str());
                    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE,
                                     static_cast<long>(worker_cfg_.body.size()));
                }
            }

            if (!worker_cfg_.run_id.empty()) {
                const std::string h = "X-ChaosPulse-Run-Id: " + worker_cfg_.run_id;
                header_list = curl_slist_append(header_list, h.c_str());
            }
            if (!worker_cfg_.body.empty() && !worker_cfg_.content_type.empty()) {
                const std::string ct = "Content-Type: " + worker_cfg_.content_type;
                header_list = curl_slist_append(header_list, ct.c_str());
            }
            for (const auto& h : worker_cfg_.headers) {
                header_list = curl_slist_append(header_list, h.c_str());
            }
            // Keep HTTP/1.1 persistent connection explicitly enabled.
            header_list = curl_slist_append(header_list, "Connection: keep-alive");
            curl_easy_setopt(curl, CURLOPT_HTTPHEADER, header_list);
        }

        WorkerSlot& slot = *slots[worker_idx];
        ResponseCapture capture;
        capture.max_bytes = worker_cfg_.max_body_bytes;
        capture.body.reserve(std::min<std::size_t>(worker_cfg_.max_body_bytes, 4096));

        while (true) {
            TaskItem item;
            {
                std::unique_lock<std::mutex> lk(queue_mu);
                queue_cv.wait(lk, [&]() {
                    return !queue.empty() || scheduling_done || force_abort;
                });
                if (force_abort && queue.empty()) {
                    break;
                }
                if (queue.empty()) {
                    if (scheduling_done) {
                        break;
                    }
                    continue;
                }
                item = queue.front();
                queue.pop_front();
            }

            const auto start_tp = std::chrono::steady_clock::now();
            const uint64_t lag_us = PacingScheduler::queue_lag_us(item.scheduled_tp, start_tp);

            OutcomeKind outcome = OutcomeKind::ConnReset;
            bool was_truncated = false;
            bool cl_mismatch = false;

            if (curl != nullptr) {
                capture.body.clear();
                capture.total_received = 0;
                capture.overflowed = false;
                capture.has_content_length = false;
                capture.declared_content_length = -1;

                curl_easy_setopt(curl, CURLOPT_WRITEDATA, &capture);
                curl_easy_setopt(curl, CURLOPT_HEADERDATA, &capture);

                const CURLcode rc = curl_easy_perform(curl);
                long http_code = 0;
                curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_code);

                if (rc == CURLE_OPERATION_TIMEDOUT) {
                    outcome = OutcomeKind::Timeout;
                } else if (rc == CURLE_PARTIAL_FILE) {
                    outcome = OutcomeKind::BadJsonOrCorrupt;
                    was_truncated = true;
                } else if (rc == CURLE_WRITE_ERROR && capture.overflowed) {
                    outcome = OutcomeKind::BadJsonOrCorrupt;
                    was_truncated = true;
                } else if (rc != CURLE_OK) {
                    // Includes CURLE_COULDNT_CONNECT, CURLE_RECV_ERROR, CURLE_SEND_ERROR,
                    // CURLE_GOT_NOTHING, CURLE_SSL_CONNECT_ERROR, CURLE_COULDNT_RESOLVE_HOST
                    outcome = OutcomeKind::ConnReset;
                } else {
                    if (worker_cfg_.method != "HEAD" && capture.has_content_length &&
                        capture.declared_content_length >= 0 &&
                        static_cast<uint64_t>(capture.declared_content_length) !=
                            capture.total_received) {
                        cl_mismatch = true;
                        outcome = OutcomeKind::BadJsonOrCorrupt;
                    } else if (http_code == 429) {
                        outcome = OutcomeKind::Err429;
                    } else if (http_code >= 500 && http_code < 600) {
                        outcome = OutcomeKind::Err5xx;
                    } else if (http_code >= 400 && http_code < 500) {
                        outcome = OutcomeKind::Err4xx;
                    } else if (http_code >= 200 && http_code < 300) {
                        if (worker_cfg_.expect_json && worker_cfg_.method != "HEAD" &&
                            http_code != 204) {
                            const JsonCheckResult jc = validate_json_strict(capture.body);
                            if (!jc.valid) {
                                outcome = OutcomeKind::BadJsonOrCorrupt;
                                was_truncated = jc.truncated;
                            } else {
                                outcome = OutcomeKind::Ok2xx;
                            }
                        } else {
                            outcome = OutcomeKind::Ok2xx;
                        }
                    } else {
                        // Unexpected 1xx/3xx (redirects disabled)
                        outcome = OutcomeKind::Err4xx;
                    }
                }
            }

            const auto end_tp = std::chrono::steady_clock::now();
            const uint64_t elapsed_us = static_cast<uint64_t>(
                std::max<int64_t>(0, std::chrono::duration_cast<std::chrono::microseconds>(
                                         end_tp - start_tp)
                                         .count()));

            {
                std::lock_guard<std::mutex> slk(slot.mu);
                ++slot.current.sent;
                slot.current.latency_us.record_us(elapsed_us);
                slot.current.queue_lag_us.record_us(lag_us);
                switch (outcome) {
                    case OutcomeKind::Ok2xx:
                        ++slot.current.ok;
                        break;
                    case OutcomeKind::Err4xx:
                        ++slot.current.err4xx;
                        break;
                    case OutcomeKind::Err429:
                        ++slot.current.err429;
                        break;
                    case OutcomeKind::Err5xx:
                        ++slot.current.err5xx;
                        break;
                    case OutcomeKind::Timeout:
                        ++slot.current.timeouts;
                        break;
                    case OutcomeKind::ConnReset:
                        ++slot.current.conn_resets;
                        break;
                    case OutcomeKind::BadJsonOrCorrupt:
                        ++slot.current.bad_json;
                        if (was_truncated) ++slot.current.truncated_bodies;
                        if (cl_mismatch) ++slot.current.content_length_mismatches;
                        break;
                }
            }

            limiter.release();
        }

        if (header_list != nullptr) {
            curl_slist_free_all(header_list);
        }
        if (curl != nullptr) {
            curl_easy_cleanup(curl);
        }
    };

    std::vector<std::thread> workers;
    workers.reserve(num_workers);
    for (std::size_t i = 0; i < num_workers; ++i) {
        workers.emplace_back(worker_fn, i);
    }

    auto should_stop = [&]() noexcept -> bool {
        if (stop_requested.load(std::memory_order_acquire)) return true;
        if (external_sig_stop != nullptr && *external_sig_stop != 0) return true;
        return false;
    };

    const auto run_start = std::chrono::steady_clock::now();
    uint64_t tick_seq = 0;
    auto next_tick = run_start + std::chrono::seconds(1);

    WindowTotals overall_totals;
    auto harvest_window = [&](double elapsed_sec) {
        WindowTotals agg;
        for (auto& slot : slots) {
            std::lock_guard<std::mutex> slk(slot->mu);
            agg.merge_from(slot->current);
            slot->current.reset();
        }
        agg.dropped_saturation = dropped_saturation_window.exchange(0, std::memory_order_acq_rel);
        agg.in_flight = static_cast<uint64_t>(limiter.active());
        agg.scheduled_rps = static_cast<uint64_t>(std::llround(scheduler.rps_at(elapsed_sec)));

        overall_totals.merge_from(agg);
        return agg;
    };

    bool stopped_early = false;
    ScheduledRequest req;
    while (scheduler.next(req)) {
        const auto target_tp =
            run_start + std::chrono::duration_cast<std::chrono::steady_clock::duration>(
                            std::chrono::duration<double>(req.scheduled_offset_sec));

        while (true) {
            if (should_stop()) {
                stopped_early = true;
                break;
            }
            const auto now = std::chrono::steady_clock::now();
            if (now >= next_tick) {
                ++tick_seq;
                const double elapsed_s =
                    std::chrono::duration<double>(now - run_start).count();
                WindowTotals tick = harvest_window(elapsed_s);
                if (on_tick) {
                    on_tick(tick_seq, now_epoch_ms(), elapsed_s, tick);
                }
                next_tick += std::chrono::seconds(1);
                if (next_tick < now) {
                    next_tick = now + std::chrono::seconds(1);
                }
            }
            if (now >= target_tp) {
                break;
            }
            const auto wake_tp = std::min(target_tp, next_tick);
            const auto remain = wake_tp - now;
            if (remain > std::chrono::microseconds(250)) {
                std::this_thread::sleep_for(std::min<std::chrono::steady_clock::duration>(
                    remain, std::chrono::milliseconds(5)));
            } else {
                std::this_thread::yield();
            }
        }

        if (stopped_early) {
            break;
        }

        // Open-loop dispatch: if all worker slots are saturated, drop & record explicitly.
        if (limiter.try_acquire()) {
            {
                std::lock_guard<std::mutex> lk(queue_mu);
                queue.push_back(TaskItem{req.sequence, target_tp});
            }
            queue_cv.notify_one();
        } else {
            dropped_saturation_window.fetch_add(1, std::memory_order_relaxed);
            total_dropped_saturation.fetch_add(1, std::memory_order_relaxed);
        }
    }

    // Signal no new requests will be scheduled, then drain active requests up to gracePeriodMs.
    const auto drain_deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max<long>(0, worker_cfg_.grace_period_ms));
    {
        std::lock_guard<std::mutex> lk(queue_mu);
        scheduling_done = true;
        if (stopped_early) {
            // Stop scheduling & drop not-yet-started queued items; allow in-flight to drain.
            while (!queue.empty()) {
                queue.pop_front();
                limiter.release();
            }
        }
    }
    queue_cv.notify_all();

    while (limiter.active() > 0 && std::chrono::steady_clock::now() < drain_deadline) {
        const auto now = std::chrono::steady_clock::now();
        if (now >= next_tick) {
            ++tick_seq;
            const double elapsed_s = std::chrono::duration<double>(now - run_start).count();
            WindowTotals tick = harvest_window(elapsed_s);
            if (on_tick) {
                on_tick(tick_seq, now_epoch_ms(), elapsed_s, tick);
            }
            next_tick += std::chrono::seconds(1);
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }

    // If grace period elapsed with work still queued, drop unstarted items so workers exit immediately.
    {
        std::lock_guard<std::mutex> lk(queue_mu);
        force_abort = true;
        while (!queue.empty()) {
            queue.pop_front();
            limiter.release();
        }
    }
    queue_cv.notify_all();

    for (auto& w : workers) {
        if (w.joinable()) {
            w.join();
        }
    }

    // Flush final tick if any requests or drops occurred since the previous tick boundary.
    const auto run_end = std::chrono::steady_clock::now();
    const double total_duration_sec =
        std::max(0.001, std::chrono::duration<double>(run_end - run_start).count());
    WindowTotals final_tick = harvest_window(total_duration_sec);
    if (final_tick.sent > 0 || final_tick.dropped_saturation > 0 || tick_seq == 0) {
        ++tick_seq;
        if (on_tick) {
            on_tick(tick_seq, now_epoch_ms(), total_duration_sec, final_tick);
        }
    }

    RunSummary summary;
    summary.run_id = worker_cfg_.run_id;
    summary.exit_reason = stopped_early ? "stopped" : "completed";
    summary.total_sent = overall_totals.sent;
    summary.total_ok = overall_totals.ok;
    summary.total_err4xx = overall_totals.err4xx;
    summary.total_err429 = overall_totals.err429;
    summary.total_err5xx = overall_totals.err5xx;
    summary.total_timeouts = overall_totals.timeouts;
    summary.total_conn_resets = overall_totals.conn_resets;
    summary.total_bad_json = overall_totals.bad_json;
    summary.total_dropped_saturation = total_dropped_saturation.load(std::memory_order_relaxed);
    summary.overall_p50_ms = overall_totals.latency_us.percentile_ms(0.50);
    summary.overall_p95_ms = overall_totals.latency_us.percentile_ms(0.95);
    summary.overall_p99_ms = overall_totals.latency_us.percentile_ms(0.99);
    summary.overall_p999_ms = overall_totals.latency_us.percentile_ms(0.999);
    summary.max_observed_ms = overall_totals.latency_us.max_ms();
    summary.duration_sec = total_duration_sec;
    summary.achieved_rps = static_cast<double>(summary.total_sent) / total_duration_sec;
    return summary;
}

} // namespace chaospulse
