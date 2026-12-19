#include "http_worker.hpp"
#include "pacing_scheduler.hpp"
#include "safety_guard.hpp"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cmath>
#include <csignal>
#include <cstdint>
#include <cstdlib>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <variant>
#include <vector>

namespace {

volatile std::sig_atomic_t g_sig_stop = 0;

void handle_signal(int /*sig*/) {
    g_sig_stop = 1;
}

// Minimal zero-dependency JSON AST & parser for reading engine configuration.
struct JsonValue {
    using Object = std::map<std::string, JsonValue>;
    using Array = std::vector<JsonValue>;
    std::variant<std::nullptr_t, bool, double, std::string, Array, Object> data{nullptr};

    [[nodiscard]] bool is_object() const noexcept { return std::holds_alternative<Object>(data); }
    [[nodiscard]] bool is_array() const noexcept { return std::holds_alternative<Array>(data); }
    [[nodiscard]] bool is_string() const noexcept { return std::holds_alternative<std::string>(data); }
    [[nodiscard]] bool is_number() const noexcept { return std::holds_alternative<double>(data); }
    [[nodiscard]] bool is_bool() const noexcept { return std::holds_alternative<bool>(data); }

    [[nodiscard]] const JsonValue* get(const std::string& key) const noexcept {
        if (!is_object()) return nullptr;
        const auto& obj = std::get<Object>(data);
        auto it = obj.find(key);
        return it == obj.end() ? nullptr : &it->second;
    }

    [[nodiscard]] std::string as_string(const std::string& fallback = "") const {
        return is_string() ? std::get<std::string>(data) : fallback;
    }
    [[nodiscard]] double as_double(double fallback = 0.0) const noexcept {
        return is_number() ? std::get<double>(data) : fallback;
    }
    [[nodiscard]] int64_t as_int(int64_t fallback = 0) const noexcept {
        return is_number() ? static_cast<int64_t>(std::llround(std::get<double>(data))) : fallback;
    }
    [[nodiscard]] bool as_bool(bool fallback = false) const noexcept {
        return is_bool() ? std::get<bool>(data) : fallback;
    }
};

class MiniJsonParser {
public:
    explicit MiniJsonParser(const std::string& src) : src_(src) {}

    bool parse(JsonValue& out, std::string& err) {
        skip_ws();
        if (!parse_value(out, 0, err)) return false;
        skip_ws();
        if (pos_ != src_.size()) {
            err = "trailing characters after JSON root";
            return false;
        }
        return true;
    }

private:
    void skip_ws() noexcept {
        while (pos_ < src_.size() &&
               (src_[pos_] == ' ' || src_[pos_] == '\t' || src_[pos_] == '\r' || src_[pos_] == '\n')) {
            ++pos_;
        }
    }

    bool parse_value(JsonValue& out, int depth, std::string& err) {
        if (depth > 32) {
            err = "config JSON depth exceeded";
            return false;
        }
        skip_ws();
        if (pos_ >= src_.size()) {
            err = "unexpected end of config JSON";
            return false;
        }
        const char ch = src_[pos_];
        if (ch == '{') return parse_object(out, depth + 1, err);
        if (ch == '[') return parse_array(out, depth + 1, err);
        if (ch == '"') {
            std::string s;
            if (!parse_string(s, err)) return false;
            out.data = std::move(s);
            return true;
        }
        if (src_.compare(pos_, 4, "true") == 0) {
            pos_ += 4;
            out.data = true;
            return true;
        }
        if (src_.compare(pos_, 5, "false") == 0) {
            pos_ += 5;
            out.data = false;
            return true;
        }
        if (src_.compare(pos_, 4, "null") == 0) {
            pos_ += 4;
            out.data = nullptr;
            return true;
        }
        if (ch == '-' || std::isdigit(static_cast<unsigned char>(ch))) {
            return parse_number(out, err);
        }
        err = "unexpected token in config JSON";
        return false;
    }

