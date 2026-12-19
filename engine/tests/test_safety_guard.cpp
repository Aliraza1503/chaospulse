#include "safety_guard.hpp"

#include <iostream>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

int g_failures = 0;

void check(bool cond, const char* expr, int line) {
    if (!cond) {
        std::cerr << "[FAIL] test_safety_guard.cpp:" << line << " -> " << expr << "\n";
        ++g_failures;
    }
}

#define CHECK(expr) check((expr), #expr, __LINE__)

chaospulse::SafetyPolicy make_mock_policy(
    const std::unordered_map<std::string, std::vector<std::string>>& dns_table,
    bool allow_public = false) {
    chaospulse::SafetyPolicy p;
    p.allow_public = allow_public;
    p.resolver = [dns_table](const std::string& host,
                             uint16_t /*port*/,
                             std::vector<std::string>& out_ips,
                             std::string& err_msg) -> bool {
        auto it = dns_table.find(host);
        if (it == dns_table.end()) {
            err_msg = "NXDOMAIN";
            return false;
        }
        out_ips = it->second;
        return true;
    };
    return p;
}

void test_reject_public_and_metadata() {
    auto policy = make_mock_policy({
        {"evil.example.com", {"8.8.8.8"}},
        {"rebound.example.com", {"127.0.0.1", "8.8.4.4"}},
        {"flaky-orders-api", {"8.8.8.8"}}
    });

    auto r1 = chaospulse::SafetyGuard::validate_target_url("http://8.8.8.8/api", policy);
    CHECK(!r1.ok);
    CHECK(r1.error_code == "SSRF_BLOCKED_PUBLIC_IP");

    auto r2 = chaospulse::SafetyGuard::validate_target_url("http://169.254.169.254/latest/meta-data/", policy);
    CHECK(!r2.ok);
    CHECK(r2.error_code == "SSRF_BLOCKED_METADATA");

    auto r3 = chaospulse::SafetyGuard::validate_target_url("http://0.0.0.0:8080/health", policy);
    CHECK(!r3.ok);
    CHECK(r3.error_code == "SSRF_BLOCKED_METADATA");

    auto r4 = chaospulse::SafetyGuard::validate_target_url("https://evil.example.com/", policy);
    CHECK(!r4.ok);
    CHECK(r4.error_code == "SSRF_BLOCKED_PUBLIC_IP");

    // Mixed private + public resolution must be rejected.
    auto r5 = chaospulse::SafetyGuard::validate_target_url("http://rebound.example.com/", policy);
    CHECK(!r5.ok);
    CHECK(r5.error_code == "SSRF_BLOCKED_PUBLIC_IP");

    // Even allowlisted Docker service name must be rejected if DNS rebinds to public IP.
    auto r6 = chaospulse::SafetyGuard::validate_target_url("http://flaky-orders-api:4001/orders", policy);
    CHECK(!r6.ok);
    CHECK(r6.error_code == "SSRF_BLOCKED_PUBLIC_IP");

    // IPv4-mapped IPv6 metadata address must be rejected.
    auto r7 = chaospulse::SafetyGuard::validate_target_url("http://[::ffff:169.254.169.254]/", policy);
    CHECK(!r7.ok);
    CHECK(r7.error_code == "SSRF_BLOCKED_METADATA");
}

void test_reject_credentials_and_bad_schemes() {
    auto policy = make_mock_policy({});

    auto r1 = chaospulse::SafetyGuard::validate_target_url("http://admin:secret@127.0.0.1:4001/orders", policy);
    CHECK(!r1.ok);
    CHECK(r1.error_code == "CREDENTIALS_FORBIDDEN");

    auto r2 = chaospulse::SafetyGuard::validate_target_url("http://user@127.0.0.1:4001/orders", policy);
    CHECK(!r2.ok);
    CHECK(r2.error_code == "CREDENTIALS_FORBIDDEN");

    auto r3 = chaospulse::SafetyGuard::validate_target_url("file:///etc/passwd", policy);
    CHECK(!r3.ok);
    CHECK(r3.error_code == "INVALID_SCHEME");

    auto r4 = chaospulse::SafetyGuard::validate_target_url("gopher://127.0.0.1:6379/", policy);
    CHECK(!r4.ok);
    CHECK(r4.error_code == "INVALID_SCHEME");

    auto r5 = chaospulse::SafetyGuard::validate_target_url("http://127.0.0.1:99999/orders", policy);
    CHECK(!r5.ok);
    CHECK(r5.error_code == "INVALID_PORT");

    auto r6 = chaospulse::SafetyGuard::validate_target_url("http://127.0.0.1:4001/orders\r\nEvil: true", policy);
    CHECK(!r6.ok);
    CHECK(r6.error_code == "INVALID_URL");
}

