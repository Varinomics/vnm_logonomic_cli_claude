#include "claude_chat.h"

#include <logonomic_cli_addon/package_source.h>
#include <logonomic_cli_addon/session_chat_native_bridge.h>

namespace claude {
namespace addon = logonomic::cli_addon;

struct Chat_provider::Impl
{
    addon::Session_chat_native_bridge native{[](const addon::Session_chat_target& target,
        addon::Invocation_context& context) -> std::optional<std::filesystem::path> {
        if (context.cancel_requested() || !target.binding.is_object() || target.binding.as_object().size() != 1) return {};
        const auto* value = target.binding.find("directory");
        if (!value || !value->is_string() || value->as_string().find('\0') != std::string::npos) return {};
        const auto directory = addon::path_from_utf8(value->as_string());
        if (!directory.is_absolute()) return {};
        return directory / "native-chat.json";
    }};
};

Chat_provider::Chat_provider() : m_impl(std::make_unique<Impl>()) {}
Chat_provider::~Chat_provider() = default;
void Chat_provider::handle(addon::Invocation_context& context) { m_impl->native.handle(context); }

} // namespace claude
