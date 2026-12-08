import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(process.argv[2], 'utf8');
const dispatch_source = await readFile(process.argv[3], 'utf8');
let instance = 0;
const cases = [
    { name: 'explicit human input can continue a paused session', disposition: 'accepted' },
    { name: 'native draft is preserved', draft: 'unfinished native text', disposition: 'rejected', reason: 'claude_prompt_draft' },
    { name: 'running native turn is preserved', busy: true, disposition: 'rejected', reason: 'claude_turn_busy' },
    { name: 'draft is checked again at native admission', late_draft: true, disposition: 'rejected', reason: 'claude_native_prompt_declined' },
    { name: 'replaced native activation cannot submit', replaced: true, disposition: 'unavailable', reason: 'claude_native_session_changed' },
    { name: 'lost acceptance does not retry', lost_reply: true, disposition: 'uncertain', reason: 'claude_wake_result_unknown' },
];

for (const item of cases) {
    const handlers = new Map();
    const scheduled = [];
    const binding = { provider_session_id: 'native-root', transition_nonce: 'b'.repeat(32) };
    const request = { id: 'a'.repeat(32), operation: 'chat-submit', expires_at_ms: 10000,
        payload: { session: { provider_session_id: binding.provider_session_id },
            correlation: { transition_nonce: binding.transition_nonce }, message_id: 'c'.repeat(32),
            text: '**Human Markdown**\n\n```text\nÅ 概要\n```' } };
    let identity = binding.provider_session_id;
    let draft = item.draft ?? '';
    let listened = false;
    let native_submissions = 0;
    let attempts = 0;
    let reply;
    const module = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#' + instance++);
    module.register((name, handler) => {
        const entry = { handler };
        handlers.set(name, entry);
        return { catch: handler => { entry.catcher = handler; } };
    });
    const emit = async (name, event, next = async value => value) => {
        const entry = handlers.get(name);
        try { return await entry.handler($, event, next); }
        catch (error) {
            if (!entry.catcher) throw error;
            return entry.catcher($, event, next);
        }
    };
    const $ = {
        session: { id: async () => identity },
        env: { get: async key => key === 'VNM_CLAUDE_WAKE_DIRECTORY' ? '/private/native' : undefined },
        plugin: { root: '/plugin' },
        clock: { now: async () => 1000, after: (_delay, callback) => scheduled.push(callback) },
        // Human input has its own admission policy. Reading mailbox policy is
        // an error here, including when a native session is initially paused.
        settings: { read: async () => { throw new Error('human input read mailbox policy'); } },
        prompt: { read: async () => ({ text: draft }) },
        process: { run: async (argv, options) => {
            const operation = argv[2];
            let result;
            if (operation === 'binding') result = binding;
            else if (operation === 'listen') {
                if (listened) throw new Error('fixture complete');
                listened = true;
                if (item.replaced) identity = 'replacement';
                result = request;
            }
            else if (operation === 'inspect-dispatch') result = { available: true };
            else if (operation === 'reserve') {
                if (item.late_draft) draft = 'new native draft';
                result = { reserved: true };
            }
            else if (operation === 'guard-request') result = request;
            else if (operation === 'submit') {
                ++attempts;
                result = await emit('prompt.submit', { text: request.payload.text,
                    origin: { kind: 'plugin', name: 'logonomic-wake-dispatch' } }, async event => {
                    ++native_submissions;
                    return event;
                });
                if (item.lost_reply) throw new Error('native acceptance reply lost');
            }
            else if (operation === 'reply') {
                reply = JSON.parse(options.stdin);
                result = { completed: true };
            }
            else throw new Error('unexpected bridge operation ' + operation);
            return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
        } },
    };
    await emit('session.start', { isInteractive: true });
    if (item.busy) await emit('turn.start', {});
    assert.equal(scheduled.length, 1);
    await scheduled[0]();
    assert.equal(reply?.disposition, item.disposition, item.name);
    if (item.reason) assert.equal(reply.reason, item.reason, item.name);
    if (item.disposition === 'accepted') assert.equal(reply.receipt, request.payload.message_id);
    assert.equal(native_submissions, item.disposition === 'accepted' || item.lost_reply ? 1 : 0, item.name);
    assert.ok(attempts <= 1, 'a lost native result cannot replay a human prompt');
    assert.equal(draft, item.late_draft ? 'new native draft' : item.draft ?? '', 'native draft bytes are untouched');
}

// The actual dependent dispatcher selects the human text field and calls the
// native prompt API. It never writes keystrokes or reads a mailbox instruction.
{
    const handlers = new Map();
    const scheduled = [];
    const binding = { provider_session_id: 'native-root', transition_nonce: 'b'.repeat(32) };
    const request = { id: 'a'.repeat(32), operation: 'chat-submit', payload: {
        session: { provider_session_id: binding.provider_session_id }, correlation: { transition_nonce: binding.transition_nonce },
        text: 'Keep **exact** human text', instruction: 'Never use this mailbox field' } };
    let received = false;
    const prompts = [];
    const module = await import('data:text/javascript;base64,' + Buffer.from(dispatch_source).toString('base64') + '#' + instance++);
    module.register((name, handler) => handlers.set(name, handler));
    const $ = {
        session: { id: async () => binding.provider_session_id },
        env: { get: async () => '/private/native' },
        plugin: { root: '/dispatcher' },
        clock: { after: (_delay, callback) => scheduled.push(callback) },
        prompt: { submit: async value => { prompts.push(value); return value; } },
        process: { run: async argv => {
            const operation = argv[2];
            let result = { completed: true };
            if (operation === 'binding') result = binding;
            if (operation === 'activate') result = { available: true };
            if (operation === 'receive') {
                if (received) throw new Error('fixture complete');
                received = true;
                result = request;
            }
            return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
        } },
    };
    await handlers.get('session.start')($, { isInteractive: true }, async event => event);
    await scheduled[0]();
    assert.deepEqual(prompts, [{ text: request.payload.text }]);
}
console.log('Claude native chat hook fixtures passed: human admission, draft guard, activation, uncertainty and dispatcher.');
