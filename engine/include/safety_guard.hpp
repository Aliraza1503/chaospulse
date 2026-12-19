#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <string>
#include <unordered_set>
#include <vector>

namespace chaospulse {

struct ResourceLimits {
    static constexpr std::size_t kMaxConcurrency = 200;
    static constexpr double kMaxDurationSec = 120.0;
    static constexpr double kMaxTargetRps = 2000.0;
    static constexpr std::size_t kMaxBodyBytes = 1'048'576; // 1 MiB
    static constexpr std::size_t kMaxOpenSocketsPerWorker = 16;

    std::size_t concurrency{10};
    double duration_sec{10.0};
    double target_rps{50.0};
    std::size_t max_body_bytes{kMaxBodyBytes};
    std::size_t max_open_sockets{kMaxOpenSocketsPerWorker};
};

struct ParsedUrl {
    std::string scheme;         // "http" or "https" (lowercase)
    std::string host;           // lowercase, IPv6 brackets stripped
    uint16_t port{80};          // explicit or default (80 / 443)
    std::string path_and_query; // starts with '/'
    std::string normalized;     // canonical URL without credentials
    bool is_ip_literal{false};
};

struct ValidationResult {
    bool ok{false};
    std::string error_code;
    std::string error_message;
    ParsedUrl parsed;
    std::vector<std::string> resolved_ips;
};

struct SafetyPolicy {
    bool allow_public{false};
    std::unordered_set<std::string> allowed_service_names{
        "flaky-orders-api",
        "uncached-catalog-api"
    };
    // Optional injectable DNS resolver for deterministic testing.
    // Returns resolved IP strings (IPv4 or IPv6) and sets err_msg on failure.
    using ResolverFn = std::function<bool(const std::string& host,
                                          uint16_t port,
                                          std::vector<std::string>& out_ips,
                                          std::string& err_msg)>;
    ResolverFn resolver{};

    // Build default policy from environment variables:
    //   CHAOSPULSE_ALLOW_PUBLIC=true
    //   CHAOSPULSE_ALLOWED_HOSTS=svc1,svc2
    static SafetyPolicy from_env();
};

class SafetyGuard {
public:
    static bool parse_url(const std::string& raw_url, ParsedUrl& out, std::string& err_code, std::string& err_msg);

    // Check whether an IP string (IPv4 or IPv6) is allowed under the SSRF guardrail.
    // Explicitly blocks cloud metadata link-local (169.254.0.0/16), 0.0.0.0/8,
    // multicast, and public IPs.
    static bool is_allowed_ip(const std::string& ip_str) noexcept;
    static bool is_metadata_or_reserved_ip(const std::string& ip_str) noexcept;

    // Validate URL syntax, embedded-credential ban, host/IP resolution & SSRF rules.
    static ValidationResult validate_target_url(const std::string& raw_url, const SafetyPolicy& policy);

    // Enforce hard operational ceilings.
    static bool validate_limits(const ResourceLimits& limits, std::string& err_code, std::string& err_msg);

    // System DNS resolver using getaddrinfo.
    static bool system_resolve(const std::string& host,
                               uint16_t port,
                               std::vector<std::string>& out_ips,
                               std::string& err_msg);
};

} // namespace chaospulse
