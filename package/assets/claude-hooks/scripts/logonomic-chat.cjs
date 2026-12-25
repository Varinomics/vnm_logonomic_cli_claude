// One child held by public Claude Mods process.open/send/read/close. The native
// module owns the conversation and callbacks; this child owns only projection,
// finite private transport and receipts. No transcript path is read here.
'use strict';
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const { createServer } = require('node:net');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const max_state = 8 * 1024 * 1024;
const max_frame = 16 * 1024 * 1024;
const max_resources = 64 * 1024 * 1024;
const max_inline = 16384;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x20]/.test(value);
const nonce = value => /^[a-f0-9]{32}$/.test(value ?? '');
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const unavailable = reason => ({ disposition: 'unavailable', reason });
const rejected = reason => ({ disposition: 'rejected', reason });
const uncertain = reason => ({ disposition: 'uncertain', reason });
const feature = (id, available = true, reason = 'claude_native_route_unavailable') =>
    ({ id, available, ...(!available ? { reason } : {}) });
const features = [
    ...['text', 'markdown', 'reasoning', 'tools', 'image', 'audio', 'file', 'resources', 'approval', 'input_text'].map(id => feature(id)),
    ...['input_image', 'input_audio', 'input_file'].map(id => feature(id, false, 'claude_mod_prompt_has_no_media_input_route')),
    feature('choice', false, 'claude_mod_has_no_question_response_route'),
    feature('form', false, 'claude_mod_has_no_elicitation_response_route'),
    feature('widgets', false, 'claude_mod_has_no_bound_mcp_app_route'),
];
const directory = process.argv[2];
if (!directory || !path.isAbsolute(directory) || !fs.lstatSync(directory).isDirectory()) process.exit(1);
const registration_file = path.join(directory, 'native-chat.json');
const token = randomBytes(32).toString('hex');
const instance_id = randomBytes(16).toString('hex');
const sockets = new Set(), views = new Map(), retired = new Set(), commands = new Map();
const submissions = new Set();
const rows = new Map(), permissions = new Map(), resources = new Map(), resource_keys = new Map();
let binding, server, registered = false, available = false, disposed = false, generation = 0, request_revision = 0;
let resource_bytes = 0, input_available = true, input_reason = '';
let native_chat_record_changes, changed = false, grown = false;
const shown_lengths = new WeakMap();