void test_allow_loopback_private_and_services() {
    auto policy = make_mock_policy({
        {"flaky-orders-api", {"172.18.0.5"}},
        {"uncached-catalog-api", {"172.18.0.6"}}
    });

    auto r1 = chaospulse::SafetyGuard::validate_target_url("http://127.0.0.1:4001/orders", policy);
    CHECK(r1.ok);
    CHECK(r1.parsed.port == 4001);
    CHECK(r1.parsed.path_and_query == "/orders");

    auto r2 = chaospulse::SafetyGuard::validate_target_url("http://[::1]:8080/health", policy);
    CHECK(r2.ok);
    CHECK(r2.parsed.host == "::1");
    CHECK(r2.parsed.port == 8080);

    auto r3 = chaospulse::SafetyGuard::validate_target_url("http://10.0.0.12/api/v1?x=1", policy);
    CHECK(r3.ok);
    CHECK(r3.parsed.port == 80);

    auto r4 = chaospulse::SafetyGuard::validate_target_url("https://192.168.1.50/items#frag", policy);
    CHECK(r4.ok);
    CHECK(r4.parsed.port == 443);
    CHECK(r4.parsed.path_and_query == "/items");

    auto r5 = chaospulse::SafetyGuard::validate_target_url("http://flaky-orders-api:4001/orders", policy);
    CHECK(r5.ok);

    auto r6 = chaospulse::SafetyGuard::validate_target_url("http://uncached-catalog-api:4002/items?limit=25", policy);
    CHECK(r6.ok);

    // Allowlisted Docker service name also passes offline pre-DNS validation when NXDOMAIN.
    auto empty_dns_policy = make_mock_policy({});
    auto r7 = chaospulse::SafetyGuard::validate_target_url("http://flaky-orders-api:4001/orders", empty_dns_policy);
    CHECK(r7.ok);
    auto r8 = chaospulse::SafetyGuard::validate_target_url("http://unknown-service:4001/", empty_dns_policy);
    CHECK(!r8.ok);
    CHECK(r8.error_code == "DNS_RESOLUTION_FAILED");
}

void test_allow_public_override() {
    auto policy = make_mock_policy({{"api.example.com", {"93.184.216.34"}}}, true);
    auto r1 = chaospulse::SafetyGuard::validate_target_url("https://api.example.com/status", policy);
    CHECK(r1.ok);
}

void test_resource_limits() {
    chaospulse::ResourceLimits limits;
    std::string code, msg;
    CHECK(chaospulse::SafetyGuard::validate_limits(limits, code, msg));

    limits.concurrency = 201;
    CHECK(!chaospulse::SafetyGuard::validate_limits(limits, code, msg));
    CHECK(code == "LIMIT_CONCURRENCY");

    limits.concurrency = 100;
    limits.duration_sec = 121.0;
    CHECK(!chaospulse::SafetyGuard::validate_limits(limits, code, msg));
    CHECK(code == "LIMIT_DURATION");

    limits.duration_sec = 30.0;
    limits.target_rps = 2001.0;
    CHECK(!chaospulse::SafetyGuard::validate_limits(limits, code, msg));
    CHECK(code == "LIMIT_RPS");

    limits.target_rps = 500.0;
    limits.max_body_bytes = 1'048'577;
    CHECK(!chaospulse::SafetyGuard::validate_limits(limits, code, msg));
    CHECK(code == "LIMIT_BODY_BYTES");
}

} // namespace

int main() {
    std::cout << "Running test_safety_guard...\n";
    test_reject_public_and_metadata();
    test_reject_credentials_and_bad_schemes();
    test_allow_loopback_private_and_services();
    test_allow_public_override();
    test_resource_limits();

    if (g_failures > 0) {
        std::cerr << "test_safety_guard FAILED with " << g_failures << " failure(s).\n";
        return 1;
    }
    std::cout << "test_safety_guard PASSED.\n";
    return 0;
}
