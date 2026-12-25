// Production Mods module + production held helper. The public native calls are
// deterministic stand-ins; this fixture does not claim stock Claude execution.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';

const source = await readFile(process.argv[2], 'utf8');
const helper = resolve(process.argv[3]);
const wake_main = createRequire(import.meta.url)(join(dirname(helper), 'logonomic-wake.cjs')).main;
const dispatcher_root = join(dirname(dirname(dirname(helper))), 'claude-wake-dispatch');
const dispatcher_source = await readFile(join(dispatcher_root, 'hooks/submit.js'), 'utf8');
const root = await mkdtemp(join(tmpdir(), 'claude-native-mod-'));
const identity = 'native-root', transition_nonce = 'b'.repeat(32);
const id = number => number.toString(16).padStart(32, '0');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function bounded(promise, message) {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 3000); })]); }
    finally { clearTimeout(timer); }
}
class Pieces {
    values = []; readers = [];
    put(value) { const reader = this.readers.shift(); if (reader) reader(value); else this.values.push(value); }
    read() { return this.values.length ? Promise.resolve(this.values.shift()) : new Promise(done => this.readers.push(done)); }
}
async function open(binding, operation, payload) {
    const socket = connect(binding.port, '127.0.0.1'); socket.on('error', () => {});
    const reader = createInterface({ input: socket, crlfDelay: Infinity }), lines = reader[Symbol.asyncIterator]();
    await bounded(once(socket, 'connect'), 'helper did not connect');
    socket.write(JSON.stringify({ ...binding, version: 2, provider_session_id: identity, transition_nonce, operation, payload }) + '\n');
    return { socket,
        async next() { const line = await bounded(lines.next(), 'native event did not arrive'); assert.equal(line.done, false); return JSON.parse(line.value); },
        async close() { if (socket.closed) return; const closed = once(socket, 'close'); socket.end(); await bounded(closed, 'native view did not close'); reader.close(); },
    };
}
async function send(binding, operation, payload) {
    const request = await open(binding, operation, payload);
    try { return (await request.next()).result; } finally { await request.close(); }
}
function projection(connection) {
    const records = new Map(), requests = new Map(), resources = new Map(); let sequence = 0;
    return { records, requests, resources,
        async until(condition, events = 40) {
            for (let count = 0; count < events; ++count) {
                const event = await connection.next(); assert.equal(event.sequence, ++sequence);
                if (event.reset) { records.clear(); requests.clear(); resources.clear(); }
                for (const resource of event.resources ?? []) resources.set(resource.id, resource);
                for (const change of event.changes) {
                    if (change.kind === 'upsert') records.set(change.record.id, change.record);
                    if (change.kind === 'append_text') { records.get(change.id).text += change.text; records.get(change.id).revision = change.revision; }
                    if (change.kind === 'remove') records.delete(change.id);
                    if (change.kind === 'request_upsert') requests.set(change.request.id, change.request);
                    if (change.kind === 'request_remove') requests.delete(change.id);
                }
                if (condition({ records, requests, resources, event })) return event;
            }
            assert.fail('native condition exceeded its finite event budget');
        },
    };
}

