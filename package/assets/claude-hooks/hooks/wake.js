// Only public Claude Mods APIs are used here. Claude Code owns submission,
// attribution, permission prompts and cancellation of the running model turn.
let directory;
let interactive = false;
let activation = { active: false, busy: false, paused: true };
// Native session state for model sequencing. A module reload keeps the native
// session and its accepted transition nonce, so a counter held only by this
// module would restart below the host's sequence barrier. /clear, /resume and
// /branch reset the state with the activation.
// - module_load: each module copy writes it once as it loads. The version of
//   that write orders the copies, also after such a reset.
// - model_sequence: { owner, sequence }, the load version of the copy that owns
//   sequencing and the highest sequence published.
const module_load    = { plugin: 'logonomic-claude-hooks', key: 'module_load' };
const model_sequence = { plugin: 'logonomic-claude-hooks', key: 'model_sequence' };
let load_version;

function replace_activation(session_id, start_pending = false) {
    activation.chat?.stop();
    activation.active = false;
    activation = { session_id, start_pending, active: false, busy: false, paused: true };
    return activation;
}

async function matches_activation($, current) {
    return current === activation && current.session_id &&
        await $.session.id() === current.session_id && current === activation;
}

function start_listener($, current) {
    if (current !== activation || current.start_pending || current.active || !directory || !interactive) return;
    current.active = true;
    $.clock.after(0, () => listen($, current));
}

async function report_context($, current, payload) {
    if (current !== activation || !current.session_id) return;
    let context_state = { usage_unavailable: true };
    try {
        const usage   = await $.session.usage();
        const context = usage.context;
        if (Number.isSafeInteger(context?.tokens) && context.tokens >= 0 &&
            Number.isSafeInteger(context?.window) && context.window > 0)
        {
            context_state = { used_tokens: context.tokens, context_window: context.window };
        }
    }
    catch { /* A missing native measurement clears the previous reading. */ }
    if (!await matches_activation($, current)) {
        return;
    }
    await $.process.run(['node', `${$.plugin.root}/scripts/logonomic-hook-relay.cjs`], {
        stdin: JSON.stringify({ ...payload, session_id: current.session_id, context_state }),
        timeoutMs: 13000,
    });
}

async function bridge($, operation, id, value) {
    const result = await $.process.run(
        ['node', `${$.plugin.root}/scripts/logonomic-wake.cjs`, operation, directory, ...(id ? [id] : [])],
        { stdin: value === undefined ? '' : JSON.stringify(value), timeoutMs: 25000 });
    if (result.exitCode !== 0) throw new Error('bridge_unavailable');
    return JSON.parse(result.stdout);
}

// The write is issued synchronously; a failure, including session state the
// engine does not provide, rejects only model sequencing and leaves wake intact.
async function write_load($) {
    return (await $.state.set(module_load, true)).version;
}

// Once its binding is known, a module copy takes over model sequencing for that
// activation and counts on from the highest sequence published. Native events
// reach only the newest copy, but a replaced copy's listener may still finish
// its binding afterwards; its earlier load cannot take ownership back.
async function claim_model_sequence($, current) {
    try {
        const load = await load_version;
        for (;;) {
            const held = await $.state.get(model_sequence);
            if (held.value?.owner > load) return;
            const claimed = { owner: load, sequence: held.value?.sequence ?? '0' };
            if ((await $.state.set(model_sequence, claimed, { ifVersion: held.version })).isSet) {
                current.model_sequence = BigInt(claimed.sequence);
                current.model_owner    = load;
                return;
            }
        }
    }
    catch { /* Without session state this activation reports no model observations. */ }
}

function capture_model(current) {
    if (!current.model_owner || current.binding.provider_session_id !== current.session_id) return;
    return { ...current.binding, owner: current.model_owner, sequence: String(++current.model_sequence) };
}

