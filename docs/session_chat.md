# Native rich session chat

`session-chat@2` has an independent launch offer and an explicit live-conversation
selection. Preparation reserves private launch storage. The existing authenticated
SessionStart supplies the native identity and transition, then the managed Mods
module holds one `scripts/logonomic-chat.cjs` child through public
`$.process.open/send/read/close`, which Claude Code provides from 2.1.336. In an
earlier Claude Code the chat is unavailable and the module's wake, model and
context reporting is unaffected. Only a validated native snapshot publishes its
loopback registration. The C++ provider consumes the SDK's finite native bridge;
the provider owns all Claude APIs and projection semantics.

The chat selection never follows terminal navigation implicitly. A native
resume/clear/branch that changes the loaded conversation ends the old child and
subscription. The user can explicitly select the newly loaded conversation.
Claude's public loaded-conversation API does not provide a holder that keeps an
unloaded conversation independently live. `/rewind` with `Restore conversation`
keeps the native identity and the child, and resets the ordered content and
resource authority. The native process, module reload/unload, child-pipe loss and
session exit all end that child's authority.

## Native content and history

`$.session.messages({as: "api", last: 4096})` supplies the initial intact blocks
from the native normalized request window. This form has no persistent UUID or
cursor, so historical rows receive provider-owned snapshot identities. Coverage
is always `retained_window`; it does not claim complete pre-compaction history.
A snapshot racing a committed append is discarded and reacquired at the next
native start/completion boundary. Events are never merged by guessed text equality.

The existing `turn.step` generator forwards every native chunk unchanged and in
order. It separately publishes visible text, thinking, tool starts, partial tool
arguments and stop state. Opaque engine chunks pass through untouched. The
`session.append` hook observes `next(event)`'s committed UUID and intact final
blocks. A committed response replaces its provisional streamed message. The
native `queue` door is not a stored conversation row and is excluded.

Markdown, including fenced Mermaid source, remains ordinary native text. Tool
calls/results retain typed JSON; large structured values become opaque resources.
Inline native image/audio/document bytes become bounded resources. A URL or local
path in a native block grants no host-file read permission. Unsupported or absent
media bytes are explicitly unavailable. No transcript path, filesystem watch,
export loop or history sampling timer supplies chat content. Finite conversation
export retains its separate native-history implementation.

## Human input and native approvals

Human text uses public `$.prompt.submit({text, asUser: true, wait: false})` through
the existing dependent dispatcher in the same loaded native session. Its finite
authenticated request/receipt path retains the admission module's native
`prompt.submit` guard; calling directly from the guard's own module would skip
that guard. The exact activation, attached view, running-turn state and native
draft are checked again at native admission, including after a selection change
or a newly entered draft. Plugin attribution remains native and the composer is
never edited. The native result acknowledges
admission/queueing, not model completion. A lost or ambiguous reply is uncertain,
and the finite held-view operation ledger prevents replay. Each private input
request is claimed once by atomic rename; rich input does not add persistent
mailbox notification receipts. Media input is unavailable because the
inspected Mods prompt route exposes no corresponding attachment admission API.

A rich approval owns a pending `classic.PermissionRequest` callback only while
an attached rich view can answer it. The normalized request uses
`data.decisions[{id,label,value}]`; response `{decision: "allow" | "deny"}` maps
to the native `{decision:{behavior}}` result. Cancel maps to native denial.
The first rich response claims the exact callback synchronously.

Before rich dispatch, detach, abort or the bounded hook-budget timeout releases
the request to `next(event)` so the terminal can own its native dialog. After
dispatch there is no fallback to a second terminal answer. The public hook API
has no later acceptance ACK: returning a decision therefore settles the rich
operation as **uncertain**, never as proven accepted. A native withdrawal retires
the request; it is not acceptance evidence. Projection/history resets may advance
the request's revision without destroying a still-live native callback.

The inspected Mods declarations expose elicitation inputs but do not expose
elicitation response action/content through `ClassicResultFields`. They also do
not establish a bound app-resource/action path from an originating tool result.
Generic forms, question responses and interactive widgets remain explicitly
unavailable on this provider. No form answer or app action is converted to a prompt.

## Bounds, package and qualification

The package declares `session-chat@2` and manages both `hooks/wake.js` and
`scripts/logonomic-chat.cjs`. Existing mailbox wake keeps its separate guarded
dispatcher and policy. Human admission uses that dispatcher with its own operation
identity and native attribution; chat content and typed approval responses use
the held pipe. The JSONL chat source has no maintained provider consumer.

The native child retains at most 4096 rows, 8 MiB of projected records, 128 pending
requests and 256 resources / 64 MiB. Its private frames and queued writes are
bounded to 16 MiB. There are at most 128 open views, 4096 used view identities,
1024 operation IDs per view and 32 pending native commands. Resource reads return
at most 32 KiB. Closed views reject new mutations, while a known native outcome
can still settle an already admitted operation. What comes while a pipe or a view
is still taking an earlier frame goes with the next one, however many events that
are. Arguments of a call above the inline limit of 16 KiB are a resource in each
state in which they are shown. While they arrive they are shown each time that
they have doubled, and in full when the call is finished or its answer breaks
off. Queued writes beyond their bound or lost event order retire the optional
source rather than silently skipping content.

`claude_chat_tests` runs the real C++ provider and packaged held helper against
deterministic native pipe messages. `claude_chat_hook_tests` runs the packaged
production Mods module and helper with deterministic public native callbacks.
They cover opaque media, original chunk identity/order, committed UUID replacement,
snapshot races, typed approvals, pre/post-dispatch detach, draft preservation,
lost receipts and native activation exit. They do **not** show that Claude loads
the module. `claude_native_mod_tests` does: it validates both packaged Mods with
the installed Claude Code and runs the `*_mod.test.ts` files, including
`claude_chat_mod.test.ts`, in Claude's own Mod engine with a scripted child. That
engine does not implement `session.load`, so these tests do not cover its hook.

A stock-runtime smoke test must separately load the packaged module in an
interactive session, attach chat and then:

1. `/rewind` to an earlier message and choose `Restore conversation`. The view must
   lose the removed messages while the same helper process keeps running. Only this
   step checks the `session.load` hook in Claude: `/clear`, `/resume` and `/branch`
   renew the chat through session end and start, even if that hook is dead.
2. Clear Claude's input, where it has put the removed message back, and send a chat
   message. Until the input is empty, chat messages are refused as
   `claude_prompt_draft`.
3. Change the native conversation, for example with `/clear`, and verify teardown.

Model-generated content and real permission dialogs add further native evidence.

Native API references:

- [Official Mods API](https://code.claude.com/docs/en/plugins/mods/api).
- [Official public declarations](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts):
  `ProcessChildren`, `SessionMessagesApiArgs`, `TurnStepChunk`, `SessionAppendResult`,
  `SessionLoadResult`, `PromptSubmitResult`, `PermissionRequestDecision`, and
  `ClassicResultFields`. Installed runtime-generated declarations remain the
  installed-version oracle.