const handlers = new Map(), scheduled = [], timers = [], native_calls = [], children = [], states = new Map();
const ready = deferred(), dispatch_ready = deferred(), views_changed = new Pieces();
let live_id = identity, draft = '', read_count = 0, snapshot_race, fail_prompt = false, late_draft = false, late_switch = false, pending_prompt, hold_pipe, hold_replies;
let passing = 0; // so many writes still go through before hold_pipe holds one
let messages = [{ role: 'user', content: [{ type: 'text', text: 'Original user' }] },
    { role: 'assistant', content: [{ type: 'text', text: '**Native** Markdown Å 概要' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
        { type: 'tool_use', id: 'tool_original', name: 'Native', input: { count: 2, checked: true } }] }];
let child, child_token, pieces, wake_task, dispatch_task;
const module = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
module.register((name, handler) => {
    assert(!handlers.has(name), 'one native hook must retain its existing event owner');
    const entry = { handler }; handlers.set(name, entry); return { catch: catcher => { entry.catcher = catcher; } };
});
const dispatcher_handlers = new Map();
const dispatcher = await import('data:text/javascript;base64,' + Buffer.from(dispatcher_source).toString('base64'));
dispatcher.register((name, handler) => dispatcher_handlers.set(name, handler));
async function emit(name, event, next = async value => value) {
    const entry = handlers.get(name) ?? handlers.get(name.replace(/\..*/, '.*'));
    assert(entry, 'production native hook is missing: ' + name);
    let result;
    const forward = value => {
        if (forward.called) return result;
        forward.called = true; result = next(value); return result;
    };
    Object.assign(forward, { called: false, event: name, signal: next.signal, budget: next.budget });
    try { return await entry.handler($, event, forward); }
    catch (error) { if (!entry.catcher) throw error; return entry.catcher($, event, forward); }
}
const $ = {
    env: { get: async name => name === 'VNM_CLAUDE_WAKE_DIRECTORY' ? root : undefined },
    plugin: { root: dirname(dirname(helper)) },
    state: {
        get: async reference => states.get(reference.key) ?? { version: 0 },
        set: async (reference, value, options) => {
            const previous = states.get(reference.key) ?? { version: 0 };
            if (options?.ifVersion !== undefined && options.ifVersion !== previous.version) return { isSet: false, version: previous.version };
            const next = { value, version: previous.version + 1 }; states.set(reference.key, next); return { isSet: true, version: next.version };
        },
    },
    clock: {
        now: async () => Date.now(),
        after(ms, callback) {
            const timer = { ms, cancelled: false, cancel() { this.cancelled = true; }, callback }; timers.push(timer);
            if (!ms) scheduled.push(() => timer.cancelled ? undefined : callback());
            return timer;
        },
    },
    session: {
        id: async () => live_id,
        messages: async () => { ++read_count; if (snapshot_race) { const race = snapshot_race; snapshot_race = undefined; await race(); } return structuredClone(messages); },
        usage: async () => ({ context: { tokens: 10, window: 100 } }),
    },
    settings: { read: async () => { throw new Error('human chat must not read mailbox admission policy'); } },
    prompt: {
        read: async () => ({ text: draft }),
        submit: async () => { throw new Error('the admission owner must not skip its own native guard'); },
    },
    process: {
        run: async (argv, options) => {
            if (argv[1].endsWith('logonomic-wake.cjs')) {
                try {
                    const result = await wake_main(argv.slice(2), options?.stdin ?? '');
                    if (argv[2] === 'ready') dispatch_ready.resolve();
                    return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
                } catch { return { exitCode: 1, stdout: '', stderr: '' }; }
            }
            return { exitCode: 0, stdout: '{}', stderr: '' };
        },
        open: async ({ argv }) => {
            const [program, script, ...args] = argv;
            assert.deepEqual([program, script.replaceAll('/', sep), ...args], ['node', helper, root]);
            child = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'pipe'] }); children.push(child);
            pieces = new Pieces(); child_token = { child: children.length };
            let observed = ''; const decoder = new StringDecoder('utf8');
            child.stdout.on('data', bytes => {
                const text = decoder.write(bytes); pieces.put({ stream: 'stdout', text }); observed += text;
                for (;;) {
                    const at = observed.indexOf('\n'); if (at < 0) break;
                    const command = JSON.parse(observed.slice(0, at)); observed = observed.slice(at + 1);
                    if (command.command === 'ready') ready.resolve();
                }
            });
            child.stderr.on('data', bytes => pieces.put({ stream: 'stderr', text: bytes.toString('utf8') }));
            child.on('exit', (code, signal) => pieces.put({ exit: { code, signal } }));
            await once(child, 'spawn'); return { token: child_token, pid: child.pid };
        },
        send: async ({ token, text }) => {
            assert.equal(token, child_token);
            if (--passing < 0) await hold_pipe?.promise;
            if (hold_replies && text.startsWith('{"kind":"reply"')) { hold_replies.entered.resolve(); await hold_replies.release.promise; }
            await new Promise((done, reject) => child.stdin.write(text, error => error ? reject(error) : done()));
        },
        read: async ({ token }) => {
            assert.equal(token, child_token); const piece = await pieces.read();
            // Observe public read completion, then let its awaiting native loop
            // handle the command before the fixture raises another native event.
            if (piece.stream === 'stdout' && piece.text.includes('"command":"view"'))
                setImmediate(() => views_changed.put(true));
            return piece;
        },
        close: async ({ token }) => { assert.equal(token, child_token); if (child.exitCode === null && child.signalCode === null) child.kill(); },
    },
};
const dispatch_api = { ...$, plugin: { root: dispatcher_root }, prompt: { submit: async request => {
    if (late_draft) draft = 'draft entered before native admission';
    if (late_switch) live_id = 'replaced-before-native-admission';
    const origin = { kind: 'plugin', name: 'logonomic-wake-dispatch', ...(request.asUser ? { asUser: true } : {}) };
    return emit('prompt.submit', { text: request.text, origin }, async event => {
        native_calls.push(request);
        if (pending_prompt) { pending_prompt.entered.resolve(); await pending_prompt.release.promise; }
        if (fail_prompt) throw new Error('native acceptance lost');
        return { text: event.text, origin: event.origin };
    });
} } };