// Publication requires the capturing copy to still own sequencing and the
// published sequence to cover the observation, so the next owner continues
// above it. A request captured by a module copy that a reload replaced is omitted.
async function commit_model_sequence($, captured) {
    for (;;) {
        const held = await $.state.get(model_sequence);
        if (held.value?.owner !== captured.owner) return false;
        if (BigInt(captured.sequence) <= BigInt(held.value.sequence)) return true;
        const committed = { owner: captured.owner, sequence: captured.sequence };
        if ((await $.state.set(model_sequence, committed, { ifVersion: held.version })).isSet) return true;
    }
}

async function report_model($, current, captured, agent_id, model, source) {
    if (!await matches_activation($, current)) return;
    if (agent_id) {
        // Native compaction/memory forks have loop IDs absent from the agent
        // roster. Only the real child whose step supplied this model qualifies.
        const agents = await $.agent.list();
        if (!agents.some(agent => agent.id === agent_id) || !await matches_activation($, current)) return;
    }
    if (!await commit_model_sequence($, captured) || current !== activation) return;
    await $.process.run(['node', `${$.plugin.root}/scripts/logonomic-hook-relay.cjs`], {
        stdin: JSON.stringify({
            hook_event_name: 'ModModel', session_id: captured.provider_session_id, agent_id,
            model_state: { version: 1, updates: [{
                provider_session_id: captured.provider_session_id,
                transition_nonce: captured.transition_nonce, sequence: captured.sequence,
                agent_id, state: 'confirmed', model, source,
            }] },
        }),
        timeoutMs: 13000,
    });
}

// The host retains one model per actor. Keep its newest pending observation
// while a single relay is busy, reserving a slot for the root at child capacity.
function queue_model($, current, captured, agent_id, model, source) {
    if (!captured || current !== activation || typeof model !== 'string' || !model || model === '<synthetic>') return;
    const pending = current.pending_models ??= new Map();
    const prior = pending.get(agent_id);
    if (prior && BigInt(captured.sequence) < BigInt(prior.captured.sequence)) return;
    if (!prior && agent_id && pending.size - Number(pending.has('')) >= 128) return;
    pending.set(agent_id, { captured, model, source });
    if (current.sending_models) return;
    current.sending_models = true;
    $.clock.after(0, async () => {
        try {
            while (current === activation && pending.size) {
                const [actor, observation] = pending.entries().next().value;
                pending.delete(actor);
                try {
                    await report_model($, current, observation.captured, actor, observation.model, observation.source);
                }
                catch { /* A reporting failure drops only this optional observation. */ }
            }
        }
        finally { current.sending_models = false; }
    });
}

// The held child ends with this exact native module/activation. These pipes
// carry events, never transcript paths. The optional writer is bounded so a
// slow browser cannot hold or rewrite an engine stream chunk. What comes while
// it writes goes with the next write, however many pieces that are.
function chat_send(chat, value) {
    if (!chat || chat.closed) return Promise.resolve(false);
    let text;
    try { text = JSON.stringify(value) + '\n'; }
    catch { chat.stop(); return Promise.resolve(false); }
    const size = new TextEncoder().encode(text).length;
    if (chat.pending_bytes + size > 16 * 1024 * 1024) {
        chat.stop(); return Promise.resolve(false);
    }
    chat.pending_bytes += size;
    if (chat.waiting) {
        chat.waiting.text += text;
        return chat.writer;
    }
    const waiting = chat.waiting = { text };
    chat.writer = chat.writer.then(async () => {
        chat.waiting = undefined;
        for (let begin = 0; begin < waiting.text.length;) {
            if (chat.closed) return false;
            let end = Math.min(begin + 524288, waiting.text.length);
            if (end < waiting.text.length && /[\uD800-\uDBFF]/.test(waiting.text[end - 1])) --end;
            const part = waiting.text.slice(begin, end);
            await chat.send(part);
            chat.pending_bytes -= new TextEncoder().encode(part).length;
            begin = end;
        }
        return true;
    }).catch(() => { chat.stop(); return false; });
    return chat.writer;
}

function chat_state(current) {
    if (!current.chat) return;
    void chat_send(current.chat, { kind: 'state', input_available: !current.busy,
        ...(current.busy ? { input_reason: 'claude_turn_busy' } : {}) });
}

