#include "claude_chat.h"

#include "claude_conversation.h"
#include "claude_wake.h"

#include <logonomic_cli_addon/filesystem_lifecycle_observer.h>
#include <logonomic_cli_addon/json_utilities.h>
#include <logonomic_cli_addon/package_source.h>
#include <logonomic_cli_addon/session_chat_channel.h>
#include <logonomic_cli_addon/session_chat_jsonl.h>

#include <QScopeGuard>

#include <atomic>
#include <chrono>
#include <iterator>
#include <map>
#include <mutex>
#include <set>
#include <utility>

namespace claude {
namespace {

namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;

std::optional<fs::path> await_native_source(
    const std::shared_ptr<vnm::filesystem_observation::Service>& service,
    const addon::Session_chat_target& target, const std::function<bool()>& cancelled)
{
    namespace observation = vnm::filesystem_observation;
    const auto directory = addon::path_from_utf8(addon::json::text(target.binding, "directory"));
    if (!service || !directory.is_absolute() || target.binding.as_object().size() != 1) return {};
    const auto parent = QString::fromStdU16String(directory.parent_path().u16string());
    const auto name = QString::fromStdU16String(directory.u16string());
    auto options = addon::lifecycle_file_interests({name, name + "/registration.json"}, {parent});
    options.mode = observation::Watch_mode::RECURSIVE;
    options.directories.front().maximum_depth = 1;
    options.interval = std::chrono::milliseconds(25);
    auto events = std::make_shared<observation::Wait_channel>();
    auto subscription = service->subscribe(std::move(options), events);
    const auto cleanup = qScopeGuard([&] { subscription.reset(); events->cancel(); });
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    while (!cancelled() && std::chrono::steady_clock::now() < deadline) {
        auto delivery = events->wait(std::chrono::milliseconds(100));
        // A timeout checks cancellation only. Registration is read after the
        // post-arm capture or an actual private registration notification.
        if (!delivery) continue;
        const auto source = delivery->valid() ? chat_source_path(target) : std::nullopt;
        const bool covered = subscription.covers_directory(parent);
        if (delivery->valid() && covered) subscription.acknowledge(delivery->batch.capture);
        delivery->completion.complete();
        if (source && covered) return source;
    }
    return {};
}

struct Stream
{
    addon::Session_chat_target target;
    fs::path native_source;
    std::unique_ptr<Conversation_projection> projection;
    std::shared_ptr<addon::Session_chat_channel> channel;
    std::unique_ptr<addon::Session_chat_jsonl_source> source;
    std::mutex source_mutex;
    std::atomic_bool opened = false;
    std::string target_key;

    void close()
    {
        channel->close();
        std::lock_guard guard(source_mutex);
        if (source) source->close();
    }

    bool publish(bool reset, addon::Contract_failure* failure)
    {
        std::vector<addon::Session_chat_record> records;
        const auto messages = projection->messages(false, failure);
        if (!messages) return false;
        for (const auto& [id, message] : *messages) {
            auto blocks = addon::session_chat_records(id, message);
            records.insert(records.end(), std::make_move_iterator(blocks.begin()), std::make_move_iterator(blocks.end()));
        }
        channel->set_input_available(chat_input_available(target), "claude_mod_not_ready");
        return channel->replace_records(std::move(records), reset, failure);
    }

    bool read(bool initial, const std::function<bool()>& cancelled, addon::Contract_failure* failure)
    {
        bool reset = false;
        const auto consume = [&](const addon::Json_value& row, addon::Contract_failure* error) {
            return projection->append(row, error);
        };
        const auto reset_projection = [&] { reset = true; projection->reset(); };
        const auto acquired = initial
            ? std::optional<bool>(source->open(cancelled, consume, reset_projection, failure))
            : source->read_pending(cancelled, consume, reset_projection, failure);
        if (!acquired || (initial && !*acquired)) return false;
        if (!*acquired) return true;
        const auto bound_source = chat_source_path(target);
        if (!bound_source || *bound_source != native_source) {
            if (failure) *failure = {"session_chat_resync_required", {}};
            return false;
        }
        return publish(reset, failure);
    }
};

} // namespace

struct Chat_provider::Impl
{
    std::shared_ptr<vnm::filesystem_observation::Service> service;
    std::mutex mutex;
    std::map<std::string, std::shared_ptr<Stream>> streams;
    std::set<std::string> retired;

    std::shared_ptr<Stream> find(const std::string& id)
    {
        std::lock_guard guard(mutex);
        const auto item = streams.find(id);
        return item == streams.end() ? nullptr : item->second;
    }

