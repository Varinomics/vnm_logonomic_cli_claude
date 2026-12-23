import { mock, test } from 'claude-code/testing';
import { expect_work_without_chat, script_session } from './claude_mod_session';

// No process.open is scripted, which is also what Claude Code before 2.1.336
// provides. This file loads there too, and the module has to as well.
test('chat alone is unavailable without a held child', async ($, on) => {
    const clock = mock.clock(on, { now: 1000 });
    const reports = script_session(on);
    await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true });
    await clock.settle();
    await expect_work_without_chat($, clock, reports);
});