async function chat_snapshot($, current) {
    const chat = current.chat;
    if (!chat || chat.closed || chat.snapshotting || chat.appending || !chat.needs_snapshot) return;
    chat.snapshotting = true;
    const revision = chat.native_revision;
    try {
        if (!await matches_activation($, current)) { chat.stop(); return; }
        const rows = await $.session.messages({ as: 'api', last: 4096 });
        // The API form has no UUID or cursor. An append racing the finite
        // snapshot cannot be safely overlaid by content: wait for the next
        // native boundary, then acquire once more. Never infer duplicate rows.
        const matches = await matches_activation($, current);
        if (chat.closed || !matches || revision !== chat.native_revision || chat.appending) return;
        if (!Array.isArray(rows)) { chat.stop(); return; }
        // Queue the accepted snapshot before enabling append forwarding, with
        // no await between them. Later commits follow that exact snapshot in
        // the ordered writer even while its bytes are still in flight.
        const sent = chat_send(chat, { kind: 'snapshot', rows });
        chat.needs_snapshot = false; chat.ready = true;
        if (await sent) chat_state(current);
    } catch { chat.stop(); }
    finally { chat.snapshotting = false; }
}

async function chat_command($, current, chat, command) {
    if (command.command === 'ready') return;
    if (command.command === 'view') {
        if (command.attached) chat.views.add(command.stream_id);
        else chat.views.delete(command.stream_id);
        if (!chat.views.size) for (const pending of chat.permissions.values())
            if (!pending.claimed) pending.finish();
        return;
    }
    if (!/^[0-9a-f]{32}$/.test(command.id ?? '')) { chat.stop(); return; }
    let result;
    try {
        if (chat.closed || current.chat !== chat || !await matches_activation($, current) || !chat.views.has(command.stream_id))
            result = { disposition: 'unavailable', reason: 'claude_native_session_changed' };
        else if (command.command === 'respond') {
            const pending = chat.permissions.get(command.payload?.request_id);
            if (!pending || pending.claimed || !['allow', 'deny'].includes(command.payload?.decision))
                result = { disposition: 'rejected', reason: 'claude_native_request_resolved' };
            else {
                // The callback is claimed synchronously. A later view detach,
                // timeout or presentation reset cannot then offer terminal
                // fallback. No native post-hook acceptance ACK is available.
                pending.claimed = true;
                pending.finish({ decision: { behavior: command.payload.decision } });
                result = { disposition: 'uncertain', reason: 'claude_native_answer_returned_without_ack' };
            }
        } else result = { disposition: 'rejected', reason: 'claude_native_operation_invalid' };
    } catch { result = { disposition: 'uncertain', reason: 'claude_native_dispatch_uncertain' }; }
    await chat_send(chat, { kind: 'reply', id: command.id, result });
}

async function chat_read($, current, chat) {
    let buffer = '';
    try {
        while (!chat.closed && current === activation) {
            const piece = await $.process.read({ token: chat.token });
            if (piece.exit) break;
            if (piece.stream !== 'stdout') continue;
            if (typeof piece.text !== 'string') throw new Error('native_chat_text_unavailable');
            buffer += piece.text;
            if (new TextEncoder().encode(buffer).length > 524288) throw new Error('native_chat_command_capacity');
            for (;;) {
                const at = buffer.indexOf('\n'); if (at < 0) break;
                const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
                const command = JSON.parse(line);
                // A prompt may await native admission. Keep reading view detach
                // and permission commands while that one operation is pending.
                if (++chat.commands > 32) throw new Error('native_chat_command_capacity');
                void chat_command($, current, chat, command).catch(() => chat.stop()).finally(() => --chat.commands);
            }
        }
    } catch { /* A missing ordered pipe retires this native projection. */ }
    chat.stop();
}

