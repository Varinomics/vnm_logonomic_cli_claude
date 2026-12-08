# Live session chat

`session-chat@1` has its own launch offer and private preparation. It requires a
prepared interactive session with both native Mods loaded, Node in the frozen
launch environment and writable private storage. Export support alone does not
establish live chat support. The host owns the Markdown renderer and header
toggle; this add-on owns native identity, content and input admission.

The authenticated native SessionStart registration records its exact session ID,
activation nonce and transcript path. Open arms observation before reading that
registration and can wait up to five seconds for atomic publication. It can
then watch an authoritative file that Claude has not created before its first
prompt. No content is invented for that empty initial state. A changed native
activation or transcript binding invalidates the old subscription.

The add-on retains Claude's UUID/parent-chain projection between real filesystem
events. Native revisions update the same record; the selected branch determines
which records remain visible. Idle observe expiry does no native file I/O or
export. Registration-only changes are handled without rereading the transcript.
For a real transcript mutation, the shared source helper verifies every retained
prefix byte with SHA256 before decoding only the appended suffix. OS modified
events cannot distinguish appends from same-inode rewrites. A changed prefix,
replacement, truncation or lost event detail rebuilds the projection. Therefore
decoding and update transport are incremental, while prefix verification costs
O(retained file bytes) per coalesced actual transcript change.

Human input uses a dedicated `chat-submit` operation on the prepared private Mod
bridge. The dependent dispatcher calls Claude's public `$.prompt.submit`; the
admission Mod runs again at native submission. It verifies the current session
and activation, refuses a busy turn or existing native draft, and retains exact
human text. It does not inject terminal keystrokes or replace the draft.
Explicit human input has its own policy: it can continue a paused session and
does not inherit mailbox-only `crossSessionInbound` admission. Claude still owns
native approvals and plugin attribution. A draft-related rejection leaves the
host composer available for a later explicit retry; it is not remembered as an
unobservable permanent readiness state.

Accepted means Claude acknowledged native prompt admission. Missing acceptance
after a claimed request is uncertain and is never automatically resubmitted.
The existing finite native-input response wait is separate from conversation
observation; no repeated transcript-export loop is involved. Closing chat
releases its watcher and cannot cancel or relabel already-admitted native input.

The Service owns its native watcher threads; adapter entry does not depend on a
GUI event loop. The package now uses the SDK's Qt runtime staging recipe so the
actual adapter carries its observer dependency. Shared record/page/history
bounds are explicit; overflow requires resynchronization instead of silent
truncation.

`claude_chat_tests` checks the real registration/file-creation race, native UUID
revision, identity refusal and close during open. `claude_chat_hook_tests` checks
human policy, draft preservation, final admission and uncertain completion.
`claude_wake_transport_tests` also retains human text through native framing and
checks receipt separation from mailbox input. These are fixture and adapter
contract gates. A live installed Claude session, actual Mod engine and every
supported platform still require their own native qualification.

The native submission boundary is the public
[Claude Mods API](https://code.claude.com/docs/en/plugins/mods/api).
