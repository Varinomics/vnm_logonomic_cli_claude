'use strict';

// Provider-private transport. Native submission stays in the loaded Mod; this
// helper never opens a terminal, resumes a session, or speaks native inbox wire.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function read_json(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 524288) throw new Error('invalid_file');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function remove(file) {
    try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function atomic_json(file, value) {
    const temporary = file + '.' + crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
}

function same_binding(left, right) {
    return typeof left?.provider_session_id === 'string' && left.provider_session_id.length > 0 &&
        /^[0-9a-f]{32}$/.test(left.transition_nonce) &&
        left.provider_session_id === right?.provider_session_id && left.transition_nonce === right.transition_nonce;
}

function binding_matches(directory, binding) {
    return same_binding(read_json(path.join(directory, 'registration.json')), binding);
}

function identity_matches(directory, request) {
    return binding_matches(directory, {
        provider_session_id: request.payload.session.provider_session_id,
        transition_nonce: request.payload.correlation.transition_nonce,
    });
}

function claim(directory, suffix, binding) {
    // Retired consumers must stop before inspecting, deleting or claiming any
    // successor files, including a later activation of the same native ID.
    if (!binding_matches(directory, binding)) throw new Error('identity_changed');
    for (const name of fs.readdirSync(directory)) {
        if (!new RegExp('^[0-9a-f]{32}\\.' + suffix + '$').test(name)) continue;
        const pending = path.join(directory, name);
        let request;
        try {
            request = read_json(pending);
            if (request.id + '.' + suffix !== name || !Number.isSafeInteger(request.expires_at_ms) ||
                request.expires_at_ms <= Date.now())
            {
                remove(pending);
                continue;
            }
            if (!same_binding(binding, { provider_session_id: request.payload.session.provider_session_id,
                transition_nonce: request.payload.correlation.transition_nonce })) continue;
            fs.renameSync(pending, path.join(directory, request.id + (suffix === 'submit' ? '.submitted' : '.claimed')));
        }
        catch { continue; }
        return request;
    }
    return null;
}

async function wait_for_directory(directory, deadline) {
    if (fs.existsSync(directory)) return;
    const parent = path.dirname(directory);
    if (!/^[0-9a-f]{32}$/.test(path.basename(directory)) ||
        path.normalize(fs.realpathSync(parent)) !== path.normalize(parent)) throw new Error('invalid_directory');
    await new Promise((resolve, reject) => {
        let done = false;
        const finish = error => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            watcher.close();
            if (error) reject(error); else resolve();
        };
        const scan = () => { if (fs.existsSync(directory)) finish(); };
        const watcher = fs.watch(parent, scan);
        const timer = setTimeout(() => finish(new Error('registration_unavailable')), Math.max(0, deadline - Date.now()));
        watcher.on('error', finish);
        scan();
    });
}

async function wait_for_registration(directory, deadline) {
    const read = () => {
        try { return read_json(path.join(directory, 'registration.json')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        return null;
    };
    const first = read();
    if (first) return first;
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (value, error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            watcher.close();
            if (error) reject(error); else resolve(value);
        };
        const scan = () => {
            try {
                const registered = read();
                if (registered) finish(registered);
            }
            catch (error) { finish(null, error); }
        };
        const watcher = fs.watch(directory, scan);
        const timer = setTimeout(() => finish(null, new Error('registration_unavailable')), Math.max(0, deadline - Date.now()));
        watcher.on('error', error => finish(null, error));
        // Registration publication, not directory allocation, is readiness.
        // Recheck after installing the watcher to close the publication gap.
        scan();
    });
}

async function listen(directory, suffix, timeout_ms, binding) {
    const first = claim(directory, suffix, binding);
    if (first) return first;
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (value, error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            watcher.close();
            if (error) reject(error); else resolve(value);
        };
        const scan = () => {
            try {
                const request = claim(directory, suffix, binding);
                if (request) finish(request);
            }
            catch (error) { finish(null, error); }
        };
        const watcher = fs.watch(directory, scan);
        const timer = setTimeout(() => finish(null), timeout_ms);
        watcher.on('error', error => finish(null, error));
        // Close the gap between the first scan and installing the watcher.
        scan();
    });
}

async function native_result(directory, request) {
    const file = path.join(directory, request.id + '.native-response');
    const read = () => {
        try { return read_json(file); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        return null;
    };
    const first = read();
    if (first) return first;
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (value, error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            watcher.close();
            if (error) reject(error); else resolve(value);
        };
        const scan = () => {
            try {
                const value = read();
                if (value) finish(value);
            }
            catch (error) { finish(null, error); }
        };
        const watcher = fs.watch(directory, scan);
        const timer = setTimeout(() => finish({ unknown: true }), Math.max(0, request.expires_at_ms - Date.now()));
        watcher.on('error', error => finish(null, error));
        scan();
    });
}

function receipt_path(directory, notification_id) {
    if (typeof notification_id !== 'string' || !notification_id || notification_id.length > 256) {
        throw new Error('invalid_notification');
    }
    return path.join(directory, crypto.createHash('sha256').update(notification_id).digest('hex') + '.receipt');
}