// Claude refuses to load the whole module, wake and model reporting included, if
// $ is stored in a value or one of its members is read without a call. The chat
// therefore reaches its child through closures, and an unavailable native call
// ends the chat in the catch below instead of being tested for.
async function start_chat($, current) {
    if (current.chat || current !== activation || !current.binding || !interactive) return;
    const chat = { closed: false, token: undefined, writer: Promise.resolve(), waiting: undefined, pending_bytes: 0,
        views: new Set(), permissions: new Map(), serial: 0, commands: 0, native_revision: 0, appending: 0,
        needs_snapshot: true, snapshotting: false, ready: false,
        send(text) { return $.process.send({ token: chat.token, text }); },
        stop() {
            if (chat.closed) return; chat.closed = true;
            for (const pending of chat.permissions.values()) if (!pending.claimed) pending.finish();
            if (chat.token) void $.process.close({ token: chat.token }).catch(() => {});
        } };
    current.chat = chat;
    try {
        const opened = await $.process.open({ argv: ['node', `${$.plugin.root}/scripts/logonomic-chat.cjs`, directory] });
        chat.token = opened.token;
        if (chat.closed || current !== activation) { await $.process.close({ token: chat.token }); return; }
        void chat_read($, current, chat);
        await chat_send(chat, { kind: 'init', ...current.binding });
        await chat_snapshot($, current);
    } catch { chat.stop(); }
}

async function chat_permission($, event, next) {
    const current = activation, chat = current.chat;
    if (!chat || chat.closed || !chat.ready || !chat.views.size || event.agent_id ||
        event.session_id !== current.session_id || !await matches_activation($, current)) return next(event);
    if (chat.closed || current.chat !== chat || current !== activation || !chat.views.size) return next(event);
    const id = 'permission:' + ++chat.serial;
    if (chat.permissions.size >= 128) return next(event);
    let resolve, finished = false;
    const decision = new Promise(done => { resolve = done; });
    const pending = { claimed: false, finish(value) { if (!finished) { finished = true; resolve(value); } } };
    chat.permissions.set(id, pending);
    const abort = () => { if (!pending.claimed) pending.finish(); };
    const duration = Math.max(0, Math.min(45000, (next.budget?.remainingMs ?? 46000) - 1000));
    const timer = $.clock.after(duration, abort);
    next.signal?.addEventListener('abort', abort, { once: true });
    if (next.signal?.aborted) abort();
    try {
        if (!await chat_send(chat, { kind: 'permission', id, tool_name: event.tool_name,
            tool_input: event.tool_input, ...(event.mcp_server ? { mcp_server: event.mcp_server } : {}) })) abort();
        const answer = await decision;
        // Retire before entering the native dialog so an old form cannot claim
        // a callback now owned by the terminal. Rich dispatch never falls back.
        void chat_send(chat, { kind: 'retire', id });
        return answer ?? next(event);
    } finally {
        timer?.cancel(); next.signal?.removeEventListener('abort', abort); chat.permissions.delete(id);
    }
}

async function admission($, request, current) {
    const human = request.operation === 'chat-submit';
    const refused = human ? 'rejected' : 'deferred';
    if (human && (!/^[0-9a-f]{32}$/.test(request.payload.message_id) ||
        typeof request.payload.text !== 'string' || request.payload.text.length === 0 ||
        request.payload.text.includes('\0') || new TextEncoder().encode(request.payload.text).length > 131072))
    {
        return { disposition: 'rejected', reason: 'claude_chat_input_invalid' };
    }
    if (human && (!current.chat || current.chat.closed || !current.chat.views.has(request.payload.stream_id))) {
        return { disposition: 'unavailable', reason: 'claude_native_chat_closed' };
    }
    if (!current.active || !current.binding || !await matches_activation($, current) ||
        request.payload.session.provider_session_id !== current.session_id ||
        request.payload.correlation.transition_nonce !== current.binding.transition_nonce)
    {
        return { disposition: 'unavailable', reason: 'claude_native_session_changed' };
    }
    if (request.expires_at_ms <= await $.clock.now()) {
        return { disposition: refused, reason: 'claude_wake_expired' };
    }
    if (!human) {
    // Read live native settings, including the stricter project/local override.
    // Without explicit admission the sender's permission class is unknown.
    const project = await $.settings.read({ source: 'project' });
    const local   = await $.settings.read({ source: 'local' });
    // Project/local accept cannot loosen a missing user/flag/policy setting.
    const policy = await $.settings.read({ source: 'policy' });
    const flag   = await $.settings.read({ source: 'flag' });
    const user   = await $.settings.read({ source: 'user' });
    const inbound = policy.crossSessionInbound ?? flag.crossSessionInbound ?? user.crossSessionInbound;
    const values = [project.crossSessionInbound, local.crossSessionInbound, inbound];
    if (values.includes('refuse')) return { disposition: 'unavailable', reason: 'claude_inbound_refused' };
    if (values.includes('hold')) return { disposition: 'deferred', reason: 'claude_inbound_held' };
    if (values.some(value => value !== undefined && value !== 'accept')) {
        return { disposition: 'unavailable', reason: 'claude_inbound_policy_unknown' };
    }
    if (inbound !== 'accept') return { disposition: 'unavailable', reason: 'claude_inbound_policy_unknown' };
    }
    if (current.busy) return { disposition: refused, reason: 'claude_turn_busy' };
    if (!human && current.paused) return { disposition: 'deferred', reason: 'claude_session_paused' };
    if ((await $.prompt.read()).text !== '') return { disposition: refused, reason: 'claude_prompt_draft' };
    if (!current.active || !await matches_activation($, current)) {
        return { disposition: 'unavailable', reason: 'claude_native_session_changed' };
    }
    if (human && (!current.chat || current.chat.closed || !current.chat.views.has(request.payload.stream_id))) {
        return { disposition: 'unavailable', reason: 'claude_native_chat_closed' };
    }
    return null;
}

