#include "claude_chat.h"

#include <logonomic_cli_addon/package_source.h>
#include <logonomic_cli_addon/session_chat.h>
#include <vnm_filesystem_observation.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <future>
#include <iostream>
#include <stdexcept>
#include <thread>

namespace {
namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;
using namespace std::chrono_literals;
using Json = addon::Json_value;

void require(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
struct Context final : addon::Invocation_context
{
    addon::Invoke_request input;
    Json output;
    std::atomic_bool cancelled = false;
    bool succeeded = false;
    bool done = false;
    const addon::Invoke_request& request() const override { return input; }
    bool cancel_requested() const override { return cancelled; }
    bool wait_for_cancel(int ms) override { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); return cancelled; }
    void report_progress(std::uint64_t, std::optional<std::uint64_t>, std::string) override {}
    void succeed(Json value) override { output = std::move(value); succeeded = done = true; }
    void fail(addon::Result_status, std::string reason, std::string) override { output = Json(std::move(reason)); done = true; }
    bool finished() const override { return done; }
};

Json invoke(claude::Chat_provider& provider, std::string operation, Json payload)
{
    Context context;
    context.input = {"test", {"session-chat", 1}, std::move(operation), std::move(payload)};
    auto task = std::async(std::launch::async, [&] { provider.handle(context); });
    if (task.wait_for(8s) != std::future_status::ready) {
        context.cancelled = true;
        task.wait();
        throw std::runtime_error("provider did not complete after a native event or cancellation");
    }
    task.get();
    if (!context.succeeded) throw std::runtime_error("provider failed: " + addon::serialize_json(context.output));
    return context.output;
}

void write(const fs::path& path, const std::string& bytes, bool append = false)
{
    std::ofstream output(path, std::ios::binary | (append ? std::ios::app : std::ios::trunc));
    output << bytes;
    require(bool(output), "fixture write failed");
}

void apply(std::vector<addon::Session_chat_record>& records, const addon::Session_chat_change& change)
{
    using Kind = addon::Session_chat_change_kind;
    if (change.kind == Kind::RESET) { records.clear(); return; }
    const auto id = change.kind == Kind::UPSERT ? change.record.id : change.id;
    auto found = std::find_if(records.begin(), records.end(), [&](const auto& record) { return record.id == id; });
    if (change.kind == Kind::APPEND_TEXT) {
        require(found != records.end(), "append named an unknown record"); found->text += change.text; return;
    }
    if (found != records.end()) records.erase(found);
    if (change.kind == Kind::REMOVE) return;
    auto after = records.begin();
    if (!change.after_id.empty()) {
        after = std::find_if(records.begin(), records.end(), [&](const auto& record) { return record.id == change.after_id; });
        require(after != records.end(), "upsert ordering named an unknown predecessor"); ++after;
    }
    records.insert(after, change.record);
}
}

