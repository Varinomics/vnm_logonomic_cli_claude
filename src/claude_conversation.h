#pragma once

#include <logonomic_cli_addon/conversation_export.h>

#include <functional>
#include <filesystem>
#include <memory>
#include <optional>

namespace claude {

class Conversation_projection
{
public:
    explicit Conversation_projection(std::string session_id);
    ~Conversation_projection();
    Conversation_projection(const Conversation_projection&) = delete;
    Conversation_projection& operator=(const Conversation_projection&) = delete;

    bool append(const logonomic::cli_addon::Json_value& row,
        logonomic::cli_addon::Contract_failure* failure);
    void reset();
    std::optional<std::vector<std::pair<std::string, logonomic::cli_addon::Conversation_message>>>
        messages(bool compact, logonomic::cli_addon::Contract_failure* failure) const;

private:
    struct State;
    std::unique_ptr<State> m_state;
};

std::optional<std::filesystem::path> conversation_source_file(
    const std::filesystem::path& profile, std::string_view session_id,
    const std::function<bool()>& cancelled, logonomic::cli_addon::Contract_failure* failure);

std::optional<logonomic::cli_addon::Conversation_export_result> export_conversation(
    const logonomic::cli_addon::Conversation_export_request& request,
    const std::function<bool()>& cancelled,
    logonomic::cli_addon::Contract_failure* failure);

} // namespace claude
