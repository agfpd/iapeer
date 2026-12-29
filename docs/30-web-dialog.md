# Local Web dialogue v1

[Переход и откат на русском](ru/30-диалог-web.md)

This contract applies to owner input from the registered **natural Web**
endpoint to a managed **Codex** agent. It is not an alternative transport
for Telegram, peer messages, runtime notifications or maintenance. Do not
strip or reinterpret identifiers in those envelopes. Old messages stay
in the original transcript, including their historical reply instructions.
No reply instruction, launch seed, ID, timestamp or envelope is appended
to a new Web input. System instructions and trusted hooks still apply.

## Ownership

On macOS, a new supervised Codex launch uses one private app-server, one
real remote TUI under the normal PTY, and a guard whose lease is its
parent pipe. The supervisor observes the TUI's own ordered Unix socket
connection and submits on that connection. There is no second resume
client, no separate chat thread and no published Codex TCP listener.
Both socket peers are checked by PID. A successful direct-user
thread/start or exact thread/resume response from this TUI must match
cwd, parent lineage, source, id, direct-input support and effective policy.
A title helper, a loaded-thread listing, a file descriptor in isolation or
the newest file for a cwd is not selection evidence.

The adapter composes the existing invocation. The owner, **not** the
remote client, receives the model, doctrine, sandbox and approval
settings, identity and MCP environment. For gated profiles require
on-request/user, workspace-write, the exact configured writable roots
and network access false. Never retry with fewer restrictions. Native
approvals and questions remain in the TUI; automatic input does not
answer them. Local editing, attach/detach, PTY IAP, reload fences and
Web turns share the supervisor's input revision. A pane, exit code 0 or
a PID by itself is not readiness.

A generation identifies one hosting. An epoch covers one selection,
including changes within a hosting. In the private supervisor run
directory, `dialog/codex-PEER/bindings.json` v1 records identity,
generation, active epoch (or null), and ordered intervals with threadId,
cwd, path, hostToken, owner and TUI PID/start tokens, timestamps, fileKey
(dev:ino), from, observedTo and, on closure, to and endedAt. Offsets are
bytes, end exclusive. A new file is lazy: no reading until its first
session_meta, parent id, cwd and inode are verified. Source vscode is
accepted only with the exact grant, codex-tui origin and user thread
source. Never adopt arbitrary editor or child transcripts. A crash
does not widen a grant beyond the last observed byte. On a cached child
view, input is revoked; the already proved parent can continue to supply
a read-only prefix. Do not count a child as the active peer.

Only a proved prior root enables Web continue-work on an idle-reaped
executor. Explicit fresh/new/park, H4, provider quarantine and worker
policy retain priority. A Web wake with no previous grant cannot
silently resume whatever a cwd search happened to return. Old IAP
wake decisions are separate. A reset for A must not be pasted into B
on the same host. Implicit Web routing is not explicit authorization to
wake a non-default endpoint after a later limit.

## First upgrade from embedded CLI

An idle pre-dialog hosting has no witnessed selection. The only automatic
Web continuation candidate is its last proven native work: the registered
endpoint, last hosting, work-origin note, original delivered receipt,
history submission and real receiving turn must all agree on the CLI
parent in that Codex home. Only paginated user roots are supported.
The captured migration record is private, not an events read grant. It
binds the park stamp, hosting, work-origin digest, path, inode, size and
SHA-256 of the closed rollout. Startup and subsequent supervision capture
eligible sleepers, including hosts left running at upgrade. Retain the
last legacy work receipt while the capture is outstanding. Once captured,
the normal seven-day receipt GC no longer affects resume. A verified
continuation also supplies the exact ID for normal IAP resume decisions;
it does not change which messages request a fresh session.

A capability reload may have replaced the supervisor after the last real
input. A different hosting never passes automatically. An authorized local
installer can independently verify that the new hosting resumed exactly
the previously proven root. Then, **after the binary upgrade**, use:

    iapeer dialog pin PEER --thread-id UUID

A hosted installer must additionally provide `--confirm-reload DELIVERY_ID`
from its own registered agent cwd and original verified hosting. This is
the local installation trust domain, not a remote Web or MCP method.
The extra value must name the last work-origin receipt; the supplied UUID
must independently match its native proof. A log entry is not proof.
The command cannot pick an arbitrary thread, replace a live hosting, change
Codex or send a message. Expect exit 0 and {version:1,peer,pinned:true};
an ineligible candidate exits 2. Revalidate before waking. A changed or
lost proof must not silently turn a continuation into a new conversation.

## Bridge protocol (local, same OS user)

Use argv, not a shell. Verify the binary **before** using a dialog verb;
invalidate on binary replacement including rollback:

    iapeer submission --protocol --binary-only --dialog

Expect exit 0, empty stderr and exactly the JSON shape
`{"version":2,"ready":false,"dialog":1}`. The old 0.4.191 binary replies
`{"version":2,"ready":false}` (legacy). This is a binary feature probe;
it says nothing about Telegram readiness. Unknown output is not an
allowance to send. Older versions may interpret an unknown verb as a
runtime launch. Never probe by attempting delivery.

Run in the registered owner's cwd with its matching web-PERSONALITY
identity. This is a local same-UID trust boundary, not authentication
of arbitrary HTTP clients. Web authenticates the end user. Gate does
not invoke this interface. Do not expose tokens, native IDs, journal
paths, attachments' source paths or the supervisor socket through Gate.

    iapeer dialog send PEER --request-id UUID --message-file FILE [--attachment PATH]... [--queue]
    iapeer dialog status PEER --request-id UUID
    iapeer dialog events PEER [--cursor CURSOR]
    iapeer dialog legacy PEER --request-id UUID --host-token TOKEN --message-file FILE [--attachment PATH]...