let watch;
try {
    await writeFile(join(root, 'registration.json'), JSON.stringify({ provider_session_id: identity, transition_nonce }), { mode: 0o600 });
    await emit('session.start', { isInteractive: true });
    await dispatcher_handlers.get('session.start')(dispatch_api, { isInteractive: true }, async value => value);
    assert.equal(scheduled.length, 2, 'the existing native admission/dispatcher pair owns startup');
    wake_task = scheduled.shift()();
    dispatch_task = scheduled.shift()();
    await bounded(ready.promise, 'native snapshot did not publish its registration');
    await bounded(dispatch_ready.promise, 'native dependent dispatcher did not become ready');
    assert.equal(children.length, 1, 'one persistent helper owns the activation');
    const binding = JSON.parse(await readFile(join(root, 'native-chat.json'), 'utf8'));
    watch = await open(binding, 'chat-open', { stream_id: id(1), conversation_id: identity });
    assert.equal((await watch.next()).result.conversation_id, identity);
    const view = projection(watch);
    await view.until(({ records }) => records.size === 4);
    await bounded(views_changed.read(), 'native module did not receive attachment');
    const original_image = [...view.records.values()].find(record => record.kind === 'image').resource;
    const media = await send(binding, 'chat-resource', { stream_id: id(1), resource_id: original_image.id, version: original_image.version, offset: 0, max_bytes: 3 });
    assert.equal(media.bytes_base64, 'AQID');
    assert.equal(read_count, 1);

    const input = { stream_id: id(1), operation_id: id(2), inputs: [{ kind: 'text', text: 'Keep **human** JSON {"count":2}' }] };
    assert.equal((await send(binding, 'chat-submit', input)).disposition, 'accepted');
    assert.deepEqual(native_calls[0], { text: input.inputs[0].text, asUser: true, wait: false });
    assert.equal((await send(binding, 'chat-submit', input)).disposition, 'accepted'); assert.equal(native_calls.length, 1);
    draft = 'unfinished native draft';
    assert.equal((await send(binding, 'chat-submit', { ...input, operation_id: id(3) })).disposition, 'rejected');
    assert.equal(draft, 'unfinished native draft'); assert.equal(native_calls.length, 1); draft = '';
    late_draft = true;
    assert.equal((await send(binding, 'chat-submit', { ...input, operation_id: id(30) })).disposition, 'rejected');
    assert.equal(draft, 'draft entered before native admission'); assert.equal(native_calls.length, 1);
    late_draft = false; draft = '';
    late_switch = true;
    assert.equal((await send(binding, 'chat-submit', { ...input, operation_id: id(31) })).disposition, 'rejected');
    assert.equal(native_calls.length, 1, 'a switch at final native admission cannot retarget the original chat');
    late_switch = false; live_id = identity;
    fail_prompt = true;
    const lost = { ...input, operation_id: id(4) };
    assert.equal((await send(binding, 'chat-submit', lost)).disposition, 'uncertain');
    assert.equal((await send(binding, 'chat-submit', lost)).disposition, 'uncertain'); assert.equal(native_calls.length, 2); fail_prompt = false;
    assert(!(await readdir(root)).some(name => name.endsWith('.receipt')),
        'retired rich operations use the held-view ledger without persistent mailbox receipts');

    await emit('turn.start', { turnId: 'native-turn' });
    const chunks = [{ kind: 'engine', ref: 47 }, { kind: 'thinking', index: 0, text: 'Reasoning' },
        { kind: 'text', index: 1, text: '```mermaid\ngraph TD\n' }, { kind: 'text', index: 1, text: '  A --> B\n```' },
        { kind: 'tool', index: 2, id: 'native-tool', name: 'Read' }, { kind: 'input', index: 2, json: '{"count":2}' },
        { kind: 'stop', stopReason: 'tool_use', usage: null }];
    const native_result = { turnId: 'native-turn', index: 0, answer: 'native', toolUses: [], stopReason: 'tool_use', usage: null };
    const next_step = async function* () { for (const chunk of chunks) yield chunk; return native_result; };
    next_step.signal = new AbortController().signal;
    const generator = handlers.get('turn.step').handler($, { turnId: 'native-turn', index: 0 }, next_step);
    for (const chunk of chunks) assert.equal((await generator.next()).value, chunk, 'native chunk identity/order must be unchanged');
    assert.equal((await generator.next()).value, native_result);
    await view.until(({ records }) => [...records.values()].some(record => record.text.includes('A --> B')));
    assert.equal(children.length, 1, 'stream chunks cannot spawn per-token children');
    const stored = { uuid: 'native-row', message: { type: 'assistant', role: 'assistant', content: [
        { type: 'text', text: 'Authoritative committed **rewrite**' }, { type: 'tool_use', id: 'native-tool', name: 'Read', input: { count: 2, checked: false } },
    ] } };
    assert.equal(await emit('session.append', { door: 'response', uuid: 'native-row', message: stored.message }, async () => stored), stored);
    await view.until(({ records }) => [...records.values()].some(record => record.message_id === 'native-row'));
    assert(![...view.records.values()].some(record => record.message_id.startsWith('step:')), 'commit replaces its provisional stream');

    // However many pieces an answer has, and however large the arguments of a
    // call grow, the view stays. The whole of them comes with the message.
    const commit = async (uuid, content) => {
        const row = { uuid, message: { type: 'assistant', role: 'assistant', content } };
        await emit('session.append', { door: 'response', ...row }, async () => row);
    };
    const stream = async (index, sent) => {
        const next = async function* () { yield* sent; return { ...native_result, index }; };
        next.signal = next_step.signal;
        const step = handlers.get('turn.step').handler($, { turnId: 'native-turn', index }, next);
        while (!(await step.next()).done) { }
    };
    const long_input = { text: 'Change the oil. '.repeat(3000) };
    const long_call = [{ kind: 'tool', index: 1, id: 'long-tool', name: 'Write' },
        ...JSON.stringify(long_input).match(/.{1,24}/g).map(json => ({ kind: 'input', index: 1, json }))];
    const resources = view.resources.size;
    for (const [index, held] of [true, false].entries()) {
        hold_pipe = held ? deferred() : undefined;
        // The engine commits the text while the arguments of the call still come.
        await stream(1 + index, async function* () {
            yield { kind: 'text', index: 0, text: 'Before the long call.' };
            await commit('text-' + index, [{ type: 'text', text: 'Before the long call.' }]);
            yield* long_call;
        }());
        hold_pipe?.resolve(); hold_pipe = undefined;
        const uuid = 'long-' + index;
        await commit(uuid, [{ type: 'tool_use', id: 'long-tool', name: 'Write', input: long_input }]);
        await view.until(({ records }) => {
            assert([...records.values()].every(record => record.kind !== 'markdown' || record.text), 'a committed text leaves no empty one');
            return [...records.values()].some(record => record.message_id === uuid);
        }, long_call.length);
        const call = [...view.records.values()].find(record => record.message_id === uuid);
        assert.equal(view.resources.get(call.data_resource.id).byte_length, JSON.stringify({ input: long_input }).length);
    }
    // The whole of the arguments that have arrived is there when the answer breaks off.
    const partial = JSON.stringify({ text: `${'a'.repeat(18421)} and the end` });
    const whole = createHash('sha256').update('application/json')
        .update(JSON.stringify({ input: {}, input_json_partial: partial })).digest('hex');
    const sizes = [16, 9216, 32768];
    const breaks_off = async (index, id, size, run) => {
        const pieces = partial.match(new RegExp(`.{1,${size}}`, 'g'));
        await run(index, [{ kind: 'tool', index: 0, id, name: 'Write' }, ...pieces.map(json => ({ kind: 'input', index: 0, json }))]);
        const call = records => [...records.values()].find(record => record.tool_call_id === id);
        await view.until(({ records }) => call(records)?.state === 'failed', pieces.length + 40);
        assert.equal(call(view.records).data_resource.version, whole, 'an answer that breaks off keeps the arguments that have arrived');
    };
    for (const [index, size] of sizes.entries())
        await breaks_off(10 + index, 'broken-tool-' + index, size, async (step, sent) => {
            const broken = new Error('the answer broke off');
            await assert.rejects(stream(step, async function* () { yield* sent; throw broken; }()), broken);
        });
    // The same when the engine leaves the answer and its source fails to clean up.
    await breaks_off(20, 'left-tool', 18000, async (step, sent) => {
        const broken = new Error('the source did not clean up');
        const next = async function* () { try { yield* sent; } finally { throw broken; } };
        next.signal = next_step.signal;
        const left = handlers.get('turn.step').handler($, { turnId: 'native-turn', index: step }, next);
        for (const piece of sent) assert.equal((await left.next()).value, piece);
        await assert.rejects(left.return(), broken);
    });
    // Each of the two long calls was shown when it passed 16 KiB and at each doubling, and both
    // when they were finished. Each broken one was shown once, one of them twice, and all in full.
    const states = 1 + Math.floor(Math.log2(JSON.stringify(long_input).length / 16384));
    assert(view.resources.size - resources <= 2 * states + 1 + sizes.length + 2, 'the pieces of a call must not use up the resources of the conversation');

    // A view that reads slowly gets the text in fewer and larger changes.
    const slow = await open(binding, 'chat-open', { stream_id: id(40), conversation_id: identity }); await slow.next();
    await bounded(views_changed.read(), 'the slow view did not attach');
    slow.socket.pause();
    const part = 'x'.repeat(65536), parts = 40;
    await stream(3, Array.from({ length: parts }, () => ({ kind: 'text', index: 0, text: part })));
    await view.until(({ records }) => [...records.values()].some(record => record.text.length === part.length * parts));
    slow.socket.resume();
    await projection(slow).until(({ records }) => [...records.values()].some(record => record.text.length === part.length * parts), parts / 2);
    await slow.close(); await bounded(views_changed.read(), 'the slow view did not detach');
    const ignored = { uuid: 'not-a-row', message: { type: 'user', content: [{ type: 'text', text: 'queue only' }] } };
    await emit('session.append', { door: 'queue', ...ignored }, async () => ignored);
    await emit('turn.complete', { reason: 'answer' });
    assert.equal(read_count, 1, 'ordinary deltas and commits cannot sample history again');

    let fallback = 0;
    const make_permission = (tool_input = { path: '/native' }) => {
        const controller = new AbortController();
        const next = async () => { ++fallback; return { terminal: true }; };
        next.signal = controller.signal; next.budget = { remainingMs: 60000 };
        const result = emit('classic.PermissionRequest', { session_id: identity, tool_name: 'Read', tool_input }, next);
        return { result, controller };
    };
    let asking = make_permission();
    await view.until(({ requests }) => requests.size === 1);
    let pending = [...view.requests.values()][0];
    const response = { stream_id: id(1), operation_id: id(5), request_id: pending.id, revision: pending.revision, kind: 'answer', response: { decision: 'allow' } };
    assert.equal((await send(binding, 'chat-respond', response)).disposition, 'uncertain');
    assert.deepEqual(await asking.result, { decision: { behavior: 'allow' } }); assert.equal(fallback, 0);
    assert.equal((await send(binding, 'chat-respond', response)).disposition, 'uncertain');
    await view.until(({ requests }) => requests.size === 0);

    asking = make_permission(); await view.until(({ requests }) => requests.size === 1); pending = [...view.requests.values()][0];
    asking.controller.abort(); assert.deepEqual(await asking.result, { terminal: true });
    await view.until(({ requests }) => requests.size === 0);
    assert.equal((await send(binding, 'chat-respond', { ...response, operation_id: id(6), request_id: pending.id, revision: pending.revision })).disposition, 'rejected');
    assert.equal(fallback, 1, 'withdrawal before dispatch leaves the native terminal callback available');

    asking = make_permission(); await view.until(({ requests }) => requests.size === 1); pending = [...view.requests.values()][0];
    hold_replies = { entered: deferred(), release: deferred() };
    const answering = send(binding, 'chat-respond', { ...response, operation_id: id(7), request_id: pending.id, revision: pending.revision, response: { decision: 'deny' } });
    assert.deepEqual(await bounded(asking.result, 'native answer was not returned'), { decision: { behavior: 'deny' } });
    await bounded(hold_replies.entered.promise, 'native result did not reach the held pipe');
    await watch.close(); await bounded(views_changed.read(), 'native detach did not arrive');
    hold_replies.release.resolve(); assert.equal((await answering).disposition, 'uncertain'); hold_replies = undefined;
    assert.equal(fallback, 1, 'detach after rich dispatch cannot fall back to the terminal');

    watch = await open(binding, 'chat-open', { stream_id: id(10), conversation_id: identity }); await watch.next();
    let current = projection(watch); await current.until(({ records }) => records.size > 0);
    await bounded(views_changed.read(), 'new native attachment did not arrive');
    asking = make_permission(); await current.until(({ requests }) => requests.size === 1);
    await watch.close(); await bounded(views_changed.read(), 'pre-dispatch detach did not arrive');
    assert.deepEqual(await bounded(asking.result, 'detached optional view held native permission'), { terminal: true }); assert.equal(fallback, 2);

    watch = await open(binding, 'chat-open', { stream_id: id(11), conversation_id: identity }); await watch.next();
    current = projection(watch); await current.until(({ records }) => records.size > 0); await bounded(views_changed.read(), 'native attachment did not arrive');
    const replacement = { role: 'user', content: [{ type: 'text', text: 'Rewound native window' }] };
    messages = [replacement];
    snapshot_race = async () => {
        const appended = { uuid: 'during-snapshot', message: { type: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'One committed row' }] } };
        messages.push(appended.message);
        await emit('session.append', { door: 'response', ...appended }, async () => appended);
    };
    await emit('session.load', { id: identity }, async () => ({ id: identity }));
    await emit('turn.complete', { reason: 'answer' });
    await current.until(({ records, event }) => event.reset && [...records.values()].some(record => record.text === 'One committed row'));
    assert.equal([...current.records.values()].filter(record => record.text === 'One committed row').length, 1,
        'a snapshot race is retried at a native boundary without guessing historical UUIDs');
    assert.equal((await send(binding, 'chat-resource', { stream_id: id(11), resource_id: original_image.id, version: original_image.version, offset: 0, max_bytes: 3 })).available, false);

    // What has been written no longer counts towards the 16 MiB that may wait.
    // A call of 6 MB comes in pieces, with the message and with its question.
    const large_input = { text: 'x'.repeat(6000000) };
    const first_hold = hold_pipe = deferred();
    await emit('turn.start', { turnId: 'native-turn' });
    await stream(30, [{ kind: 'tool', index: 0, id: 'large-tool', name: 'Write' },
        ...JSON.stringify(large_input).match(/.{1,500000}/g).map(json => ({ kind: 'input', index: 0, json }))]);
    hold_pipe = deferred(); passing = 8; first_hold.resolve();
    while (passing >= 0) await new Promise(setImmediate);
    await commit('large-row', [{ type: 'tool_use', id: 'large-tool', name: 'Write', input: large_input }]);
    asking = make_permission(large_input);
    hold_pipe.resolve(); hold_pipe = undefined;
    await current.until(({ records, requests }) => requests.size === 1 &&
        [...records.values()].some(record => record.message_id === 'large-row'));
    asking.controller.abort(); assert.deepEqual(await asking.result, { terminal: true });
    await current.until(({ requests }) => requests.size === 0);

    // A history that fits as it is read in does not end the chat because its rows need more.
    messages = Array.from({ length: 300 }, (_, index) => [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'read-' + index, name: 'Write', input: { file_path: 'report.txt', text: 'a'.repeat(27697) } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-' + index, content: 'OK' }] }]).flat();
    await emit('session.load', { id: identity }, async () => ({ id: identity }));
    await current.until(({ records, event }) => event.reset && records.size === messages.length);
    await emit('turn.start', { turnId: 'native-turn' }); await emit('turn.complete', { reason: 'answer' });
    await current.until(({ event }) => event.state.input_available);

    pending_prompt = { entered: deferred(), release: deferred() };
    const submitted = send(binding, 'chat-submit', { ...input, stream_id: id(11), operation_id: id(12) });
    await bounded(pending_prompt.entered.promise, 'native prompt did not enter');
    await watch.close(); await bounded(views_changed.read(), 'native detach did not arrive');
    pending_prompt.release.resolve(); assert.equal((await submitted).disposition, 'accepted'); pending_prompt = undefined;
    live_id = 'replacement-session';
    const exited = once(child, 'exit');
    await emit('session.load', { id: live_id }, async () => ({ id: live_id }));
    await bounded(exited, 'replaced native activation retained its child');
    assert.equal(children.length, 1);
    console.log('Claude native Mods/helper protocol fixtures passed; stock interactive execution remains separate.');
} finally {
    hold_replies?.release.resolve(); pending_prompt?.release.resolve(); watch?.socket.destroy();
    await emit('session.end', {});
    await dispatcher_handlers.get('session.end')(dispatch_api, {}, async value => value);
    for (const process of children) if (process.exitCode === null && process.signalCode === null) process.kill();
    await wake_main(['close', root], '');
    await Promise.all([wake_task, dispatch_task]);
    await rm(root, { recursive: true, force: true });
}