function native(value) {
    const encoded = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(encoded) > 524288 || process.stdout.writableLength + Buffer.byteLength(encoded) > max_frame)
        throw new Error('claude_native_pipe_capacity');
    process.stdout.write(encoded);
}
function write(socket, value) {
    const encoded = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(encoded) > max_frame || socket.writableLength + Buffer.byteLength(encoded) > max_frame) {
        socket.destroy(); return false;
    }
    socket.write(encoded); return true;
}
function label(value) {
    let result = '', size = 0;
    for (const point of typeof value === 'string' ? value : '') {
        if ((size += Buffer.byteLength(point)) > 512) break;
        result += point;
    }
    return result;
}
function resource(content, mime_type) {
    const value = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const key = hash(Buffer.concat([Buffer.from(mime_type), value]));
    if (resource_keys.has(key)) return resource_keys.get(key);
    if (resources.size >= 256 || resource_bytes + value.length > max_resources) throw new Error('claude_native_resource_capacity');
    const reference = { id: randomBytes(16).toString('hex'), version: key, mime_type, byte_length: value.length };
    resources.set(reference.id, { reference, value }); resource_keys.set(key, reference); resource_bytes += value.length;
    return reference;
}
function structured(target, value) {
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded) > max_inline) target.data_resource = resource(encoded, 'application/json');
    else target.data = value;
    return target;
}
// Every state in which long arguments are shown is a resource of its own, and a
// stream takes only so many. While they arrive they are shown each time that
// they have doubled, and in full as soon as no more are to come.
function shown_call(row, value) {
    const partial = value.input_json_partial, call = { input: value.input ?? {} };
    if (partial === undefined) return call;
    call.input_json_partial = partial;
    if (row.state !== 'in_progress' || bytes(call) <= max_inline) return call;
    if (partial.length >= 2 * (shown_lengths.get(value) ?? 0)) shown_lengths.set(value, partial.length);
    return { ...call, input_json_partial: partial.slice(0, shown_lengths.get(value)) };
}
function block(row, index, kind, text = '', extra = {}) {
    return { id: 'block:' + hash(row.id + '\0' + index), message_id: row.id, turn_id: row.turn_id ?? '',
        role: ['user', 'assistant', 'system', 'tool'].includes(row.message.role ?? row.message.type)
            ? row.message.role ?? row.message.type : 'system',
        phase: 'unknown', kind, state: row.state ?? 'completed', revision: 1,
        label: '', text, tool_call_id: '', data: {}, ...extra };
}
function media(row, index, value) {
    const source = value.source;
    const mime = source?.media_type ?? (value.type === 'image' ? 'image/png' : 'application/octet-stream');
    const result = block(row, index, mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : 'file', '',
        { label: label(value.title ?? value.name ?? '') });
    if (source?.type === 'base64' && typeof source.data === 'string' && source.data.length % 4 === 0 &&
        Buffer.from(source.data, 'base64').toString('base64') === source.data) {
        result.resource = resource(Buffer.from(source.data, 'base64'), mime);
    } else if (source?.type === 'text' && typeof source.data === 'string') {
        result.resource = resource(source.data, mime);
    } else result.data = { unavailable_reason: 'claude_native_media_bytes_unavailable', mime_type: mime };
    return result;
}
function records() {
    const result = [];
    for (const row of rows.values()) {
        for (const [index, value] of row.message.content.entries()) {
            if (!object(value) || typeof value.type !== 'string') throw new Error('claude_native_block_invalid');
            // The place of a block that is a message of its own by now.
            if (value.type === 'text' && !value.text) continue;
            if (value.type === 'text' || value.type === 'thinking') {
                const { text, thinking, ...metadata } = value;
                result.push(structured(block(row, index, value.type === 'text' ? 'markdown' : 'reasoning',
                    value.type === 'text' ? value.text : value.thinking ?? ''), { native: metadata }));
            } else if (value.type === 'tool_use' || value.type === 'server_tool_use') {
                result.push(structured(block(row, index, 'tool_call', '', { label: label(value.name),
                    tool_call_id: value.id ?? '' }), shown_call(row, value)));
            } else if (value.type === 'tool_result' || value.type.endsWith('_tool_result')) {
                const text = typeof value.content === 'string' ? value.content : Array.isArray(value.content)
                    ? value.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : '';
                result.push(structured(block(row, index, 'tool_result', text, { tool_call_id: value.tool_use_id ?? '',
                    state: value.is_error ? 'failed' : row.state ?? 'completed' }), { result: value }));
                if (Array.isArray(value.content)) for (const [part, item] of value.content.entries())
                    if (['image', 'document', 'audio'].includes(item.type)) result.push(media(row, index + ':' + part, item));
            } else if (['image', 'document', 'audio'].includes(value.type)) result.push(media(row, index, value));
            else result.push(structured(block(row, index, 'tool_result', '', { label: label(value.type) }), { native: value }));
        }
    }
    if (result.length > 16384 || bytes(result) > max_state) throw new Error('claude_native_retained_capacity');
    return result;
}
function requests() {
    return [...permissions.values()].filter(value => !value.claimed).map(value => structured({
        id: value.id, revision: value.revision, kind: 'approval', message_id: '', record_id: '',
        title: label(value.tool_name), prompt: 'Allow this native tool request?', data: {}, response_available: true,
    }, { decisions: [{ id: 'allow', label: 'Allow once', value: 'allow' }, { id: 'deny', label: 'Deny', value: 'deny' }],
        tool_input: value.tool_input, ...(value.mcp_server ? { mcp_server: value.mcp_server } : {}) }));
}
function state() {
    return { features,
        history_complete: false, history_coverage: 'retained_window',
        input_available: available && input_available, ...(!available || !input_available
            ? { input_reason: input_reason || 'claude_native_history_unavailable' } : {}) };
}
function publish(view, content, asks) {
    const reset = view.reset;
    view.reset = false;
    if (reset) { view.records.clear(); view.order = []; view.requests.clear(); view.resources.clear(); }
    const changes = [], ids = new Set(content.map(item => item.id)), ask_ids = new Set(asks.map(item => item.id));
    for (const id of view.order) if (!ids.has(id)) changes.push({ kind: 'remove', id });
    for (const id of view.requests.keys()) if (!ask_ids.has(id)) changes.push({ kind: 'request_remove', id });
    const projected = native_chat_record_changes(content, view.records, view.order);
    changes.push(...projected.changes);
    for (const item of asks) if (JSON.stringify(view.requests.get(item.id)) !== JSON.stringify(item))
        changes.push({ kind: 'request_upsert', request: item });
    const added = [];
    for (const [id, value] of resources) if (!view.resources.has(id)) { view.resources.add(id); added.push(value.reference); }
    const value = state();
    if (reset || changes.length || added.length || JSON.stringify(view.state) !== JSON.stringify(value)) {
        write(view.socket, { sequence: ++view.sequence, ...(reset ? { reset: true } : {}), changes, resources: added, state: value });
        view.state = value;
    }
    view.records = projected.records; view.order = projected.order; view.requests = new Map(asks.map(item => [item.id, copy(item)]));
}
// A view that has not taken its last frame yet gets all that changes meanwhile
// with the next one. Only what the answer adds is measured with the rows. A
// history that is read in has been measured as it came.
function publish_all() {
    const measured = grown;
    changed = grown = false;
    try {
        if (measured && (rows.size > 4096 || bytes([...rows.values()]) > max_state))
            throw new Error('claude_native_retained_capacity');
        const waiting = [...views.values()].filter(view => !view.socket.writableNeedDrain);
        if (!waiting.length) return;
        const content = records(), asks = requests();
        for (const view of waiting) publish(view, content, asks);
    } catch (error) { shutdown(error.message || 'claude_native_projection_unavailable'); }
}
function reset_projection() {
    ++generation; rows.clear(); resources.clear(); resource_keys.clear(); resource_bytes = 0; grown = false;
    for (const request of permissions.values()) request.revision = ++request_revision;
    for (const view of views.values()) view.reset = true;
}
function close_view(view) {
    if (view.closed) return;
    view.closed = true; views.delete(view.id); retired.add(view.id);
    native({ command: 'view', stream_id: view.id, attached: false });
}
function native_call(operation, payload, stream_id) {
    if (commands.size >= 32 || disposed) return Promise.resolve(unavailable('claude_native_operation_capacity'));
    const id = randomBytes(16).toString('hex');
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            commands.delete(id); resolve(uncertain('claude_native_dispatch_uncertain'));
            // A timeout cannot grant terminal fallback after a rich answer was
            // handed to the native module. Only that module knows its callback.
        }, 60000);
        commands.set(id, { resolve, timer });
        try { native({ command: operation, id, stream_id, payload }); }
        catch { commands.delete(id); clearTimeout(timer); resolve(uncertain('claude_native_dispatch_uncertain')); }
    });
}