    bool parse_string(std::string& out, std::string& err) {
        if (pos_ >= src_.size() || src_[pos_] != '"') {
            err = "expected string quote";
            return false;
        }
        ++pos_;
        out.clear();
        while (pos_ < src_.size()) {
            const char ch = src_[pos_++];
            if (ch == '"') return true;
            if (ch == '\\') {
                if (pos_ >= src_.size()) {
                    err = "unterminated escape sequence";
                    return false;
                }
                const char esc = src_[pos_++];
                switch (esc) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    case 'u': {
                        if (pos_ + 4 > src_.size()) {
                            err = "truncated unicode escape";
                            return false;
                        }
                        const std::string hex = src_.substr(pos_, 4);
                        pos_ += 4;
                        unsigned long cp = 0;
                        try {
                            cp = std::stoul(hex, nullptr, 16);
                        } catch (...) {
                            err = "invalid unicode escape";
                            return false;
                        }
                        if (cp < 0x80) {
                            out.push_back(static_cast<char>(cp));
                        } else if (cp < 0x800) {
                            out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
                            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                        } else {
                            out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
                            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                        }
                        break;
                    }
                    default:
                        err = "unsupported escape character";
                        return false;
                }
            } else {
                out.push_back(ch);
            }
        }
        err = "unterminated string";
        return false;
    }

    bool parse_number(JsonValue& out, std::string& err) {
        const char* start = src_.c_str() + pos_;
        char* end_ptr = nullptr;
        const double v = std::strtod(start, &end_ptr);
        if (end_ptr == start || !std::isfinite(v)) {
            err = "invalid numeric value in config JSON";
            return false;
        }
        pos_ = static_cast<std::size_t>(end_ptr - src_.c_str());
        out.data = v;
        return true;
    }

    bool parse_array(JsonValue& out, int depth, std::string& err) {
        ++pos_;
        JsonValue::Array arr;
        skip_ws();
        if (pos_ < src_.size() && src_[pos_] == ']') {
            ++pos_;
            out.data = std::move(arr);
            return true;
        }
        while (true) {
            JsonValue elem;
            if (!parse_value(elem, depth, err)) return false;
            arr.push_back(std::move(elem));
            skip_ws();
            if (pos_ >= src_.size()) {
                err = "unterminated array";
                return false;
            }
            if (src_[pos_] == ']') {
                ++pos_;
                out.data = std::move(arr);
                return true;
            }
            if (src_[pos_] != ',') {
                err = "expected ',' in array";
                return false;
            }
            ++pos_;
        }
    }

    bool parse_object(JsonValue& out, int depth, std::string& err) {
        ++pos_;
        JsonValue::Object obj;
        skip_ws();
        if (pos_ < src_.size() && src_[pos_] == '}') {
            ++pos_;
            out.data = std::move(obj);
            return true;
        }
        while (true) {
            skip_ws();
            std::string key;
            if (!parse_string(key, err)) return false;
            skip_ws();
            if (pos_ >= src_.size() || src_[pos_] != ':') {
                err = "expected ':' after object key";
                return false;
            }
            ++pos_;
            JsonValue val;
            if (!parse_value(val, depth, err)) return false;
            obj[std::move(key)] = std::move(val);
            skip_ws();
            if (pos_ >= src_.size()) {
                err = "unterminated object";
                return false;
            }
            if (src_[pos_] == '}') {
                ++pos_;
                out.data = std::move(obj);
                return true;
            }
            if (src_[pos_] != ',') {
                err = "expected ',' in object";
                return false;
            }
            ++pos_;
        }
    }

    const std::string& src_;
    std::size_t pos_{0};
};

std::string json_escape(const std::string& s) {
    std::ostringstream oss;
    for (unsigned char ch : s) {
        switch (ch) {
            case '"': oss << "\\\""; break;
            case '\\': oss << "\\\\"; break;
            case '\b': oss << "\\b"; break;
            case '\f': oss << "\\f"; break;
            case '\n': oss << "\\n"; break;
            case '\r': oss << "\\r"; break;
            case '\t': oss << "\\t"; break;
            default:
                if (ch < 0x20) {
                    oss << "\\u" << std::hex << std::setw(4) << std::setfill('0')
                        << static_cast<int>(ch) << std::dec;
                } else {
                    oss << static_cast<char>(ch);
                }
        }
    }
    return oss.str();
}

