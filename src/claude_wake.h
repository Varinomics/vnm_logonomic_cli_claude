#pragma once

#include <logonomic_cli_addon/adapter_runtime.h>
#include <logonomic_cli_addon/launch_preparation.h>
#include <logonomic_cli_addon/session_chat.h>

#include <filesystem>
#include <optional>
#include <string>

namespace claude {

void prepare_native_input(
    logonomic::cli_addon::Launch_patch& patch,
    const std::optional<logonomic::cli_addon::Profile_storage_context>& storage,
    bool supported_launch, const std::filesystem::path& package_root,
    bool offer_wake, bool offer_chat);

void handle_wake(logonomic::cli_addon::Invocation_context& context);

bool chat_input_available(const logonomic::cli_addon::Session_chat_target& target);
std::optional<std::filesystem::path> chat_source_path(
    const logonomic::cli_addon::Session_chat_target& target);
logonomic::cli_addon::Session_chat_submit_result submit_chat_input(
    const logonomic::cli_addon::Session_chat_target& target,
    const logonomic::cli_addon::Session_chat_submit_request& request,
    logonomic::cli_addon::Invocation_context& context);

bool anchor_wake_owner();
void register_wake(const logonomic::cli_addon::Json_value& event, const std::string& nonce);
void unregister_wake(const logonomic::cli_addon::Json_value& event);

} // namespace claude
