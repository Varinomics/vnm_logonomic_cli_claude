import { expect, mock, test } from 'claude-code/testing';
import { binding, chunk, expect_work_without_chat, permission, run_step, script_session } from './claude_mod_session';

// These run in Claude's actual Mod engine, which also refuses to load a module
// that uses $ in a way the Node fixtures accept. Claude Code before 2.1.336 has
// no held child and cannot load this file.
const rows = [{ role: 'user', content: [{ type: 'text', text: 'Original user' }] }];

test('held chat child follows the native conversation', async ($, on) => {
    const clock = mock.clock(on, { now: 1000 });
    script_session(on);
    const opened = [], sent = [], readers = [];
    let closed = 0;
    on('session.messages', () => ({ value: rows }));
    on('process.open', ($, event) => { opened.push(event.argv); return { value: { token: 'held-child' } }; });
    on('process.send', ($, event) => { sent.push(JSON.parse(event.text)); return { value: undefined }; });
    on('process.read', () => new Promise(resolve => readers.push(resolve)));
    on('process.close', () => { ++closed; return { value: undefined }; });
    const command = async value => {
        readers.shift()({ value: { stream: 'stdout', text: JSON.stringify(value) + '\n' } });
        await clock.settle();
    };

    await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true });
    await clock.settle();
    expect(opened.length).toBe(1);
    expect(opened[0][1].endsWith('/scripts/logonomic-chat.cjs')).toBe(true);
    expect(opened[0][2]).toBe('/private/wake/test');
    expect(sent.splice(0)).toEqual([{ kind: 'init', ...binding }, { kind: 'snapshot', rows },
        { kind: 'state', input_available: true }]);

    await $.turn.start({ turnId: 'turn' });
    await run_step($);
    await clock.settle();
    expect(sent.splice(0)).toEqual([{ kind: 'state', input_available: false, input_reason: 'claude_turn_busy' },
        { kind: 'chunk', stream_id: 'step:turn:0', turn_id: 'turn', chunk },
        { kind: 'step-end', stream_id: 'step:turn:0', failed: false }]);

    await command({ command: 'view', stream_id: 'c'.repeat(32), attached: true });
    const answer = $.classic.PermissionRequest(permission);
    await clock.settle();
    const [request] = sent.splice(0);
    expect(request).toEqual({ kind: 'permission', id: request.id, tool_name: 'Read', tool_input: { file_path: '/native' } });
    await command({ command: 'respond', id: 'd'.repeat(32), stream_id: 'c'.repeat(32),
        payload: { request_id: request.id, decision: 'allow' } });
    expect(await answer).toEqual({ decision: { behavior: 'allow' } });

    expect(closed).toBe(0);
    await $.session.end({ reason: 'other', sessionId: 'native-session' });
    await clock.settle();
    expect(closed).toBe(1);
});

test('chat alone ends when the conversation cannot be read', async ($, on) => {
    const clock = mock.clock(on, { now: 1000 });
    const reports = script_session(on);
    let closed = 0;
    on('process.open', () => ({ value: { token: 'held-child' } }));
    on('process.send', () => ({ value: undefined }));
    on('process.read', () => new Promise(() => {}));
    on('process.close', () => { ++closed; return { value: undefined }; });
    await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true });
    await clock.settle();
    expect(closed).toBe(1);
    await expect_work_without_chat($, clock, reports);
});