void emit_error_and_summary(const std::string& run_id,
                            const std::string& code,
                            const std::string& message) {
    std::cout << "{\"type\":\"error\",\"runId\":\"" << json_escape(run_id)
              << "\",\"code\":\"" << json_escape(code)
              << "\",\"message\":\"" << json_escape(message) << "\"}\n";
    std::cout << "{\"type\":\"summary\",\"runId\":\"" << json_escape(run_id)
              << "\",\"exitReason\":\"error\",\"totalSent\":0,\"totalOk\":0"
              << ",\"totalErr5xx\":0,\"totalTimeouts\":0,\"totalConnResets\":0"
              << ",\"totalBadJson\":0,\"totalDroppedSaturation\":0"
              << ",\"overallP50\":0.0,\"overallP95\":0.0,\"overallP99\":0.0"
              << ",\"overallP999\":0.0,\"maxObservedMs\":0.0"
              << ",\"durationSec\":0.0,\"achievedRps\":0.0}\n";
    std::cout.flush();
}

std::string fmt_num(double v, int prec = 2) {
    if (!std::isfinite(v)) return "0.0";
    std::ostringstream oss;
    oss << std::fixed << std::setprecision(prec) << v;
    return oss.str();
}

void print_usage() {
    std::cerr << "Usage: chaospulse-engine [--config <path|->]\n"
              << "   or: chaospulse-engine --url <http://...> [options]\n"
              << "Options:\n"
              << "  --run-id <id>             Run identifier sent in X-ChaosPulse-Run-Id\n"
              << "  --method <GET|POST|...>   HTTP method (default GET)\n"
              << "  --body <json>             Request payload body\n"
              << "  --profile <constant|ramp|spike|step>\n"
              << "  --rps <num>               Target RPS (constant, <= 2000)\n"
              << "  --start-rps <num>         Ramp start RPS\n"
              << "  --end-rps <num>           Ramp end RPS\n"
              << "  --baseline-rps <num>      Spike baseline RPS\n"
              << "  --spike-rps <num>         Spike peak RPS\n"
              << "  --spike-start <sec>       Spike start offset in seconds\n"
              << "  --spike-duration <sec>    Spike duration in seconds\n"
              << "  --duration <sec>          Total run duration (<= 120)\n"
              << "  --concurrency <n>         Max in-flight worker concurrency (<= 200)\n"
              << "  --max-body-bytes <n>      Max response body size (<= 1048576)\n"
              << "  --timeout-ms <ms>         Per-request timeout\n"
              << "  --connect-timeout-ms <ms> Connect timeout\n"
              << "  --grace-period-ms <ms>    Drain grace period on SIGTERM/SIGINT\n"
              << "  --seed <uint64>           Deterministic PRNG seed\n"
              << "  --expect-json <true|false>\n"
              << "  --header <Name: Value>    Extra HTTP header (repeatable)\n";
}