    void close(const std::string& id)
    {
        std::shared_ptr<Stream> stream;
        {
            std::lock_guard guard(mutex);
            const auto item = streams.find(id);
            if (item != streams.end()) {
                stream = std::move(item->second);
                streams.erase(item);
                retired.insert(id);
            }
        }
        if (stream) stream->close();
    }
};

Chat_provider::Chat_provider(std::shared_ptr<vnm::filesystem_observation::Service> service)
    : m_impl(std::make_unique<Impl>())
{
    m_impl->service = std::move(service);
}

Chat_provider::~Chat_provider()
{
    for (const auto& [id, stream] : m_impl->streams) stream->close();
}

void Chat_provider::handle(addon::Invocation_context& context)
{
    addon::Contract_failure failure;
    const auto& invocation = context.request();
    const auto failed = [&] { context.fail(addon::Result_status::FAILED, failure.reason_code, failure.detail); };
    if (invocation.operation == addon::k_session_chat_open_operation) {
        const auto request = addon::decode_session_chat_open_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        const auto key = addon::serialize_json_canonical(addon::encode_session_chat_target(request->target));
        std::shared_ptr<Stream> stream;
        {
            std::lock_guard guard(m_impl->mutex);
            const auto existing = m_impl->streams.find(request->subscription_id);
            if (existing != m_impl->streams.end()) {
                const auto& current = existing->second;
                if (current->target_key != key || !current->opened || current->channel->closed()) {
                    context.fail(addon::Result_status::UNAVAILABLE, "session_chat_open_conflict");
                    return;
                }
                const bool input = chat_input_available(current->target);
                context.succeed(addon::encode_session_chat_open_result(
                    {true, {}, request->subscription_id, input, input ? "" : "claude_mod_not_ready"}));
                return;
            }
            if (m_impl->retired.contains(request->subscription_id) ||
                m_impl->retired.size() + m_impl->streams.size() >= 4096 || m_impl->streams.size() >= 128)
            {
                context.fail(addon::Result_status::UNAVAILABLE, "session_chat_stream_unavailable");
                return;
            }
            stream = std::make_shared<Stream>();
            stream->target = request->target;
            stream->target_key = key;
            stream->channel = std::make_shared<addon::Session_chat_channel>(request->subscription_id,
                [target = request->target](auto& call, const auto& input) { return submit_chat_input(target, input, call); });
            // Reserve the caller-selected identity before native acquisition.
            // close can revoke it even while initial capture is in flight.
            m_impl->streams.emplace(request->subscription_id, stream);
        }
        bool retained = false;
        const auto cleanup = qScopeGuard([&] {
            if (!retained || context.cancel_requested()) m_impl->close(request->subscription_id);
        });
        const auto cancelled = [&] { return context.cancel_requested() || stream->channel->closed(); };
        const auto selected = await_native_source(m_impl->service, request->target, cancelled);
        bool ready = false;
        if (selected && !cancelled()) {
            stream->native_source = *selected;
            stream->projection = std::make_unique<Conversation_projection>(request->target.provider_session_id);
            const auto directory = addon::path_from_utf8(addon::json::text(request->target.binding, "directory"));
            std::weak_ptr<addon::Session_chat_channel> weak_channel = stream->channel;
            {
                std::lock_guard guard(stream->source_mutex);
                if (!cancelled()) stream->source = std::make_unique<addon::Session_chat_jsonl_source>(m_impl->service, *selected,
                    [weak_channel] { if (const auto channel = weak_channel.lock()) channel->notify_source_changed(); },
                    std::vector<fs::path>{directory / "registration.json"}, true);
            }
            if (stream->source) ready = stream->read(true, cancelled, &failure);
        }
        if (!ready || cancelled()) {
            m_impl->close(request->subscription_id);
            context.succeed(addon::encode_session_chat_open_result({false,
                failure.reason_code.empty() ? "claude_native_registration_unavailable" : failure.reason_code, {}, false, {}}));
            return;
        }
        std::weak_ptr<Stream> weak = stream;
        stream->channel->set_refresh_handler([weak] {
            const auto current = weak.lock();
            if (!current || current->channel->closed()) return;
            addon::Contract_failure failure;
            if (!current->read(false, [&] { return current->channel->closed(); }, &failure))
                current->channel->invalidate(failure.reason_code);
        });
        stream->opened = true;
        const bool input = chat_input_available(stream->target);
        context.succeed(addon::encode_session_chat_open_result(
            {true, {}, request->subscription_id, input, input ? "" : "claude_mod_not_ready"}));
        retained = true;
        return;
    }
    if (invocation.operation == addon::k_session_chat_close_operation) {
        const auto request = addon::decode_session_chat_close_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        m_impl->close(request->stream_id);
        context.succeed(addon::Json_value::object());
        return;
    }
    if (invocation.operation == addon::k_session_chat_observe_operation) {
        const auto request = addon::decode_session_chat_observe_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        const auto stream = m_impl->find(request->stream_id);
        if (!stream || !stream->opened) { context.fail(addon::Result_status::UNAVAILABLE, "session_chat_closed"); return; }
        const auto result = stream->channel->observe(context, *request, &failure);
        if (result) context.succeed(addon::encode_session_chat_batch(*result));
        else failed();
        return;
    }
    if (invocation.operation == addon::k_session_chat_submit_operation) {
        const auto request = addon::decode_session_chat_submit_request(invocation.payload, &failure);
        if (!request) { failed(); return; }
        const auto stream = m_impl->find(request->stream_id);
        const auto result = stream && stream->opened ? stream->channel->submit(context, *request)
            : addon::Session_chat_submit_result{addon::Session_chat_disposition::UNAVAILABLE, "session_chat_closed", std::nullopt};
        context.succeed(addon::encode_session_chat_submit_result(result));
        return;
    }
    context.reject_unknown_operation();
}

} // namespace claude