int main()
{
    const auto root = fs::temp_directory_path() / ("claude-chat-" + addon::random_nonce_hex());
    fs::create_directories(root / "projects/work");
    struct Cleanup { fs::path path; ~Cleanup() { std::error_code error; fs::remove_all(path, error); } } cleanup{root};
    try {
        auto service = std::make_shared<vnm::filesystem_observation::Service>();
        claude::Chat_provider provider(service);
        const auto transcript = root / "projects/work/session-a.jsonl";
        const auto directory = root / std::string(32, 'd');
        addon::Session_chat_target target;
        target.provider_session_id = "session-a";
        target.working_directory = addon::path_to_utf8(root);
        target.launcher_argv = {"claude"};
        target.launch_environment.platform_id = addon::host_platform_id();
        target.correlation.transition_nonce = std::string(32, 'b');
        target.binding.set("directory", Json(addon::path_to_utf8(directory)));
        const std::string stream(32, 'a');

        // Native ID admission can precede atomic registration and the first
        // transcript file. Open waits on registration events, not repeated scans.
        auto opening = std::async(std::launch::async, [&] {
            return invoke(provider, "open", addon::encode_session_chat_open_request({target, stream}));
        });
        const auto deadline = std::chrono::steady_clock::now() + 5s;
        while (!service->statistics().subscriptions && std::chrono::steady_clock::now() < deadline)
            std::this_thread::sleep_for(1ms);
        require(service->statistics().subscriptions != 0, "open did not arm registration observation");
        fs::create_directory(directory);
        auto registration = Json::object();
        registration.set("provider_session_id", Json(target.provider_session_id));
        registration.set("transition_nonce", Json(target.correlation.transition_nonce));
        registration.set("transcript_path", Json(addon::path_to_utf8(transcript)));
        write(directory / "registration.json", addon::serialize_json(registration));
        const auto opened = addon::decode_session_chat_open_result(opening.get(), nullptr);
        require(opened && opened->available && opened->stream_id == stream && opened->input_available,
            "native registration did not establish independently prepared live chat");

        std::string cursor;
        std::vector<addon::Session_chat_record> records;
        const auto observe = [&] {
            const auto batch = addon::decode_session_chat_batch(invoke(provider, "observe",
                addon::encode_session_chat_observe_request({stream, cursor})), nullptr);
            require(batch.has_value(), "invalid live batch");
            cursor = batch->cursor;
            for (const auto& change : batch->changes) apply(records, change);
            return *batch;
        };
        require(!observe().changes.empty() && records.empty(), "future native transcript must begin with an empty reset");
        write(transcript,
            R"({"type":"user","uuid":"prompt","parentUuid":null,"sessionId":"session-a","message":{"role":"user","content":"**Hello**"}})" "\n"
            R"({"type":"assistant","uuid":"reply","parentUuid":"prompt","sessionId":"session-a","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Native answer"}]}})" "\n");
        observe();
        require(records.size() == 2 && records.front().text == "**Hello**" && records.back().text == "Native answer",
            "file creation did not publish the exact native Markdown conversation");
        const auto stable_id = records.back().id;
        write(transcript,
            R"({"type":"assistant","uuid":"reply","parentUuid":"prompt","sessionId":"session-a","message":{"role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Native answer extended"}]}})" "\n", true);
        const auto update = observe();
        require(records.size() == 2 && records.back().id == stable_id && records.back().text == "Native answer extended" &&
            std::none_of(update.changes.begin(), update.changes.end(), [](const auto& change) {
                return change.kind == addon::Session_chat_change_kind::RESET;
            }), "native UUID revision duplicated or reset unchanged conversation history");

        // New native correlation revokes this exact live binding before any
        // further input can be handed to the native Mod.
        registration.set("transition_nonce", Json(std::string(32, 'c')));
        write(directory / "registration.json", addon::serialize_json(registration));
        const auto refused = addon::decode_session_chat_submit_result(invoke(provider, "submit",
            addon::encode_session_chat_submit_request({stream, std::string(32, 'f'), "Keep this draft"})), nullptr);
        require(refused && refused->disposition == addon::Session_chat_disposition::UNAVAILABLE,
            "an old native activation accepted new human input");
        invoke(provider, "close", addon::encode_session_chat_close_request({stream}));
        require(service->statistics().subscriptions == 0, "closing chat retained native file interests");
        invoke(provider, "close", addon::encode_session_chat_close_request({stream}));

        // Hiding chat before open returns retains a closable caller identity.
        const std::string pending_stream(32, 'e');
        target.binding.set("directory", Json(addon::path_to_utf8(root / std::string(32, 'f'))));
        auto pending = std::async(std::launch::async, [&] {
            return invoke(provider, "open", addon::encode_session_chat_open_request({target, pending_stream}));
        });
        const auto close_deadline = std::chrono::steady_clock::now() + 5s;
        while (!service->statistics().subscriptions && std::chrono::steady_clock::now() < close_deadline)
            std::this_thread::sleep_for(1ms);
        invoke(provider, "close", addon::encode_session_chat_close_request({pending_stream}));
        const auto abandoned = addon::decode_session_chat_open_result(pending.get(), nullptr);
        require(abandoned && !abandoned->available && service->statistics().subscriptions == 0,
            "closing an in-flight open leaked a source or published a live stream");
        service->shutdown();
        std::cout << "Claude live chat: registration race, initial creation, native revision and exact lifetime passed\n";
        return 0;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
