#include "safety_guard.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdlib>
#include <cstring>
#include <sstream>

#ifdef _WIN32
  #ifndef WIN32_LEAN_AND_MEAN
    #define WIN32_LEAN_AND_MEAN
  #endif
  #include <winsock2.h>
  #include <ws2tcpip.h>
#else
  #include <arpa/inet.h>
  #include <netdb.h>
  #include <netinet/in.h>
  #include <sys/socket.h>
  #include <sys/types.h>
#endif

namespace chaospulse {

namespace {

std::string to_lower_copy(std::string s) {
    for (char& ch : s) {
        ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    }
    return s;
}

bool contains_control_or_space(const std::string& s) noexcept {
    for (unsigned char ch : s) {
        if (ch <= 0x20 || ch == 0x7F) {
            return true;
        }
    }
    return false;
}

bool parse_ipv4(const std::string& ip, std::array<uint8_t, 4>& octets) noexcept {
    in_addr addr{};
    if (inet_pton(AF_INET, ip.c_str(), &addr) != 1) {
        return false;
    }
    std::memcpy(octets.data(), &addr.s_addr, 4);
    return true;
}

bool parse_ipv6(const std::string& ip, std::array<uint8_t, 16>& bytes) noexcept {
    in6_addr addr{};
    if (inet_pton(AF_INET6, ip.c_str(), &addr) != 1) {
        return false;
    }
    std::memcpy(bytes.data(), addr.s6_addr, 16);
    return true;
}

bool is_ipv4_metadata_or_reserved(const std::array<uint8_t, 4>& o) noexcept {
    // 0.0.0.0/8 ("this host" / unspecified alias)
    if (o[0] == 0) return true;
    // 169.254.0.0/16 (cloud instance metadata IMDS, e.g. 169.254.169.254)
    if (o[0] == 169 && o[1] == 254) return true;
    // 224.0.0.0/4 multicast and 240.0.0.0/4 reserved
    if (o[0] >= 224) return true;
    return false;
}

bool is_ipv4_private_or_loopback(const std::array<uint8_t, 4>& o) noexcept {
    if (is_ipv4_metadata_or_reserved(o)) {
        return false;
    }
    // 127.0.0.0/8 loopback
    if (o[0] == 127) return true;
    // 10.0.0.0/8 RFC1918
    if (o[0] == 10) return true;
    // 172.16.0.0/12 RFC1918 (covers Docker default bridges 172.17.0.0/16+)
    if (o[0] == 172 && o[1] >= 16 && o[1] <= 31) return true;
    // 192.168.0.0/16 RFC1918
    if (o[0] == 192 && o[1] == 168) return true;
    return false;
}

bool is_ipv4_mapped_v6(const std::array<uint8_t, 16>& b) noexcept {
    for (std::size_t i = 0; i < 10; ++i) {
        if (b[i] != 0) return false;
    }
    return b[10] == 0xFF && b[11] == 0xFF;
}

bool is_ipv6_loopback(const std::array<uint8_t, 16>& b) noexcept {
    for (std::size_t i = 0; i < 15; ++i) {
        if (b[i] != 0) return false;
    }
    return b[15] == 1;
}

bool is_ipv6_unspecified(const std::array<uint8_t, 16>& b) noexcept {
    for (uint8_t v : b) {
        if (v != 0) return false;
    }
    return true;
}

std::string strip_ipv6_zone(const std::string& ip) {
    const auto pct = ip.find('%');
    return pct == std::string::npos ? ip : ip.substr(0, pct);
}

bool is_valid_hostname_chars(const std::string& host) noexcept {
    if (host.empty() || host.size() > 253) {
        return false;
    }
    for (unsigned char ch : host) {
        const bool ok = std::isalnum(ch) || ch == '-' || ch == '.' || ch == '_';
        if (!ok) return false;
    }
    if (host.front() == '-' || host.back() == '-') {
        return false;
    }
    return true;
}

#ifdef _WIN32
struct WsaInit {
    bool initialized{false};
    WsaInit() {
        WSADATA wsa{};
        initialized = (WSAStartup(MAKEWORD(2, 2), &wsa) == 0);
    }
    ~WsaInit() {
        if (initialized) {
            WSACleanup();
        }
    }
};
#endif

} // namespace

SafetyPolicy SafetyPolicy::from_env() {
    SafetyPolicy policy;
    if (const char* allow_pub = std::getenv("CHAOSPULSE_ALLOW_PUBLIC")) {
        const std::string v = to_lower_copy(allow_pub);
        if (v == "true" || v == "1" || v == "yes") {
            policy.allow_public = true;
        }
    }
    if (const char* extra_hosts = std::getenv("CHAOSPULSE_ALLOWED_HOSTS")) {
        std::stringstream ss(extra_hosts);
        std::string token;
        while (std::getline(ss, token, ',')) {
            const auto first = token.find_first_not_of(" \t\r\n");
            if (first == std::string::npos) continue;
            const auto last = token.find_last_not_of(" \t\r\n");
            policy.allowed_service_names.insert(to_lower_copy(token.substr(first, last - first + 1)));
        }
    }
    return policy;
}

bool SafetyGuard::is_metadata_or_reserved_ip(const std::string& ip_str) noexcept {
    const std::string clean = strip_ipv6_zone(ip_str);
    std::array<uint8_t, 4> v4{};
    if (parse_ipv4(clean, v4)) {
        return is_ipv4_metadata_or_reserved(v4);
    }
    std::array<uint8_t, 16> v6{};
    if (parse_ipv6(clean, v6)) {
        if (is_ipv6_unspecified(v6)) return true;
        if (is_ipv4_mapped_v6(v6)) {
            std::array<uint8_t, 4> mapped{v6[12], v6[13], v6[14], v6[15]};
            return is_ipv4_metadata_or_reserved(mapped);
        }
        // Multicast ff00::/8
        if (v6[0] == 0xFF) return true;
    }
    return false;
}

bool SafetyGuard::is_allowed_ip(const std::string& ip_str) noexcept {
    const std::string clean = strip_ipv6_zone(ip_str);
    std::array<uint8_t, 4> v4{};
    if (parse_ipv4(clean, v4)) {
        return is_ipv4_private_or_loopback(v4);
    }
    std::array<uint8_t, 16> v6{};
    if (parse_ipv6(clean, v6)) {
        if (is_ipv6_unspecified(v6)) return false;
        if (v6[0] == 0xFF) return false;
        if (is_ipv4_mapped_v6(v6)) {
            std::array<uint8_t, 4> mapped{v6[12], v6[13], v6[14], v6[15]};
            return is_ipv4_private_or_loopback(mapped);
        }
        // Loopback ::1
        if (is_ipv6_loopback(v6)) return true;
        // Unique Local Addresses fc00::/7 (Docker IPv6 private networks)
        if ((v6[0] & 0xFE) == 0xFC) return true;
        // Link-local fe80::/10 (local bridge interfaces)
        if (v6[0] == 0xFE && (v6[1] & 0xC0) == 0x80) return true;
        return false;
    }
    return false;
}

bool SafetyGuard::parse_url(const std::string& raw_url,
                            ParsedUrl& out,
                            std::string& err_code,
                            std::string& err_msg) {
    out = ParsedUrl{};
    if (raw_url.empty()) {
        err_code = "INVALID_URL";
        err_msg = "Target URL must not be empty.";
        return false;
    }
    if (contains_control_or_space(raw_url)) {
        err_code = "INVALID_URL";
        err_msg = "Target URL contains control characters or whitespace.";
        return false;
    }

    const auto scheme_end = raw_url.find("://");
    if (scheme_end == std::string::npos) {
        err_code = "INVALID_SCHEME";
        err_msg = "Target URL must include an explicit http:// or https:// scheme.";
        return false;
    }

    out.scheme = to_lower_copy(raw_url.substr(0, scheme_end));
    if (out.scheme != "http" && out.scheme != "https") {
        err_code = "INVALID_SCHEME";
        err_msg = "Only http and https schemes are permitted.";
        return false;
    }

    const std::size_t auth_start = scheme_end + 3;
    const std::size_t path_start = raw_url.find_first_of("/?#", auth_start);
    const std::string authority = (path_start == std::string::npos)
                                      ? raw_url.substr(auth_start)
                                      : raw_url.substr(auth_start, path_start - auth_start);

    if (authority.empty()) {
        err_code = "INVALID_URL";
        err_msg = "Target URL is missing a host.";
        return false;
    }

    // Reject embedded credentials (user:pass@ or user@).
    if (authority.find('@') != std::string::npos) {
        err_code = "CREDENTIALS_FORBIDDEN";
        err_msg = "Embedded URL credentials (user:pass@) are strictly forbidden.";
        return false;
    }

    std::string host_part;
    std::string port_part;

    if (authority.front() == '[') {
        const auto close_bracket = authority.find(']');
        if (close_bracket == std::string::npos) {
            err_code = "INVALID_HOST";
            err_msg = "Malformed IPv6 host literal.";
            return false;
        }
        host_part = authority.substr(1, close_bracket - 1);
        if (close_bracket + 1 < authority.size()) {
            if (authority[close_bracket + 1] != ':') {
                err_code = "INVALID_PORT";
                err_msg = "Unexpected characters after IPv6 literal.";
                return false;
            }
            port_part = authority.substr(close_bracket + 2);
            if (port_part.empty()) {
                err_code = "INVALID_PORT";
                err_msg = "Empty port specification.";
                return false;
            }
        }
        std::array<uint8_t, 16> tmp{};
        if (!parse_ipv6(strip_ipv6_zone(host_part), tmp)) {
            err_code = "INVALID_HOST";
            err_msg = "Invalid IPv6 address literal.";
            return false;
        }
        out.is_ip_literal = true;
    } else {
        const auto colon = authority.rfind(':');
        if (colon != std::string::npos) {
            // Multiple colons outside brackets is invalid
            if (authority.find(':') != colon) {
                err_code = "INVALID_HOST";
                err_msg = "Invalid host format; IPv6 literals must be enclosed in brackets.";
                return false;
            }
            host_part = authority.substr(0, colon);
            port_part = authority.substr(colon + 1);
            if (port_part.empty()) {
                err_code = "INVALID_PORT";
                err_msg = "Empty port specification.";
                return false;
            }
        } else {
            host_part = authority;
        }

        if (host_part.empty()) {
            err_code = "INVALID_HOST";
            err_msg = "Target URL host must not be empty.";
            return false;
        }

        std::array<uint8_t, 4> tmp_v4{};
        if (parse_ipv4(host_part, tmp_v4)) {
            out.is_ip_literal = true;
        } else if (!is_valid_hostname_chars(host_part)) {
            err_code = "INVALID_HOST";
            err_msg = "Target hostname contains invalid characters.";
            return false;
        }
    }

    out.host = to_lower_copy(host_part);

    if (port_part.empty()) {
        out.port = (out.scheme == "https") ? 443 : 80;
    } else {
        unsigned long parsed_port = 0;
        for (char ch : port_part) {
            if (!std::isdigit(static_cast<unsigned char>(ch))) {
                err_code = "INVALID_PORT";
                err_msg = "Port must be numeric.";
                return false;
            }
            parsed_port = parsed_port * 10 + static_cast<unsigned long>(ch - '0');
            if (parsed_port > 65535UL) {
                err_code = "INVALID_PORT";
                err_msg = "Port must be in range 1..65535.";
                return false;
            }
        }
        if (parsed_port == 0) {
            err_code = "INVALID_PORT";
            err_msg = "Port must be in range 1..65535.";
            return false;
        }
        out.port = static_cast<uint16_t>(parsed_port);
    }

    if (path_start == std::string::npos) {
        out.path_and_query = "/";
    } else {
        std::string tail = raw_url.substr(path_start);
        // Strip URL fragment (#...) before sending on the wire.
        const auto hash_pos = tail.find('#');
        if (hash_pos != std::string::npos) {
            tail.resize(hash_pos);
        }
        if (tail.empty()) {
            out.path_and_query = "/";
        } else if (tail.front() == '?') {
            out.path_and_query = "/" + tail;
        } else {
            out.path_and_query = tail;
        }
    }

    const bool default_port =
        (out.scheme == "http" && out.port == 80) || (out.scheme == "https" && out.port == 443);
    std::ostringstream oss;
    oss << out.scheme << "://";
    if (out.host.find(':') != std::string::npos) {
        oss << "[" << out.host << "]";
    } else {
        oss << out.host;
    }
    if (!default_port) {
        oss << ":" << out.port;
    }
    oss << out.path_and_query;
    out.normalized = oss.str();
    return true;
}

bool SafetyGuard::system_resolve(const std::string& host,
                                 uint16_t port,
                                 std::vector<std::string>& out_ips,
                                 std::string& err_msg) {
#ifdef _WIN32
    static WsaInit wsa_init;
    if (!wsa_init.initialized) {
        err_msg = "WSAStartup failed.";
        return false;
    }
#endif
    out_ips.clear();
    addrinfo hints{};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;

    const std::string port_str = std::to_string(port);
    addrinfo* result = nullptr;
    const int rc = getaddrinfo(host.c_str(), port_str.c_str(), &hints, &result);
    if (rc != 0 || result == nullptr) {
        err_msg = gai_strerror(rc);
        return false;
    }

    std::array<char, INET6_ADDRSTRLEN> buf{};
    for (addrinfo* p = result; p != nullptr; p = p->ai_next) {
        const void* src = nullptr;
        if (p->ai_family == AF_INET) {
            src = &(reinterpret_cast<sockaddr_in*>(p->ai_addr)->sin_addr);
        } else if (p->ai_family == AF_INET6) {
            src = &(reinterpret_cast<sockaddr_in6*>(p->ai_addr)->sin6_addr);
        } else {
            continue;
        }
        if (inet_ntop(p->ai_family, src, buf.data(), static_cast<socklen_t>(buf.size())) != nullptr) {
            std::string ip_str(buf.data());
            if (std::find(out_ips.begin(), out_ips.end(), ip_str) == out_ips.end()) {
                out_ips.push_back(std::move(ip_str));
            }
        }
    }
    freeaddrinfo(result);

    if (out_ips.empty()) {
        err_msg = "DNS returned no IP addresses.";
        return false;
    }
    return true;
}

ValidationResult SafetyGuard::validate_target_url(const std::string& raw_url,
                                                  const SafetyPolicy& policy) {
    ValidationResult res;
    if (!parse_url(raw_url, res.parsed, res.error_code, res.error_message)) {
        return res;
    }

    const std::string& host = res.parsed.host;
    const bool allowlisted_service =
        policy.allowed_service_names.find(host) != policy.allowed_service_names.end();

    if (res.parsed.is_ip_literal) {
        res.resolved_ips.push_back(host);
    } else {
        std::string dns_err;
        const bool resolved = policy.resolver
                                  ? policy.resolver(host, res.parsed.port, res.resolved_ips, dns_err)
                                  : system_resolve(host, res.parsed.port, res.resolved_ips, dns_err);
        if (!resolved || res.resolved_ips.empty()) {
            // Explicitly configured Docker Compose service names may be validated prior
            // to container DNS bring-up, while still rejecting any resolved public IP.
            if (allowlisted_service) {
                res.ok = true;
                return res;
            }
            res.error_code = "DNS_RESOLUTION_FAILED";
            res.error_message = "Failed to resolve target host '" + host + "': " + dns_err;
            return res;
        }
    }

    for (const auto& ip : res.resolved_ips) {
        // Never allow cloud metadata or unspecified addresses unless explicitly forced
        if (is_metadata_or_reserved_ip(ip) && !policy.allow_public) {
            res.error_code = "SSRF_BLOCKED_METADATA";
            res.error_message = "Target IP " + ip + " is in a blocked metadata/reserved range.";
            return res;
        }
        if (!policy.allow_public && !is_allowed_ip(ip)) {
            res.error_code = "SSRF_BLOCKED_PUBLIC_IP";
            res.error_message = "Target host '" + host + "' resolved to disallowed IP " + ip +
                                ". Set CHAOSPULSE_ALLOW_PUBLIC=true to override.";
            return res;
        }
    }

    res.ok = true;
    return res;
}

bool SafetyGuard::validate_limits(const ResourceLimits& limits,
                                  std::string& err_code,
                                  std::string& err_msg) {
    if (limits.concurrency == 0 || limits.concurrency > ResourceLimits::kMaxConcurrency) {
        err_code = "LIMIT_CONCURRENCY";
        err_msg = "concurrency must be between 1 and 200.";
        return false;
    }
    if (limits.duration_sec <= 0.0 || limits.duration_sec > ResourceLimits::kMaxDurationSec) {
        err_code = "LIMIT_DURATION";
        err_msg = "durationSec must be between 0.1 and 120.";
        return false;
    }
    if (limits.target_rps <= 0.0 || limits.target_rps > ResourceLimits::kMaxTargetRps) {
        err_code = "LIMIT_RPS";
        err_msg = "targetRps must be between 1 and 2000.";
        return false;
    }
    if (limits.max_body_bytes == 0 || limits.max_body_bytes > ResourceLimits::kMaxBodyBytes) {
        err_code = "LIMIT_BODY_BYTES";
        err_msg = "maxBodyBytes must be between 1 and 1048576.";
        return false;
    }
    if (limits.max_open_sockets == 0 || limits.max_open_sockets > ResourceLimits::kMaxConcurrency) {
        err_code = "LIMIT_SOCKETS";
        err_msg = "maxOpenSockets must be between 1 and 200.";
        return false;
    }
    return true;
}

} // namespace chaospulse