async function main(argv, input) {
    const [operation, directory, id] = argv;
    const deadline = Date.now() + 20000;
    if (!path.isAbsolute(directory)) throw new Error('invalid_directory');
    if (!fs.existsSync(directory) && operation === 'binding') {
        // Preparation reserves only a path. The authenticated SessionStart
        // helper creates it after the native process actually starts.
        await wait_for_directory(directory, deadline);
    }
    if (fs.lstatSync(directory).isSymbolicLink() ||
        path.normalize(fs.realpathSync(directory)) !== path.normalize(directory)) throw new Error('invalid_directory');
    if (operation === 'binding') {
        const registered = await wait_for_registration(directory, deadline);
        const binding = { provider_session_id: JSON.parse(input).session_id, transition_nonce: registered.transition_nonce };
        if (!same_binding(registered, binding)) throw new Error('identity_changed');
        return binding;
    }
    if (operation === 'listen' || operation === 'receive') {
        return listen(directory, operation === 'listen' ? 'request' : 'submit', Math.max(0, deadline - Date.now()), JSON.parse(input));
    }
    if (operation === 'ready') {
        const binding = JSON.parse(input);
        if (!binding_matches(directory, binding)) throw new Error('identity_changed');
        atomic_json(path.join(directory, 'dispatch-ready.json'), {
            ...binding, expires_at_ms: Date.now() + 30000,
        });
        return { completed: true };
    }
    if (operation === 'inspect-dispatch') {
        try {
            const ready = read_json(path.join(directory, 'dispatch-ready.json'));
            const binding = JSON.parse(input);
            return { available: binding_matches(directory, binding) && same_binding(ready, binding) && ready.expires_at_ms > Date.now() };
        }
        catch { return { available: false }; }
    }
    if (operation === 'guard-request') {
        const active = read_json(path.join(directory, 'active.json'));
        if (!/^[0-9a-f]{32}$/.test(active.id)) throw new Error('invalid_id');
        const request = read_json(path.join(directory, active.id + '.submitted'));
        if (!identity_matches(directory, request)) throw new Error('identity_changed');
        return request;
    }
    if (operation === 'close') {
        for (const name of fs.readdirSync(directory)) {
            const base = name.replace(/\.[0-9a-f]{32}$/, '');
            if (['registration.json', 'dispatch-ready.json', 'active.json', 'native-chat.json'].includes(base) ||
                /^[0-9a-f]{32}\.(request|claimed|response|writing|registration|submit|submitted|native-response|chat-registration)$/.test(base) ||
                /^[0-9a-f]{64}\.receipt$/.test(base)) remove(path.join(directory, name));
        }
        try { fs.rmdirSync(directory); } catch { /* A watcher may still be closing. */ }
        return { completed: true };
    }
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('invalid_id');
    if (operation === 'activate') {
        const request = read_json(path.join(directory, id + '.submitted'));
        if (request.expires_at_ms <= Date.now() || !identity_matches(directory, request)) return { available: false };
        atomic_json(path.join(directory, 'active.json'), { id });
        return { available: true };
    }
    if (operation === 'native-reply') {
        const request = read_json(path.join(directory, id + '.submitted'));
        if (request.expires_at_ms > Date.now()) atomic_json(path.join(directory, id + '.native-response'), JSON.parse(input));
        remove(path.join(directory, id + '.submitted'));
        return { completed: true };
    }
    const request = read_json(path.join(directory, id + '.claimed'));
    if (operation === 'submit') {
        if (request.expires_at_ms <= Date.now() || !identity_matches(directory, request)) return { drop: 'expired' };
        atomic_json(path.join(directory, id + '.submit'), request);
        const result = await native_result(directory, request);
        remove(path.join(directory, id + '.native-response'));
        return result;
    }
    if (operation === 'reserve') {
        if (request.expires_at_ms <= Date.now() || !identity_matches(directory, request)) {
            return { disposition: request.operation === 'chat-submit' ? 'rejected' : 'deferred', reason: 'claude_wake_expired' };
        }
        // Rich input already has a finite operation ledger in its held view.
        // Its one-use request is claimed by atomic rename and is never retried;
        // retaining another receipt here would grow with retired rich views.
        if (request.operation === 'chat-submit') return { reserved: true };
        const file = receipt_path(directory, request.payload.notification_id);
        const uncertain = { disposition: 'uncertain', reason: 'claude_wake_result_unknown' };
        try {
            fs.writeFileSync(file, JSON.stringify({ id, result: uncertain }), { flag: 'wx', mode: 0o600 });
            return { reserved: true };
        }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            return read_json(file).result;
        }
    }
    if (operation !== 'reply') throw new Error('invalid_operation');
    const result = JSON.parse(input);
    if (request.operation === 'notify') {
        const file = receipt_path(directory, request.payload.notification_id);
        try {
            const saved = read_json(file);
            if (saved.id === id) {
                if (result.disposition === 'accepted' || result.disposition === 'uncertain') {
                    atomic_json(file, { id, result });
                }
                else remove(file);
            }
        }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    // Late acceptance is retained in the receipt, but no abandoned response
    // file accumulates after the adapter has stopped waiting.
    if (request.expires_at_ms > Date.now()) atomic_json(path.join(directory, id + '.response'), result);
    remove(path.join(directory, id + '.claimed'));
    return { completed: true };
}

module.exports = { main };
if (require.main === module) {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
        input += chunk;
        if (Buffer.byteLength(input, 'utf8') > 524288) process.exit(1);
    });
    process.stdin.on('end', () => {
        main(process.argv.slice(2), input).then(result => {
            process.stdout.write(JSON.stringify(result));
        }).catch(() => { process.exitCode = 1; });
    });
}