bool apply_json_config(const JsonValue& root,
                       chaospulse::WorkerConfig& wcfg,
                       chaospulse::ScheduleConfig& scfg,
                       chaospulse::ResourceLimits& limits,
                       std::string& err) {
    if (!root.is_object()) {
        err = "root config must be a JSON object";
        return false;
    }

    if (const auto* v = root.get("runId")) wcfg.run_id = v->as_string(wcfg.run_id);
    if (const auto* v = root.get("url")) wcfg.target_url = v->as_string(wcfg.target_url);
    if (const auto* v = root.get("targetUrl")) wcfg.target_url = v->as_string(wcfg.target_url);
    if (const auto* v = root.get("method")) wcfg.method = v->as_string(wcfg.method);
    if (const auto* v = root.get("body")) {
        if (v->is_string()) {
            wcfg.body = v->as_string();
        }
    }
    if (const auto* v = root.get("contentType")) wcfg.content_type = v->as_string(wcfg.content_type);
    if (const auto* v = root.get("headers")) {
        if (v->is_array()) {
            for (const auto& item : std::get<JsonValue::Array>(v->data)) {
                if (item.is_string()) wcfg.headers.push_back(item.as_string());
            }
        } else if (v->is_object()) {
            for (const auto& [k, val] : std::get<JsonValue::Object>(v->data)) {
                if (val.is_string()) {
                    wcfg.headers.push_back(k + ": " + val.as_string());
                }
            }
        }
    }

    if (const auto* v = root.get("concurrency")) {
        const int64_t c = v->as_int(static_cast<int64_t>(wcfg.concurrency));
        if (c < 0) {
            err = "concurrency must be non-negative";
            return false;
        }
        wcfg.concurrency = static_cast<std::size_t>(c);
    }
    if (const auto* v = root.get("maxOpenSockets")) {
        const int64_t s = v->as_int(static_cast<int64_t>(wcfg.max_open_sockets));
        if (s < 0) {
            err = "maxOpenSockets must be non-negative";
            return false;
        }
        wcfg.max_open_sockets = static_cast<std::size_t>(s);
    }
    if (const auto* v = root.get("maxBodyBytes")) {
        const int64_t b = v->as_int(static_cast<int64_t>(wcfg.max_body_bytes));
        if (b < 0) {
            err = "maxBodyBytes must be non-negative";
            return false;
        }
        wcfg.max_body_bytes = static_cast<std::size_t>(b);
    }
    if (const auto* v = root.get("timeoutMs")) {
        wcfg.request_timeout_ms = static_cast<long>(v->as_int(wcfg.request_timeout_ms));
    }
    if (const auto* v = root.get("connectTimeoutMs")) {
        wcfg.connect_timeout_ms = static_cast<long>(v->as_int(wcfg.connect_timeout_ms));
    }
    if (const auto* v = root.get("gracePeriodMs")) {
        wcfg.grace_period_ms = static_cast<long>(v->as_int(wcfg.grace_period_ms));
    }
    if (const auto* v = root.get("expectJson")) {
        wcfg.expect_json = v->as_bool(wcfg.expect_json);
    }
    if (const auto* v = root.get("verifyTls")) {
        wcfg.verify_tls = v->as_bool(wcfg.verify_tls);
    }

    if (const auto* v = root.get("profile")) {
        if (!chaospulse::PacingScheduler::parse_profile(v->as_string(), scfg.profile)) {
            err = "unknown load profile: " + v->as_string();
            return false;
        }
    }
    if (const auto* v = root.get("durationSec")) scfg.duration_sec = v->as_double(scfg.duration_sec);
    if (const auto* v = root.get("targetRps")) scfg.target_rps = v->as_double(scfg.target_rps);
    if (const auto* v = root.get("rps")) scfg.target_rps = v->as_double(scfg.target_rps);
    if (const auto* v = root.get("startRps")) scfg.start_rps = v->as_double(scfg.start_rps);
    if (const auto* v = root.get("endRps")) scfg.end_rps = v->as_double(scfg.end_rps);
    if (const auto* v = root.get("baselineRps")) scfg.baseline_rps = v->as_double(scfg.baseline_rps);
    if (const auto* v = root.get("spikeRps")) scfg.spike_rps = v->as_double(scfg.spike_rps);
    if (const auto* v = root.get("spikeStartSec")) scfg.spike_start_sec = v->as_double(scfg.spike_start_sec);
    if (const auto* v = root.get("spikeDurationSec")) scfg.spike_duration_sec = v->as_double(scfg.spike_duration_sec);
    if (const auto* v = root.get("arrivalJitterRatio")) {
        scfg.arrival_jitter_ratio = v->as_double(scfg.arrival_jitter_ratio);
    }
    if (const auto* v = root.get("seed")) {
        if (v->is_number()) {
            const double d = v->as_double();
            if (d >= 0.0) {
                scfg.has_seed = true;
                scfg.seed = static_cast<uint64_t>(d);
            }
        } else if (v->is_string()) {
            scfg.has_seed = true;
            scfg.seed = std::strtoull(v->as_string().c_str(), nullptr, 10);
        }
    }
    if (const auto* v = root.get("steps")) {
        if (v->is_array()) {
            scfg.steps.clear();
            for (const auto& item : std::get<JsonValue::Array>(v->data)) {
                if (!item.is_object()) continue;
                chaospulse::StepStage st;
                if (const auto* at = item.get("atSec")) st.at_sec = at->as_double(0.0);
                if (const auto* rps = item.get("rps")) st.rps = rps->as_double(0.0);
                scfg.steps.push_back(st);
            }
        }
    }

    // Peak RPS across profile must satisfy global resource ceiling.
    double peak_rps = scfg.target_rps;
    switch (scfg.profile) {
        case chaospulse::LoadProfile::Constant:
            peak_rps = scfg.target_rps;
            break;
        case chaospulse::LoadProfile::Ramp:
            peak_rps = std::max(scfg.start_rps, scfg.end_rps);
            break;
        case chaospulse::LoadProfile::Spike:
            peak_rps = std::max(scfg.baseline_rps, scfg.spike_rps);
            break;
        case chaospulse::LoadProfile::Step:
            peak_rps = scfg.target_rps;
            for (const auto& st : scfg.steps) {
                peak_rps = std::max(peak_rps, st.rps);
            }
            break;
    }

    limits.concurrency = wcfg.concurrency;
    limits.duration_sec = scfg.duration_sec;
    limits.target_rps = peak_rps;
    limits.max_body_bytes = wcfg.max_body_bytes;
    limits.max_open_sockets = wcfg.max_open_sockets;
    return true;
}

} // namespace

