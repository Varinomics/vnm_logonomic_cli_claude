#include "claude_chat.h"

#include <logonomic_cli_addon/capability_ids.h>
#include <logonomic_cli_addon/json_utilities.h>
#include <logonomic_cli_addon/package_source.h>
#include <logonomic_cli_addon/session_chat.h>

#include <QCoreApplication>
#include <QProcess>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <future>
#include <iostream>
#include <stdexcept>
#include <thread>

namespace {
namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;
using Json = addon::Json_value;
using namespace std::chrono_literals;
void require(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
Json parse(const std::string& value)
{
    auto parsed = addon::parse_json(value, {}, nullptr);
    require(parsed.has_value(), "fixture JSON is invalid");
    return std::move(*parsed);
}
struct Context final : addon::Invocation_context
{
    addon::Invoke_request input;
    Json output;
    std::atomic_bool cancelled = false;
    bool succeeded = false, done = false;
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
    context.input = {"test", {"session-chat", addon::k_session_chat_version}, std::move(operation), std::move(payload)};
    auto running = std::async(std::launch::async, [&] { provider.handle(context); });
    if (running.wait_for(8s) != std::future_status::ready) {
        context.cancelled = true; running.wait(); throw std::runtime_error("native chat invocation timed out");
    }
    running.get();
    require(context.succeeded, addon::serialize_json(context.output).c_str());
    return context.output;
}
struct Native
{
    QProcess process;
    QByteArray buffered;
    Native(const char* node, const char* helper, const fs::path& directory)
    {
        process.start(QString::fromUtf8(node), {QString::fromUtf8(helper), QString::fromStdU16String(directory.u16string())});
        require(process.waitForStarted(5000), "packaged native child did not start");
    }
    ~Native() { process.kill(); process.waitForFinished(3000); }
    void send(const Json& value)
    {
        const auto text = addon::serialize_json(value) + "\n";
        require(process.write(text.data(), static_cast<qint64>(text.size())) == static_cast<qint64>(text.size()), "native pipe write failed");
        if (process.bytesToWrite()) require(process.waitForBytesWritten(3000), "native pipe did not drain");
    }
    Json command(std::string_view kind)
    {
        const auto deadline = std::chrono::steady_clock::now() + 5s;
        while (std::chrono::steady_clock::now() < deadline) {
            const auto newline = buffered.indexOf('\n');
            if (newline >= 0) {
                const auto line = buffered.left(newline); buffered.remove(0, newline + 1);
                auto result = parse(line.toStdString());
                if (addon::json::text(result, "command") == kind) return result;
                continue;
            }
            process.waitForReadyRead(100);
            buffered += process.readAllStandardOutput();
            require(buffered.size() <= 524288, "native command capacity exceeded");
        }
        throw std::runtime_error("native command did not arrive");
    }
};
} // namespace

int main(int argc, char** argv)
{
    QCoreApplication application(argc, argv);
    if (argc != 3) { std::cerr << "node and packaged native chat helper are required\n"; return 1; }
    const auto directory = fs::temp_directory_path() / ("claude-native-chat-" + addon::random_nonce_hex());
    fs::create_directories(directory);
    struct Cleanup { fs::path path; ~Cleanup() { std::error_code error; fs::remove_all(path, error); } } cleanup{directory};
    try {
        Native native(argv[1], argv[2], directory);
        native.send(parse(R"({"kind":"init","provider_session_id":"session-a","transition_nonce":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"})"));
        native.send(parse(R"({"kind":"snapshot","rows":[{"role":"assistant","content":[{"type":"text","text":"**Native** Markdown"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AQID"}}]}]})"));
        native.command("ready");
        claude::Chat_provider provider;
        addon::Session_chat_target target;
        target.provider_session_id = "session-a";
        target.working_directory = addon::path_to_utf8(directory);
        target.launcher_argv = {"claude"}; target.launch_environment.platform_id = addon::host_platform_id();
        target.correlation.transition_nonce = std::string(32, 'b');
        target.binding.set("directory", Json(addon::path_to_utf8(directory)));
        const std::string stream(32, 'a');

        // The helper's first snapshot is acknowledged through its own ordered
        // pipe before this caller lists. Native state is never a transcript file.
        native.send(parse(R"({"kind":"state","input_available":true})"));
        addon::Session_chat_list_request list_request;
        list_request.target = target;
        const auto listed = addon::decode_session_chat_list_result(invoke(provider, "list",
            addon::encode_session_chat_list_request(list_request)), nullptr);
        require(listed && listed->available && listed->candidates.size() == 1 && listed->candidates.front().id == "session-a",
            "native candidate did not reach provider list");
        const auto opened = addon::decode_session_chat_open_result(invoke(provider, "open",
            addon::encode_session_chat_open_request({target, stream, "session-a"})), nullptr);
        require(opened && opened->available && opened->conversation_id == "session-a", "explicit native selection did not open");
        native.command("view");
        std::string cursor;
        const auto observe = [&] {
            const auto batch = addon::decode_session_chat_batch(invoke(provider, "observe",
                addon::encode_session_chat_observe_request({stream, cursor})), nullptr);
            require(batch.has_value(), "native batch decode failed"); cursor = batch->cursor; return *batch;
        };
        std::optional<addon::Session_chat_resource> media;
        bool text = false;
        for (int attempt = 0; attempt < 4 && (!text || !media); ++attempt) {
            const auto batch = observe();
            for (const auto& change : batch.changes) if (change.kind == addon::Session_chat_change_kind::UPSERT) {
                require(!batch.history_complete && batch.history_coverage == addon::Session_chat_history_coverage::RETAINED_WINDOW,
                    "Claude normalized history must declare its limited coverage");
                text = text || change.record.text == "**Native** Markdown";
                if (change.record.resource) media = change.record.resource;
            }
        }
        require(text && media, "intact native blocks did not reach the shared channel");
        const auto content = addon::decode_session_chat_read_resource_result(invoke(provider, addon::k_session_chat_read_resource_operation,
            addon::encode_session_chat_read_resource_request({stream, media->id, media->version, 0, 3})), nullptr);
        require(content && content->available && content->bytes == std::string({char(1), char(2), char(3)}), "native opaque media bytes changed");

        native.send(parse(R"({"kind":"permission","id":"permission:1","tool_name":"Read","tool_input":{"path":"typed"}})"));
        std::optional<addon::Session_chat_pending_request> pending;
        for (int attempt = 0; attempt < 4 && !pending; ++attempt)
            for (const auto& change : observe().changes) if (change.kind == addon::Session_chat_change_kind::REQUEST_UPSERT) pending = change.request;
        require(pending.has_value(), "native approval did not reach the channel");
        addon::Session_chat_respond_request answer{stream, std::string(32, 'd'), pending->id, pending->revision,
            addon::Session_chat_response_kind::ANSWER, parse(R"({"decision":"allow"})")};
        auto answering = std::async(std::launch::async, [&] { return invoke(provider, "respond", addon::encode_session_chat_respond_request(answer)); });
        const auto native_answer = native.command("respond");
        require(addon::json::text(*native_answer.find("payload"), "decision") == "allow", "typed native decision changed");
        Json reply = parse(R"({"kind":"reply","result":{"disposition":"uncertain","reason":"claude_native_answer_returned_without_ack"}})");
        reply.set("id", *native_answer.find("id")); native.send(reply);
        const auto outcome = addon::decode_session_chat_mutation_result(answering.get(), nullptr);
        require(outcome && outcome->disposition == addon::Session_chat_disposition::UNCERTAIN, "missing native ACK was promoted to acceptance");
        invoke(provider, "close", addon::encode_session_chat_close_request({stream}));
        native.command("view");
        std::cout << "Claude packaged helper/provider protocol fixture passed; stock Mods execution remains separate\n";
    } catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
    return 0;
}
