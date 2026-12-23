import { expect, mock } from 'claude-code/testing';

// The native session both chat test files script: helper, model and native dialog.
// No chat page or account is involved.
export const binding = { provider_session_id: 'native-session', transition_nonce: 'b'.repeat(32) };
export const chunk   = { kind: 'text', index: 0, text: 'Native answer' };

export function script_session(on) {
    const reports = [];
    mock.env(on, { VNM_CLAUDE_WAKE_DIRECTORY: '/private/wake/test' });
    on('session.id', () => ({ value: 'native-session' }));
    on('session.start', () => ({ cwd: '/work' }));
    on('session.end', ($, event) => ({ sessionId: event.sessionId }));
    on('session.usage', () => ({ value: { context: { tokens: 64000, window: 200000 } } }));
    on('turn.start', ($, event) => ({ turnId: event.turnId }));
    on('turn.complete', () => ({ text: 'answer' }));
    on('turn.step', async function* ($, event) {
        yield chunk;
        return { turnId: event.turnId, index: event.index, answer: chunk.text, toolUses: [], stopReason: 'end_turn',
            usage: { model: 'root-served', input_tokens: 1, output_tokens: 1,
                cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    });
    on('classic.PermissionRequest', () => ({ decision: { behavior: 'deny', message: 'native dialog' } }));
    on('process.run', ($, event) => {
        if (event.argv[1].endsWith('/logonomic-hook-relay.cjs')) {
            reports.push(JSON.parse(event.init.stdin));
            return { value: { exitCode: 0, stdout: '', stderr: '' } };
        }
        if (event.argv[2] === 'binding') return { value: { exitCode: 0, stdout: JSON.stringify(binding), stderr: '' } };
        return { deny: 'fixture-listener-stopped' };
    });
    return reports;
}

export async function run_step($) {
    const stream = $.turn.step({ turnId: 'turn', index: 0, messageCount: 1, model: 'launcher-only' });
    for (;;) {
        const piece = await stream.next();
        if (piece.done) return;
        expect(piece.value).toEqual(chunk);
    }
}

export const permission = { session_id: 'native-session', tool_name: 'Read', tool_input: { file_path: '/native' } };

// What the module still does without a chat: context and model reports, and
// permission questions in Claude's own dialog.
export async function expect_work_without_chat($, clock, reports) {
    await $.turn.start({ turnId: 'turn' });
    await run_step($);
    expect(await $.classic.PermissionRequest(permission))
        .toEqual({ decision: { behavior: 'deny', message: 'native dialog' } });
    await $.turn.complete({ answer: 'done', durationMs: 1, turnId: 'turn', isAborted: false, reason: 'answer' });
    await clock.settle();
    expect(reports.map(report => report.hook_event_name).sort()).toEqual(['ModContext', 'ModModel']);
    expect(reports.find(report => report.hook_event_name === 'ModModel').model_state.updates[0].model).toBe('root-served');
    expect(reports.find(report => report.hook_event_name === 'ModContext').context_state)
        .toEqual({ used_tokens: 64000, context_window: 200000 });
}