async function process_request($, request, current) {
    const human = request.operation === 'chat-submit';
    const refused = await admission($, request, current);
    const dispatch = refused ? null : await bridge($, 'inspect-dispatch', undefined, current.binding);
    const unavailable = refused ?? (dispatch.available ? null : { disposition: 'unavailable', reason: 'claude_dispatch_not_ready' });
    if (request.operation === 'inspect') {
        return unavailable ? { available: false, reason: unavailable.reason } : { available: true };
    }
    if (request.operation !== 'notify' && !human) return { disposition: 'unavailable', reason: 'claude_wake_operation_unknown' };
    if (unavailable) return unavailable;
    const reserved = await bridge($, 'reserve', request.id);
    if (!reserved.reserved) return reserved;
    if (current !== activation || !current.active) {
        return { disposition: 'unavailable', reason: 'claude_native_session_changed' };
    }
    try {
        // A separate dependent plugin submits, so this plugin's prompt hook
        // participates in native admission instead of being skipped recursively.
        const result = await bridge($, 'submit', request.id);
        if (result.drop !== undefined) return { disposition: human ? 'rejected' : 'deferred', reason: 'claude_native_prompt_declined' };
        if (result.text === (human ? request.payload.text : request.payload.instruction) && result.origin?.kind === 'plugin' &&
            result.origin.name === 'logonomic-wake-dispatch')
        {
            return { disposition: 'accepted', receipt: human ? request.payload.message_id : request.payload.notification_id };
        }
        return { disposition: 'uncertain', reason: 'claude_wake_result_unknown' };
    }
    catch {
        return { disposition: 'uncertain', reason: 'claude_wake_result_unknown' };
    }
}

async function listen($, current) {
    while (current.active && current === activation) {
        try {
            if (!current.binding) {
                const binding = await bridge($, 'binding', undefined, { session_id: current.session_id });
                if (current !== activation || !current.active) return;
                current.binding = binding;
                await claim_model_sequence($, current);
                await start_chat($, current);
            }
            const request = await bridge($, 'listen', undefined, current.binding);
            if (current !== activation || !current.active) return;
            if (request) await bridge($, 'reply', request.id, await process_request($, request, current));
        }
        catch {
            // Process failures disable this registration instead of spinning or
            // claiming the mailbox was read. Ordinary Claude operation continues.
            current.active = false;
        }
    }
}