function native_input(view, payload) {
    if (submissions.size >= 32 || view.closed || disposed) return Promise.resolve(unavailable('claude_native_operation_capacity'));
    // The existing dependent Mod owns the final prompt.submit guard. A direct
    // submit from that guard's own module would skip it and could enter a newly
    // selected implicit-current session between the precheck and admission.
    const id = randomBytes(16).toString('hex');
    const request = { id, operation: 'chat-submit', expires_at_ms: Date.now() + 20000,
        payload: { session: { provider_session_id: binding.provider_session_id },
            correlation: { transition_nonce: binding.transition_nonce }, stream_id: view.id,
            message_id: hash(view.id + '\0' + payload.operation_id).slice(0, 32),
            text: payload.inputs.map(item => item.text).join('\n') } };
    const request_file = path.join(directory, id + '.request'), response_file = path.join(directory, id + '.response');
    const temporary = path.join(directory, id + '.writing');
    return new Promise(resolve => {
        let done = false, written = false, watcher, timer;
        const finish = result => {
            if (done) return; done = true; clearTimeout(timer); watcher?.close(); submissions.delete(stop);
            try { fs.unlinkSync(response_file); } catch {}
            try { fs.unlinkSync(temporary); } catch {}
            resolve(result);
        };
        const scan = () => {
            try {
                const status = fs.lstatSync(response_file);
                if (!status.isFile() || status.size > 65536) throw new Error('native_receipt_invalid');
                const result = JSON.parse(fs.readFileSync(response_file, 'utf8'));
                if (!object(result) || !['accepted', 'rejected', 'unavailable', 'uncertain'].includes(result.disposition))
                    finish(uncertain('claude_native_prompt_receipt_unknown'));
                else finish(result.disposition === 'accepted' ? { ...result, data: {} } : result);
            } catch (error) { if (error.code !== 'ENOENT') finish(uncertain('claude_native_dispatch_uncertain')); }
        };
        const stop = () => {
            scan(); if (done) return;
            // Unlink racing the native claimant is atomic: removing a still
            // unclaimed request proves no dispatcher owns it. Once renamed,
            // loss is uncertain and must not retry or remove its native guard.
            try { fs.unlinkSync(request_file); finish(unavailable('claude_dispatch_not_ready')); }
            catch { finish(written ? uncertain('claude_native_dispatch_uncertain') : unavailable('claude_native_input_unavailable')); }
        };
        submissions.add(stop);
        try {
            watcher = fs.watch(directory, scan); watcher.on('error', stop);
            timer = setTimeout(stop, 23000);
            fs.writeFileSync(temporary, JSON.stringify(request), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temporary, request_file); written = true;
            scan();
        } catch { stop(); }
    });
}
function authenticated(request) {
    return object(request) && request.version === 2 && request.instance_id === instance_id &&
        typeof request.token === 'string' && /^[a-f0-9]{64}$/.test(request.token) &&
        timingSafeEqual(Buffer.from(request.token), Buffer.from(token)) && identity(request.provider_session_id) &&
        nonce(request.transition_nonce) && object(request.payload);
}
const authority = request => request.instance_id + '\0' + request.provider_session_id + '\0' + request.transition_nonce;
async function dispatch(request, socket, clear_deadline) {
    if (!authenticated(request)) { socket.destroy(); return; }
    const payload = request.payload;
    if (request.operation === 'chat-list') {
        write(socket, { result: available ? { available: true, candidates: [{ id: binding.provider_session_id, title: '' }], more: false, cursor: '' }
            : { available: false, reason: 'claude_native_history_unavailable' } }); socket.end(); return;
    }
    if (!nonce(payload.stream_id)) { socket.destroy(); return; }
    if (request.operation === 'chat-open') {
        if (!available || payload.conversation_id !== binding.provider_session_id || views.has(payload.stream_id) ||
            retired.has(payload.stream_id) || views.size >= 128 || views.size + retired.size >= 4096) {
            write(socket, { result: { available: false, reason: 'claude_native_selection_unavailable' } }); socket.end(); return;
        }
        const view = { id: payload.stream_id, socket, authority: authority(request), sequence: 0, receipts: new Map(),
            records: new Map(), order: [], requests: new Map(), resources: new Set(), pending: 0, closed: false, reset: true };
        views.set(view.id, view); socket.on('drain', publish_all); socket.once('close', () => { try { close_view(view); } catch { shutdown('claude_native_pipe_unavailable'); } });
        clear_deadline();
        write(socket, { result: { available: true, stream_id: view.id, conversation_id: binding.provider_session_id,
            title: '', features, input_available, ...(!input_available ? { input_reason } : {}) } });
        native({ command: 'view', stream_id: view.id, attached: true }); publish_all(); return;
    }
    const view = views.get(payload.stream_id);
    if (!view || view.closed || view.authority !== authority(request)) {
        write(socket, { result: request.operation === 'chat-resource' ? { available: false, reason: 'claude_native_chat_closed' }
            : unavailable('claude_native_chat_closed') }); socket.end(); return;
    }
    if (request.operation === 'chat-resource') {
        const held = resources.get(payload.resource_id);
        if (!held || !view.resources.has(payload.resource_id) || held.reference.version !== payload.version ||
            !Number.isSafeInteger(payload.offset) || payload.offset < 0 || payload.offset > held.value.length ||
            !Number.isSafeInteger(payload.max_bytes) || payload.max_bytes < 1 || payload.max_bytes > 32768)
            write(socket, { result: { available: false, reason: 'claude_native_resource_unavailable' } });
        else {
            const end = Math.min(payload.offset + payload.max_bytes, held.value.length);
            write(socket, { result: { available: true, resource: held.reference, offset: payload.offset,
                bytes_base64: held.value.subarray(payload.offset, end).toString('base64'), eof: end === held.value.length } });
        }
        socket.end(); return;
    }
    if (!['chat-submit', 'chat-respond', 'chat-app-action'].includes(request.operation) || !nonce(payload.operation_id)) { socket.destroy(); return; }
    const digest = hash(JSON.stringify([request.operation, payload])), previous = view.receipts.get(payload.operation_id);
    if (previous) { write(socket, { result: previous.digest === digest ? previous.result : rejected('claude_native_operation_conflict') }); socket.end(); return; }
    if (view.receipts.size >= 1024 || view.pending >= 32) {
        write(socket, { result: unavailable('claude_native_operation_capacity') }); socket.end(); return;
    }
    const entry = { digest, result: uncertain('claude_native_operation_in_flight') };
    view.receipts.set(payload.operation_id, entry); ++view.pending;
    try {
        if (request.operation === 'chat-app-action') entry.result = unavailable('claude_mod_has_no_bound_mcp_app_route');
        else if (request.operation === 'chat-submit') {
            if (!Array.isArray(payload.inputs) || !payload.inputs.length || payload.inputs.some(item => item.kind !== 'text' ||
                typeof item.text !== 'string' || item.text.includes('\0')) || bytes(payload.inputs) > 131072)
                entry.result = rejected('claude_native_input_invalid');
            else entry.result = await native_input(view, payload);
        } else {
            const held = permissions.get(payload.request_id), presented = view.requests.get(payload.request_id);
            const decision = payload.kind === 'cancel' ? 'deny' : payload.response?.decision;
            if (!held || held.claimed || !presented || presented.revision !== payload.revision || held.revision !== payload.revision)
                entry.result = rejected('claude_native_request_resolved');
            else if (!['allow', 'deny'].includes(decision)) entry.result = rejected('claude_native_approval_invalid');
            else if (commands.size >= 32) entry.result = unavailable('claude_native_operation_capacity');
            else {
                held.claimed = true; publish_all();
                entry.result = await native_call('respond', { request_id: held.id, decision }, view.id);
            }
        }
    } catch { entry.result = uncertain('claude_native_dispatch_uncertain'); }
    finally { --view.pending; }
    write(socket, { result: entry.result }); socket.end();
}
async function initialize(value) {
    if (binding || !identity(value.provider_session_id) || !nonce(value.transition_nonce)) throw new Error('claude_native_binding_invalid');
    binding = { provider_session_id: value.provider_session_id, transition_nonce: value.transition_nonce };
    server = createServer(socket => {
        if (disposed || sockets.size >= 256) { socket.destroy(); return; }
        sockets.add(socket); socket.on('error', () => {});
        let buffer = '', completed = false; const decoder = new StringDecoder('utf8');
        const timer = setTimeout(() => socket.destroy(), 65000);
        const clear_deadline = () => clearTimeout(timer);
        socket.once('close', () => { clear_deadline(); sockets.delete(socket); });
        socket.on('data', chunk => {
            if (completed) { socket.destroy(); return; }
            buffer += decoder.write(chunk);
            if (Buffer.byteLength(buffer) > 524288) { socket.destroy(); return; }
            const at = buffer.indexOf('\n'); if (at < 0) return;
            completed = true;
            try {
                if (buffer.slice(at + 1).trim()) throw new Error('trailing_frame');
                void dispatch(JSON.parse(buffer.slice(0, at)), socket, clear_deadline).catch(() => socket.destroy());
            } catch { socket.destroy(); }
        });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
}
// Takes one event in. The views learn of all that have come together.
async function receive(value) {
    if (!object(value) || typeof value.kind !== 'string') throw new Error('claude_native_frame_invalid');
    if (value.kind === 'init') { await initialize(value); return; }
    if (!binding) throw new Error('claude_native_uninitialized');
    if (value.kind === 'reply') {
        const pending = commands.get(value.id); if (!pending) return;
        if (!object(value.result) || !['accepted', 'rejected', 'unavailable', 'uncertain'].includes(value.result.disposition))
            throw new Error('claude_native_receipt_invalid');
        commands.delete(value.id); clearTimeout(pending.timer); pending.resolve(value.result); return;
    }
    if (value.kind === 'snapshot') {
        if (!Array.isArray(value.rows) || value.rows.length > 4096 || bytes(value.rows) > max_state) throw new Error('claude_native_history_capacity');
        reset_projection();
        for (const [index, message] of value.rows.entries()) {
            if (!object(message) || !Array.isArray(message.content)) throw new Error('claude_native_history_invalid');
            const id = 'history:' + generation + ':' + index; rows.set(id, { id, message, state: 'completed' });
        }
        available = changed = true;
        // Publish the endpoint only after an intact native snapshot validates.
        // Listing never races an advertised but uninitialized conversation.
        if (!registered && !disposed) {
            const temporary = path.join(directory, instance_id + '.chat-registration');
            fs.writeFileSync(temporary, JSON.stringify({ version: 1, port: server.address().port, token, instance_id }), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temporary, registration_file); registered = true;
            native({ command: 'ready' });
        }
        return;
    }
    if (value.kind === 'invalidate') {
        available = false; changed = true; reset_projection(); return;
    }
    if (value.kind === 'state') {
        input_available = value.input_available === true; input_reason = value.input_reason ?? ''; changed = true; return;
    }
    if (value.kind === 'permission') {
        if (!identity(value.id) || permissions.size >= 128) throw new Error('claude_native_request_capacity');
        permissions.set(value.id, { ...value, revision: ++request_revision, claimed: false }); changed = true; return;
    }
    if (value.kind === 'retire') { permissions.delete(value.id); changed = true; return; }
    if (!available) return;
    if (value.kind === 'append') {
        if (!identity(value.uuid) || !object(value.message) || !Array.isArray(value.message.content)) throw new Error('claude_native_message_invalid');
        if (value.stream_id) rows.delete(value.stream_id);
        rows.set(value.uuid, { id: value.uuid, message: value.message, turn_id: value.turn_id ?? '', state: 'completed' });
    } else if (value.kind === 'chunk') {
        if (!identity(value.stream_id) || !identity(value.turn_id) || !object(value.chunk)) throw new Error('claude_native_chunk_invalid');
        const chunk = value.chunk;
        if (chunk.kind === 'engine') return;
        let row = rows.get(value.stream_id);
        if (!row) { row = { id: value.stream_id, turn_id: value.turn_id, message: { role: 'assistant', content: [] }, state: 'in_progress' }; rows.set(row.id, row); }
        if (chunk.kind === 'stop') row.state = 'completed';
        else {
            if (!Number.isSafeInteger(chunk.index) || chunk.index < 0 || chunk.index > 4095) throw new Error('claude_native_chunk_index_invalid');
            while (row.message.content.length <= chunk.index) row.message.content.push({ type: 'text', text: '' });
            let item = row.message.content[chunk.index];
            if (chunk.kind === 'text') { if (item.type !== 'text') item = row.message.content[chunk.index] = { type: 'text', text: '' }; item.text += chunk.text; }
            else if (chunk.kind === 'thinking') { if (item.type !== 'thinking') item = row.message.content[chunk.index] = { type: 'thinking', thinking: '' }; item.thinking += chunk.text; }
            else if (chunk.kind === 'tool') row.message.content[chunk.index] = { type: 'tool_use', id: chunk.id, name: chunk.name, input_json_partial: '' };
            else if (chunk.kind === 'input' && item.type === 'tool_use') item.input_json_partial += chunk.json;
            else throw new Error('claude_native_chunk_without_start');
        }
    } else if (value.kind === 'step-end') {
        const row = rows.get(value.stream_id); if (row) row.state = value.failed ? 'failed' : 'completed';
    } else throw new Error('claude_native_event_unknown');
    changed = grown = true;
}
function unregister() {
    try { if (JSON.parse(fs.readFileSync(registration_file, 'utf8')).instance_id === instance_id) fs.unlinkSync(registration_file); }
    catch { /* A successor owns its own registration. */ }
}
function shutdown(reason) {
    if (disposed) return; disposed = true; available = false;
    for (const view of views.values()) write(view.socket, { sequence: ++view.sequence, changes: [], unavailable: reason });
    for (const pending of commands.values()) { clearTimeout(pending.timer); pending.resolve(uncertain('claude_native_dispatch_uncertain')); }
    commands.clear(); unregister();
    for (const stop of [...submissions]) stop();
    for (const socket of sockets) socket.destroy();
    server?.close(); process.stdin.destroy();
}
process.on('exit', unregister);
process.on('SIGTERM', () => shutdown('claude_native_runtime_closed'));
process.stdout.on('error', () => shutdown('claude_native_pipe_unavailable'));
(async () => {
    const decoder = new StringDecoder('utf8'); let buffer = '';
    try {
        ({ native_chat_record_changes } = await import('./session_chat_native_endpoint.mjs'));
        for await (const chunk of process.stdin) {
            buffer += decoder.write(chunk);
            if (Buffer.byteLength(buffer) > max_frame) throw new Error('claude_native_frame_capacity');
            for (;;) {
                const at = buffer.indexOf('\n'); if (at < 0) break;
                const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
                await receive(JSON.parse(line));
                if (disposed) return;
            }
            if (changed) publish_all();
        }
        shutdown('claude_native_runtime_closed');
    } catch (error) { shutdown(error.message || 'claude_native_source_unavailable'); }
})();
