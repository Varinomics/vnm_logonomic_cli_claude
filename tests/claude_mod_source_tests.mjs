// This repository's own spelling rule for $ in a hooks module: every $ is called
// on the spot as $.noun.event(...), reads $.plugin.root or $.plugin.name, or is
// the first argument of a plain function call, all on one line. The rule is
// stricter than Claude Code, which also takes $ as a later argument or a call
// split over two lines. Claude does refuse a whole module that stores $ or reads
// one of its members without a call, and the other Node fixtures, which pass a
// plain object as $, accept both. The rule makes these visible on hosts without
// Claude. Whether Claude loads the module only claude_native_mod_tests can show.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function refused_uses(source) {
    const refused = [];
    source.split(/\r?\n/).forEach((line, index) => {
        const code = line.replace(/(^|\s)\/\/.*$/, '');
        // ${ opens a template expression and $/ ends a regular expression.
        for (const { index: at } of code.matchAll(/(?<![\w$])\$(?![\w${/])/g)) {
            const before = code.slice(0, at).trimEnd();
            const after  = code.slice(at + 1);
            const called = !before.endsWith('.') && /^\.(\w+\.\w+\(|plugin\.(root|name)\b)/.test(after);
            const passed = /(^|[^.\w])\w*\($/.test(before) && /^\s*[,)]/.test(after);
            if (!called && !passed) refused.push(`${index + 1}: ${line.trim()}`);
        }
    });
    return refused;
}

// Spellings Claude refuses, so the check is known to see them.
for (const line of [
    "['open', 'send'].every(name => typeof $.process[name] === 'function')",
    "typeof $.session.messages !== 'function'",
    'const chat = { $, closed: false };',
    'await chat.$.process.send({ token: chat.token, text });',
    'const all = [].concat($);',
]) assert.equal(refused_uses(line).length, 1, line);

const paths = process.argv.slice(2);
assert(paths.length, 'hooks module paths are required');
for (const path of paths) assert.deepEqual(refused_uses(await readFile(path, 'utf8')), [], path);