int main(int argc, char** argv) {
    std::signal(SIGINT, handle_signal);
#ifdef SIGTERM
    std::signal(SIGTERM, handle_signal);
#endif

    chaospulse::WorkerConfig wcfg;
    chaospulse::ScheduleConfig scfg;
    chaospulse::ResourceLimits limits;
    std::string config_path;

    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        auto need_value = [&](const char* flag) -> const char* {
            if (i + 1 >= argc) {
                std::cerr << "Missing value for " << flag << "\n";
                return nullptr;
            }
            return argv[++i];
        };

        if (arg == "--help" || arg == "-h") {
            print_usage();
            return 0;
        } else if (arg == "--config") {
            const char* v = need_value("--config");
            if (!v) return 2;
            config_path = v;
        } else if (arg == "--url") {
            const char* v = need_value("--url");
            if (!v) return 2;
            wcfg.target_url = v;
        } else if (arg == "--run-id") {
            const char* v = need_value("--run-id");
            if (!v) return 2;
            wcfg.run_id = v;
        } else if (arg == "--method") {
            const char* v = need_value("--method");
            if (!v) return 2;
            wcfg.method = v;
        } else if (arg == "--body") {
            const char* v = need_value("--body");
            if (!v) return 2;
            wcfg.body = v;
        } else if (arg == "--profile") {
            const char* v = need_value("--profile");
            if (!v) return 2;
            if (!chaospulse::PacingScheduler::parse_profile(v, scfg.profile)) {
                emit_error_and_summary(wcfg.run_id, "INVALID_PROFILE",
                                       std::string("Unknown profile: ") + v);
                return 2;
            }
        } else if (arg == "--rps") {
            const char* v = need_value("--rps");
            if (!v) return 2;
            scfg.target_rps = std::strtod(v, nullptr);
        } else if (arg == "--start-rps") {
            const char* v = need_value("--start-rps");
            if (!v) return 2;
            scfg.start_rps = std::strtod(v, nullptr);
        } else if (arg == "--end-rps") {
            const char* v = need_value("--end-rps");
            if (!v) return 2;
            scfg.end_rps = std::strtod(v, nullptr);
        } else if (arg == "--baseline-rps") {
            const char* v = need_value("--baseline-rps");
            if (!v) return 2;
            scfg.baseline_rps = std::strtod(v, nullptr);
        } else if (arg == "--spike-rps") {
            const char* v = need_value("--spike-rps");
            if (!v) return 2;
            scfg.spike_rps = std::strtod(v, nullptr);
        } else if (arg == "--spike-start") {
            const char* v = need_value("--spike-start");
            if (!v) return 2;
            scfg.spike_start_sec = std::strtod(v, nullptr);
        } else if (arg == "--spike-duration") {
            const char* v = need_value("--spike-duration");
            if (!v) return 2;
            scfg.spike_duration_sec = std::strtod(v, nullptr);
        } else if (arg == "--duration") {
            const char* v = need_value("--duration");
            if (!v) return 2;
            scfg.duration_sec = std::strtod(v, nullptr);
        } else if (arg == "--concurrency") {
            const char* v = need_value("--concurrency");
            if (!v) return 2;
            wcfg.concurrency = static_cast<std::size_t>(std::strtoull(v, nullptr, 10));
        } else if (arg == "--max-body-bytes") {
            const char* v = need_value("--max-body-bytes");
            if (!v) return 2;
            wcfg.max_body_bytes = static_cast<std::size_t>(std::strtoull(v, nullptr, 10));
        } else if (arg == "--timeout-ms") {
            const char* v = need_value("--timeout-ms");
            if (!v) return 2;
            wcfg.request_timeout_ms = std::strtol(v, nullptr, 10);
        } else if (arg == "--connect-timeout-ms") {
            const char* v = need_value("--connect-timeout-ms");
            if (!v) return 2;
            wcfg.connect_timeout_ms = std::strtol(v, nullptr, 10);
        } else if (arg == "--grace-period-ms") {
            const char* v = need_value("--grace-period-ms");
            if (!v) return 2;
            wcfg.grace_period_ms = std::strtol(v, nullptr, 10);
        } else if (arg == "--seed") {
            const char* v = need_value("--seed");
            if (!v) return 2;
            scfg.has_seed = true;
            scfg.seed = std::strtoull(v, nullptr, 10);
        } else if (arg == "--expect-json") {
            const char* v = need_value("--expect-json");
            if (!v) return 2;
            const std::string sv(v);
            wcfg.expect_json = (sv == "true" || sv == "1" || sv == "yes");
        } else if (arg == "--header") {
            const char* v = need_value("--header");
            if (!v) return 2;
            wcfg.headers.emplace_back(v);
        } else {
            emit_error_and_summary(wcfg.run_id, "UNKNOWN_FLAG",
                                   "Unknown argument: " + arg);
            return 2;
        }
    }

    if (!config_path.empty()) {
        std::string raw_json;
        if (config_path == "-") {
            std::ostringstream ss;
            ss << std::cin.rdbuf();
            raw_json = ss.str();
        } else {
            std::ifstream ifs(config_path);
            if (!ifs) {
                emit_error_and_summary(wcfg.run_id, "CONFIG_READ_ERROR",
                                       "Failed to open config file: " + config_path);
                return 2;
            }
            std::ostringstream ss;
            ss << ifs.rdbuf();
            raw_json = ss.str();
        }

        JsonValue root;
        std::string parse_err;
        MiniJsonParser parser(raw_json);
        if (!parser.parse(root, parse_err)) {
            emit_error_and_summary(wcfg.run_id, "CONFIG_PARSE_ERROR", parse_err);
            return 2;
        }
        std::string apply_err;
        if (!apply_json_config(root, wcfg, scfg, limits, apply_err)) {
            emit_error_and_summary(wcfg.run_id, "CONFIG_INVALID", apply_err);
            return 2;
        }
    } else {
        double peak_rps = scfg.target_rps;
        if (scfg.profile == chaospulse::LoadProfile::Ramp) {
            peak_rps = std::max(scfg.start_rps, scfg.end_rps);
        } else if (scfg.profile == chaospulse::LoadProfile::Spike) {
            peak_rps = std::max(scfg.baseline_rps, scfg.spike_rps);
        }
        limits.concurrency = wcfg.concurrency;
        limits.duration_sec = scfg.duration_sec;
        limits.target_rps = peak_rps;
        limits.max_body_bytes = wcfg.max_body_bytes;
        limits.max_open_sockets = wcfg.max_open_sockets;
    }

    // 1. Validate hard resource ceilings.
    std::string limit_code;
    std::string limit_msg;
    if (!chaospulse::SafetyGuard::validate_limits(limits, limit_code, limit_msg)) {
        emit_error_and_summary(wcfg.run_id, limit_code, limit_msg);
        return 3;
    }

    // 2. Enforce SSRF & blast-radius guardrail strictly before spawning workers.
    const chaospulse::SafetyPolicy policy = chaospulse::SafetyPolicy::from_env();
    const chaospulse::ValidationResult vres =
        chaospulse::SafetyGuard::validate_target_url(wcfg.target_url, policy);
    if (!vres.ok) {
        emit_error_and_summary(wcfg.run_id, vres.error_code, vres.error_message);
        return 4;
    }
    wcfg.target_url = vres.parsed.normalized;

    // 3. Execute load engine and emit NDJSON 1 Hz telemetry ticks.
    std::atomic<bool> stop_requested{false};
    chaospulse::LoadEngine engine(wcfg, scfg);

    const chaospulse::RunSummary summary = engine.run(
        stop_requested, &g_sig_stop,
        [&](uint64_t seq, int64_t ts_ms, double elapsed_sec, const chaospulse::WindowTotals& tick) {
            const uint64_t elapsed_int = static_cast<uint64_t>(std::max<int64_t>(1, std::llround(elapsed_sec)));
            std::cout << "{\"type\":\"tick\""
                      << ",\"seq\":" << seq
                      << ",\"tsMs\":" << ts_ms
                      << ",\"elapsedSec\":" << elapsed_int
                      << ",\"scheduledRps\":" << tick.scheduled_rps
                      << ",\"sent\":" << tick.sent
                      << ",\"droppedSaturation\":" << tick.dropped_saturation
                      << ",\"ok\":" << tick.ok
                      << ",\"err4xx\":" << tick.err4xx
                      << ",\"err429\":" << tick.err429
                      << ",\"err5xx\":" << tick.err5xx
                      << ",\"timeouts\":" << tick.timeouts
                      << ",\"connResets\":" << tick.conn_resets
                      << ",\"badJson\":" << tick.bad_json
                      << ",\"inFlight\":" << tick.in_flight
                      << ",\"queueLagMsP95\":" << fmt_num(tick.queue_lag_us.percentile_ms(0.95), 2)
                      << ",\"p50\":" << fmt_num(tick.latency_us.percentile_ms(0.50), 2)
                      << ",\"p95\":" << fmt_num(tick.latency_us.percentile_ms(0.95), 2)
                      << ",\"p99\":" << fmt_num(tick.latency_us.percentile_ms(0.99), 2)
                      << ",\"p999\":" << fmt_num(tick.latency_us.percentile_ms(0.999), 2)
                      << ",\"max\":" << fmt_num(tick.latency_us.max_ms(), 2)
                      << ",\"mean\":" << fmt_num(tick.latency_us.mean_ms(), 2)
                      << "}\n";
            std::cout.flush();
        });

    std::cout << "{\"type\":\"summary\""
              << ",\"runId\":\"" << json_escape(summary.run_id) << "\""
              << ",\"exitReason\":\"" << json_escape(summary.exit_reason) << "\""
              << ",\"totalSent\":" << summary.total_sent
              << ",\"totalOk\":" << summary.total_ok
              << ",\"totalErr5xx\":" << summary.total_err5xx
              << ",\"totalTimeouts\":" << summary.total_timeouts
              << ",\"totalConnResets\":" << summary.total_conn_resets
              << ",\"totalBadJson\":" << summary.total_bad_json
              << ",\"totalDroppedSaturation\":" << summary.total_dropped_saturation
              << ",\"overallP50\":" << fmt_num(summary.overall_p50_ms, 2)
              << ",\"overallP95\":" << fmt_num(summary.overall_p95_ms, 2)
              << ",\"overallP99\":" << fmt_num(summary.overall_p99_ms, 2)
              << ",\"overallP999\":" << fmt_num(summary.overall_p999_ms, 2)
              << ",\"maxObservedMs\":" << fmt_num(summary.max_observed_ms, 2)
              << ",\"durationSec\":" << fmt_num(summary.duration_sec, 3)
              << ",\"achievedRps\":" << fmt_num(summary.achieved_rps, 2)
              << "}\n";
    std::cout.flush();
    return summary.exit_reason == "error" ? 1 : 0;
}