Use the lowercase UUIDv4 chat ID. UTF-8 input is literal (including
indentation, code, trailing LF and strings resembling IAP); FILE may be
`-` for stdin. Limit 16,000 UTF-16 units, 20 attachments of at most
50 MiB each. Only ordered, safe absolute paths of durable recipient
copies are appended, one LF before each, or just the LF-separated paths
for an empty caption. No placeholder. No shell or slash-command parsing.
Idle input starts a turn, active input steers the exact current turn.
Only --queue requests native queuing. Stateless workers instead always
use the common M3 FIFO, one fresh hosting per job. Only completion of
their own proved parent turn can arm the normal quiet reap; an outbound
send is not required. A first unconfirmed claim must never wake twice.

Receipts contain version:1, peer, requestId, state, and, when applicable,
runtime, reason, clientUserMessageId, threadId, turnId, itemId, at.
The native client ID is not an idempotency key. A durable sender/id
reservation and per-input SQLite journal precede dispatch. The
supervisor consumes a single matching ticket before writing RPC bytes.
It never replays on a lost response.

* 0 pending or queued: custody, not delivery. Poll status, never POST again.
* 0 delivered (native): exact item_completed UserMessage, same grant,
  client id, turn, content, file and offset. at is the native record's
  Unix ms, not the request arrival time. Queued ingestion on exact resume
  requires the same file and thread and a new witnessed interval.
* 0 review: indeterminate, not permission to send again. Late proof may
  resolve this via status. A missing receipt, invalid JSON, timeout,
  crash or status unknown-id is never proof of rejection.
* 2 not-accepted: positive refusal of an attempt before input; status
  unknown-id is a lookup miss only. 3 conflict: reused ID, changed tuple.
  Status can close an expired preparation (120 s) or its old
  review/native-unconfirmed as not-accepted/prepare-failed. This requires
  an intact pre-dispatch record: no pin, baseline, native identifiers,
  item evidence or consumed ticket. Closing it atomically excludes a
  late dispatch claim, including a pre-upgrade writer: the first such
  closure also installs a SQLite guard against reopening a refused
  preparation as sending. Neither elapsed time nor a missing ticket alone
  proves refusal. No automatic resend.
* 4 unsupported **before custody only**: legacy-runtime selects the old
  Claude/OpenCode route with the specified --runtime. For legacy-host,
  only dialog legacy with the returned hostToken can address that exact
  embedded Codex PTY. No wake or retry. Its delivered/review outcome is
  legacy IAP, not a clean input. No legacy fallback after a native claim.

An unsupported offer durably fixes the mode before any legacy handoff.
It is never reissued on a second send with the same sender and ID.
Use identical message bytes and ordered attachment source paths when
continuing the offer with dialog legacy. A legacy-runtime delivery is
owned by the old send path; dialog status cannot certify it. Revalidate
route and provider under the wake lock and before consuming the supervisor
ticket. Once accepted by Codex, neither a provider failure nor a later
default-runtime change transfers that input to another runtime.

Interrupting a turn does not cancel a queued message. Codex 0.180.0
may defer that queue until the next normal turn has run. Unconsumed
native queues block both self-fresh modes. A busy Web turn blocks parking;
the explicit continuation-with-message mode retains its distinct meaning.
The supervisor checks again before retirement. An unobserved queue removal
can require operator inspection, not an automatic resubmission.

Events returns version:1, peer, opaque cursor, more, events and optional
gaps. Re-read on changes to the binding index and observed prefix, not
one CLI call per peer per polling tick. Persist cursor only with the
corresponding history/output; more can be true even on an empty page.
speech contains public commentary/final_answer and text; input has the
confirmed owner's requestId. Both include threadId, turnId, itemId and
at. Deduplicate by the peer and native IDs, never by text. A racing or
ambiguous item does not upgrade a send; independently reconcile pending
requests by status. Up to 256 items and 7 MiB per page. A missing closed
grant, damaged row or oversize row yields lost-rollout-proof,
invalid-record or oversize-record respectively, without discarding later
independent records. Missing active proof stops reading. Do not replay
old alerts on an initial history scan. Do not expose reasoning or raw
tool data. Service assessment speech is classified using the fenced
TUI submission's real id up to the next distinct user input, never
through a prefix in Web text.

## Operations and limits

Tested against macOS and Codex CLI 0.180.0. Verify the exact CLI version,
launch options and policy in isolation before changing the host.
Supported extras: --model/-m and distinct -c/--config settings.
Unknown flags, --last, duplicate configuration keys, policy mismatches
and unproven focus are not permission to fall back to another owner.
A manual child view can silently switch via the TUI cache. On
subagent-view wait for all turns and queues to finish, exit Codex with
/exit at the terminal, wait for the hosting to end and run
`iapeer attach PEER codex`. This starts another hosting on the proved
parent without replay. /resume, /new or retrying the failed send in
the same cached TUI is not a recovery. Merely delegating to a worker
does not trigger this condition. Process cleanup only covers provable
descendants: a process detached before the first sample cannot safely
be identified by name. Durable receipts and history are not a cache;
do not rotate or delete them to clear an uncertain submission.

Activation is **not** a live takeover. See the
[transition and rollback checklist](ru/30-диалог-web.md). A version-pinned
foundation update still recycles owned infrastructure after the daemon
health check. Do not use it as a no-restart operation.
