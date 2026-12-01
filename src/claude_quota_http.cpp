#include "claude_quota_http.h"

#include "logonomic_cli_addon/bounded_https.h"

#include <algorithm>

namespace claude {

std::optional<std::string> get_subscription_quota(
    std::string_view bearer,
    Quota_clock::time_point deadline)
{
    constexpr std::string_view headers[] = {
        "anthropic-beta: oauth-2025-04-20", "Content-Type: application/json"};
    return logonomic::cli_addon::bounded_https_get({
        .host               = "api.anthropic.com",
        .path               = "/api/oauth/usage",
        .bearer             = bearer,
        .user_agent         = "Logonomic/ClaudeQuota",
        .headers            = headers,
        .max_response_bytes = logonomic::cli_addon::Json_parse_limits{}.max_bytes,
        .deadline           = std::min(deadline, Quota_clock::now() + std::chrono::seconds(5))});
}

} // namespace claude