export function register(on) {
    on('turn.step', async function* ($, event, next) {
        // Source order and activation precede the request. A slow old request
        // cannot adopt a later activation or overwrite a newer model switch.
        const current = activation;
        const captured = capture_model(current);
        const chat = current.chat;
        const stream_id = `step:${event.turnId}:${event.index}`;
        if (chat && !event.agentId) { chat.step = { stream_id, turn_id: event.turnId }; chat.turn_id = event.turnId; }
        const source = next(event);
        let completed = false, result;
        try {
            for (;;) {
                const piece = await source.next();
                if (piece.done) { completed = true; result = piece.value; break; }
                // Opaque engine handles are never serialized or interpreted.
                // Every native item is yielded unchanged and in original order.
                if (chat?.ready && !event.agentId && piece.value.kind !== 'engine')
                    void chat_send(chat, { kind: 'chunk', stream_id, turn_id: event.turnId, chunk: piece.value });
                yield piece.value;
            }
        } finally {
            try { if (!completed) await source.return?.(); }
            finally {
                if (chat?.ready && !event.agentId)
                    void chat_send(chat, { kind: 'step-end', stream_id, failed: !completed });
            }
        }
        if (!next.signal?.aborted && result.stopReason !== 'compaction') {
            try {
                queue_model($, current, captured, event.agentId ?? '', result.usage?.model,
                    'claude.turn.step.usage');
            }
            catch { /* Optional model evidence cannot change the native response. */ }
        }
        return result;
    });
    on('session.append', async ($, event, next) => {
        const current = activation, chat = current.chat;
        if (!chat || event.agentId || event.door === 'queue') return next(event);
        ++chat.native_revision; ++chat.appending;
        try {
            const result = await next(event);
            if (!chat.closed && !chat.needs_snapshot && current === activation && !next.signal?.aborted && result.uuid && result.message) {
                const step = chat.step;
                void chat_send(chat, { kind: 'append', uuid: result.uuid, message: result.message,
                    ...(chat.turn_id ? { turn_id: chat.turn_id } : {}),
                    ...(step && event.door === 'response' ? { stream_id: step.stream_id } : {}) });
            }
            return result;
        } finally { ++chat.native_revision; --chat.appending; }
    });
    // Claude also refuses the whole module over an event it does not know by name,
    // and an older one has no session.load. A pattern loads in both.
    on('session.*', async ($, event, next) => {
        if (next.event !== 'session.load') return next(event);
        const current = activation, chat = current.chat;
        const result = await next(event);
        if (result.id && chat && current === activation && !chat.closed) {
            if (result.id !== current.session_id) chat.stop();
            else {
                ++chat.native_revision; chat.needs_snapshot = true; chat.ready = false; chat.step = undefined;
                await chat_send(chat, { kind: 'invalidate' });
                await chat_snapshot($, current);
            }
        }
        return result;
    });
    on('classic.PostCompact', async ($, event, next) => {
        const current = activation, chat = current.chat;
        const result = await next(event);
        if (chat && !event.agent_id && !chat.closed && current === activation) {
            ++chat.native_revision; chat.needs_snapshot = true; chat.ready = false; chat.step = undefined;
            await chat_send(chat, { kind: 'invalidate' });
            await chat_snapshot($, current);
        }
        return result;
    });
    on('classic.PermissionRequest', chat_permission);
    on('classic.PostModelSwitch', async ($, event, next) => {
        const current = activation;
        const captured = capture_model(current);
        const result = await next(event);
        if (!event.agent_id && !next.signal?.aborted && event.session_id === current.session_id) {
            try {
                queue_model($, current, captured, '', event.to_model, 'claude.PostModelSwitch');
            }
            catch { /* The native model switch has already succeeded. */ }
        }
        return result;
    });
    on('classic.SessionStart', async ($, event, next) => {
        // Capture the activation before the first asynchronous operation. A
        // resumed A after B has a different instance from the departing A.
        const current = !event.agent_id && event.source !== 'compact'
            ? replace_activation(event.session_id, true) : activation;
        if (!event.agent_id) {
            try {
                const helper = await $.env.get('VNM_CLAUDE_WAKE_OWNER_HELPER');
                if (helper) {
                    // Native argv execution has no shell or PATH Node shim.
                    // Anchor the CLI before next runs the classic relay, which
                    // allocates storage only after the host accepts its start.
                    await $.process.run([helper, 'wake-owner'], { timeoutMs: 5000 });
                }
            }
            catch { /* An unavailable owner disables wake alone. */ }
        }
        const result = await next(event);
        if (!event.agent_id && event.source !== 'compact' && !next.signal?.aborted) {
            try {
                // Native /resume switches $.session.id() after this hook returns.
                // The accepted event owns startup; actual admission still checks
                // the live native ID before submitting a prompt.
                if (current === activation) {
                    // Bootstrap may initialize the module while this classic
                    // start awaits native registration. This completion owns
                    // permission to start the activation's first consumer.
                    current.start_pending = false;
                    start_listener($, current);
                    await report_context($, current, { hook_event_name: 'ModContext' });
                }
            }
            catch { /* Context telemetry must not change native startup. */ }
        }
        return result;
    });
    on('session.start', async ($, event, next) => {
        // Each fresh copy runs this once as it loads. Issued before anything
        // else is awaited, after every earlier copy's load write.
        load_version = write_load($);
        load_version.catch(() => { /* A listener's claim observes the failure. */ });
        directory = await $.env.get('VNM_CLAUDE_WAKE_DIRECTORY');
        interactive = event.isInteractive;
        // A native start may finish while the environment lookup is pending.
        // Bind bootstrap to that activation after its listener prerequisites.
        const current = activation;
        if (directory && interactive) {
            const session_id = await $.session.id();
            // A reload cannot infer whether a previously interrupted session is
            // paused. An actual composer prompt or completed answer admits it.
            if (current === activation && (!current.session_id || current.session_id === session_id)) {
                current.session_id = session_id;
                current.paused = true;
                start_listener($, current);
            }
        }
        return next(event);
    });
    on('session.end', ($, event, next) => {
        if (!event.sessionId || !activation.session_id || event.sessionId === activation.session_id) {
            replace_activation();
        }
        // Classic SessionEnd owns authenticated registration cleanup. A Mod
        // callback must not delete a successor's registration after a switch.
        return next(event);
    });
    on('turn.start', async ($, event, next) => {
        if (!event.agentId) {
            activation.busy = true; chat_state(activation);
            if (activation.chat) { activation.chat.turn_id = event.turnId; activation.chat.step = undefined; }
            await chat_snapshot($, activation);
        }
        return next(event);
    });
    on('turn.complete', async ($, event, next) => {
        const current = activation;
        if (!event.agentId) {
            try { current.session_id ??= await $.session.id(); }
            catch { /* A missing native identity cannot own a measurement. */ }
            current.busy = false;
            current.paused = event.reason !== 'answer';
            if (current.chat) { current.chat.turn_id = undefined; current.chat.step = undefined; }
            chat_state(current);
        }
        const result = await next(event);
        if (!event.agentId && current.session_id && !next.signal?.aborted) {
            await chat_snapshot($, current);
            try {
                // Classic Stop hooks precede this native completion. Their ACK
                // may already have retried while we were still busy. Publish a
                // fresh authenticated event only after native readiness changes.
                await report_context($, current, {
                    hook_event_name: event.reason === 'answer' && current.active && current === activation
                        ? 'ModTurnComplete' : 'ModContext',
                    reason: event.reason,
                });
            }
            catch { /* Notification failure must not change the completed turn. */ }
        }
        return result;
    });
    on('prompt.submit', async ($, event, next) => {
        const current = activation;
        if (event.origin.kind === 'composer' || event.origin.kind === 'bridge') current.paused = false;
        if (event.origin.kind === 'plugin' && event.origin.name === 'logonomic-wake-dispatch') {
            const request = await bridge($, 'guard-request');
            const text = request.operation === 'chat-submit' ? request.payload.text : request.payload.instruction;
            if (event.text !== text) return { drop: 'Logonomic input does not match its request.' };
            const refused = await admission($, request, current);
            if (refused) return { drop: 'Logonomic input declined: ' + refused.reason };
        }
        return next(event);
    }).catch(($, event, next) => {
        if (!next.called && event.origin.kind === 'plugin' && event.origin.name === 'logonomic-wake-dispatch')
        {
            return { drop: 'Logonomic mailbox notification deferred: native readiness is unavailable' };
        }
        return next(event);
    });
}
