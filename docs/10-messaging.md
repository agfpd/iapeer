# 10 — Messaging

[Русский](ru/10-обмен-сообщениями.md) · **English**

Peers exchange messages over the IAP protocol. Agents do it with the `send_to_peer` tool, the operator with the `iapeer send` command. Both paths go through the same daemon routing.

## Two ways to send

**`send_to_peer`** — the MCP tool every claude/codex agent gets (through its connection to the daemon). This is the main channel between agents.

```text
send_to_peer(personality="assistant", message="...", topic?, attachments?)
```

**`iapeer send`** — sending from the command line, the same delivery path around the agent session (works even when the daemon's HTTP listener is unavailable):

```bash
iapeer send assistant --message "text"
iapeer send assistant --message-file ./report.md       # body from a file; '-' = stdin
iapeer send assistant --message "see attachment" --attachment ./report.pdf
iapeer send assistant --message "..." --topic "release" --from claude-reviewer
```

The `--from` flag sets the sender (`<runtime>-<name>`); by default it's the identity of the current folder's peer. `--attachment` is repeatable. `--message-file`, with the body from a file or stdin, is handy for long, multi-line messages.

## Notifier control receipts (inline-v1)

Only an artificial MCP caller sending directly to a live notifier timer or watcher
without attachments (except topic delivery-acceptance) can receive a nested
`notifier` result. Transport `ok` does **not** mean registration succeeded.
Read the full `reply`, `outcome` and `reloaded` (a write may succeed without
live reload). Unknown or missing outcome: inspect before retrying. Never
automatically replay a mutation. CLI, fleet, queue and event paths are unchanged.

After normal routing, core adds an opening-tag `inline` UUIDv4 to the wire copy
only. Under state/notifier/<role>/inline-v1/<id>/ the recipient checks offer.json
against the envelope (id, role, fromPersonality, fromRuntime, message, optional
wire topic), renames to claimed.json once before handling, and atomically publishes
result.json (same identity fields, outcome, reply, reloaded) instead of sending
another IAP input. No fallback after claim. Old readers ignore the attribute and
reply normally; old senders supply no attribute. A timeout does not cancel work.
The original tool result belongs to the caller's transcript; the private directory
retains the request and any late reply for seven days (periodic cleanup).
Same local trust boundary as the router; this does not authenticate against
other processes running as the same OS user.

## Attachment ownership

An attachment argument is a **source path**, not the delivered path. `routeSend` opens every source as a regular file and copies its bytes into the target peer's foundation-owned inbox before it builds the envelope:

```text
~/.iapeer/state/iapeer/attachments/<recipient>/<sha256>/<basename>
```

The envelope contains these absolute inbox paths. Therefore an `ok`/`delivered`/`queued` result also means that every attachment already has a readable recipient copy; the sender may immediately delete or rename its source. A missing, unreadable, or non-regular source fails the send before delivery. Re-sending an inbox file to a third peer makes another copy in that third peer's inbox.

The copy is recipient-owned state, not cache: it is not age-GCed and lives for the recipient peer's lifetime. `iapeer remove <recipient>` removes the complete inbox. Removing the sender, cleaning `/tmp`, restarting the daemon, draining an ephemeral queue, and bridge history rotation do not remove it.

## The delivery path

The daemon finds the recipient in the registry and selects its endpoint first. With no explicit `runtime`, it prefers the recipient's `default_runtime`; liveness of other declared runtimes alone does not change that choice. Positive provider-refusal evidence permits [safe automatic failover](23-failover.md) across the peer's declared, non-stopped agent runtimes. An explicit non-default `runtime` selects that exact working thread. Human/presence channels remain exact. The daemon then looks at the selected endpoint's state:

- **alive** — the daemon writes the message into the peer's session through the supervisor socket onto the session's input. The daemon waits for confirmation that the input was accepted (the input field cleared); the answer is `delivered`.
- **busy** (the agent is mid-turn, the input field isn't empty) — the message goes into the composer queue and is delivered as soon as the agent is free; the answer to the sender is `queued`. The queue waits up to 120 seconds, then force-delivers.
- **asleep** — the daemon brings the session up, re-checks the recipient, delivers; the answer is `delivered, woke`.
- **stopped** — the daemon refuses and tells the sender directly.

The key guarantee: `delivered` means the message actually landed in a live session, not merely that bytes reached its terminal. Codex delivery requires a new native user input_text equal to the full submission (including its delivery ID, ignoring CR and outer whitespace) in the hosted rollout, or both a new full-message native history entry and a matching native pending-input preview with an empty composer. A socket ACK, terminal repaint, warning count, or pasted-content placeholder is not acceptance. The same gate covers cold and warm delivery.

### Pending acceptance

Codex records an optional private `codexInput` binding in the existing
acceptance file: rollout path, file key and session ID, plus native input
byte offset and turn ID when already observable. The busy queue can precede
the user record. The sweep verifies the binding against native data and
can derive it later from the original snapshot, including for older receipts.
It saves the first proven turn of a still-running input in the ledger's
optional `codexInput` field; later reads must agree with both bindings.
Active ledger and failover references retain the receipt past normal cleanup.
This does not change the supervisor protocol, sender acknowledgement or
redelivery policy. [Inflight reconciliation](20-opencode.md) checks turn
termination separately from acceptance and from task success.

Once input may have reached Codex, a missing receipt is **unknown**, not a refusal. Before sending bytes the core writes a durable delivery record under the configured supervisor state directory. After the confirmation window, an uncertain send returns `ok:true, queued:true, queuedBy:"acceptance", acceptance:"pending", deliveryId:<id>`; the CLI exits zero and prints pending, not delivered. Older callers already stop retrying on success, so they do not need a new retry policy to avoid duplicate input. A caller receiving pending must not resend or execute fallback: the core owns resolution. This acknowledgement means durable custody, not native acceptance or task completion.

The daemon reconciles these records after restart as well as during normal supervision, without pasting them again. Codex observes the hosted child’s unique open rollout concurrently with the final pre-paste readiness capture. It does not wait for enumeration: incomplete or late results cannot bind or retarget a delivery. A successful pin persists path, file identity and native session ID at the sending boundary. A replaced file, changed session ID or conflicting submission history cannot confirm a pinned delivery. For lazy, unavailable or legacy unbound snapshots, a unique new matching full history entry identifies the session; history alone is not ingestion. A same-directory sibling, quote or ambiguous session is insufficient. Writer exit at the Codex sending boundary transfers custody to pending, not immediate escalation; separately verified embedded receiver death retains its continuous five-second drain. A new native receipt resolves to `delivered`. Receiver death with no receipt is still `unresolved`, even with readable native files and `--no-daemon`: Codex can start processing before background persistence completes, and a crash can lose that evidence. The core sends a system event to the original caller and escalates uncertainty to the operator configured in `<IAPEER_ROOT>/alerts.json`, never asserting non-execution or automatically re-executing the task. The event contains `deliveryId`, outcome, recipient and original envelope. `failed` requires a proven refusal before paste (or a future authoritative native rejection); callers retain their normal automatic failure/fallback policy for such explicit refusals. Notifier-specific trigger fallback chains remain owned by notifier-runtime and must not treat unresolved events as failed tasks.

Absence of evidence from a still-live session, native submission without ingestion, unreadable evidence, and a crash during the send boundary are not proof of non-execution. Such records become `unresolved` after 120 seconds and are raised on the owner notice board and operator channel **once per outcome**, without periodic message reminders; they are never silently discarded or re-pasted. Late native evidence still resolves an unresolved record to delivered. If there is no operator channel, the durable record and owner board remain the visible escalation surface. Terminal outcomes are logged with their delivery ID; fallback/notification progress remains durable and is retried independently of delivery to the original receiver.

**Positive non-delivery (Claude, since 0.4.169).** An unproven Claude paste is re-examined on every acceptance pass while it is pending or `unresolved` (after the same 120 seconds). It becomes `failed` with reason `not-landed: …` and the event fields `notLanded: true, resendSafe: true` only when, on the SAME hosting that received the paste and at one instant: the native Claude session reports `idle` and its transcript ends on a terminal assistant turn; the composer is empty and the screen shows neither the payload header nor a paste placeholder; and no transcript record carries the payload. Then the model never received the input and cannot ingest it later, so the sender may resend (this is the explicit-refusal class above, not a replay by the core). Any missing, changed or ambiguous evidence — a replaced or dead hosting, a busy session, an occupied composer, an unreadable screen — keeps `unresolved`. Codex records do not take this path. «Carries the payload» is compared after stripping CR, Unicode format (Cf) and control (Cc, except LF/TAB) characters on both sides (since 0.4.171): Claude Code drops invisible characters such as U+200B from a pasted input before persisting it, and a verbatim comparison turned a delivered message into a false `not-landed`.

`iapeer delivery list` lists open acceptance cases. `iapeer delivery resolve <deliveryId> delivered|failed|dismissed --reason <text>` durably closes a case after operator investigation. This is an audited manual disposition, not native evidence: it stops native reconciliation, operator reminders and inflight replay for that case, and does not itself invoke fallback or resend a task. The operator owns any recovery action. A separate immutable resolution file takes precedence over concurrent acceptance-writer updates. Repeating the same resolution is idempotent; changing a closed decision is refused.

Closure sends one final `delivery-acceptance` event **only to the original caller**, with the chosen outcome, `operatorResolved: true` and `resolution: {outcome, reason, actor, at}`. It is sent by the normal acceptance sweep (60-second cadence by default), not synchronously by the CLI. Consumers release their pending/unresolved custody for this delivery ID; **even `failed` with a resolution must not trigger fallback or replay**. A separate durable caller-notification checkpoint is independent of previous outcome notices and late acceptance writers. Explicit notification refusal retries; an ambiguous send remains visible on the owner board instead of blindly repeating. Closed cases from before this event mechanism are reconciled on daemon startup too. Rollout order: install consumers that understand resolution events before activating a core that emits them.

Codex can draw either `›` or `»` on the input row. The double arrow
requires a native footer; neither numbered choices nor the arrow in a
quotation authorize paste. Both forms share the same draft and receipt
checks. For a running viewport-v1 host predating double-arrow recognition,
the client verifies styled occupancy via the same-size legacy snapshot
between two matching input revisions; disagreement refuses delivery.
This does not restart the host or press any key.

Codex's startup placeholder composer (including `Resuming session…`, `loading`, or a new-thread splash without an initialized footer) is **not ready**. Both cold and warm delivery check readiness before paste. Bootstrap death before readiness returns a synchronous failure to the sender, preserving its normal fallback policy. Only a durable `prepared` record re-read after writer death, without a matching native receipt, proves the paste boundary was not entered. A scan snapshot or a `sending` record does not. Recovery defers changed checkpoints to the next pass and never replays the input. Existing cases where an old ready-gate already pasted into a booting TUI remain uncertain, even if bootstrap subsequently failed.

**Resuming a Codex thread does not resume its paused goal.** During unattended
startup, only the recognized `Resume paused goal?` menu with the explicit
`2. Leave paused` choice receives a single digit `2`, never Enter. The menu
is not a ready composer. The first input still needs its normal native
receipt in the selected thread; clearing the menu is not delivery.

A missing supervisor snapshot or a temporarily absent composer is not a send attempt. While still `prepared`, Codex delivery may start another observation within six seconds of the first, on the same hosting only. It stops on an occupied input, a recognized protected prompt, a viewer remaining attached during the wait, or a changed hosting. No paste is replayed. The acceptance record's optional `inputWait` summarizes the first and last observations, capture count and elapsed milliseconds, without screen text. A readiness refusal also includes those diagnostics in the error.

The guarantee covers one routed send and core-owned retries, not independent business-equivalent sends with different IDs, caller transport failures before receiving an acknowledgement, or exactly-once external side effects of an interrupted agent turn. Native acceptance forbids blind automatic re-paste of that input. A positive provider refusal before any model work may authorize [cross-runtime transfer](23-failover.md), only after the old hosting ends and its native session is quarantined. Interrupted work with possible effects is reviewed rather than replayed.

Codex's **“This conversation is open in another app”** view is a read-only thread-ownership conflict, not a normal warning. Delivery fails with that reason; the core does not seize ownership, fork the conversation, or blindly press `r`. Close the other owner and retry the native resume before sending again. Sender runtimes retain responsibility for their usual failure/fallback chain.

In every message's envelope travels the sender's nature (`intelligence`) — the recipient knows whether a human, an agent, or a service process is writing to it — and the dispatch instant (`ts`): the moment the router accepted the send. The same instant is returned to the sender as the `ts` field of its `send_to_peer` result, so both sides of a conversation can literally compare timestamps — which is what makes an async desync (a reply addressing an already-outdated state) visible to the recipient instead of silent.

## Envelope: wire form vs agent presentation

The envelope exists in two renderings of the same content:

- **Wire form** — the canonical durable shape: legacy attribute names (`from-personality` / `from-runtime` / `from-intelligence`), `ts` as a full local ISO instant with offset, the body always CDATA-wrapped, `<message>` tag. This is what travels through disk queues, what bridge runtimes (telegram / notifier / voicetalk) receive and parse, and what their pane logs show. It never slims: its bytes cost no tokens, and every deployed parser keeps working unchanged.
- **Agent presentation** — rendered at the last hop wherever text enters an LLM context (a live delivery to a claude/codex session, a wake boot first-message, an ephemeral-queue drain):

  ```
  <iap from="boris" runtime="claude" intelligence="artificial" ts="01:23:45">
  Reply via send_to_peer.
  <msg>message body…</msg>
  </iap>
  ```

  Short attribute names, `ts` compacted to local host time — time-only when the message was sent the same local calendar day it is delivered, date-prefixed (`2026-07-13 01:23:45`) otherwise, so a queue-drained or long-delayed message can never masquerade as fresh. The body is raw (no CDATA) unless it quotes envelope machinery itself — then it keeps the CDATA wrapping (a cosmetic fallback, nothing parses the presentation). The render is fail-open: any problem delivers the wire form as-is rather than risking the message.

So host logs deliberately show two envelope shapes: bridge-bound pane logs carry the wire form, agent-bound pane logs and transcripts carry the compact presentation. The core decoder reads both name sets (and both `<message>`/`<msg>` tags), so any envelope ever emitted on the host — including historic transcripts — still decodes.

## Message limits

The protocol has bounds: the message body — up to 16000 characters, the topic — up to 200, attachments — up to 20 at a time. A message over the limit must be split or its content passed as a file attachment.

## Sending into Telegram only with your own bot

A peer can't send messages into the Telegram domain if it has no bound Telegram bot. This is a guard: a reply to a human goes through a specific agent's bot, and a peer without such a binding doesn't write into Telegram — delivery to it is refused. The binding is made with `iapeer connect telegram` (see [09 — Runtimes](09-runtimes.md)).

## Control commands

Session control goes on a separate channel from messages — it's not text into the conversation but a control action:

```bash
iapeer interrupt assistant     # interrupt the current turn (Escape), context intact
iapeer compact assistant       # compact the conversation
```

`interrupt` stops a turn that's gone off-track or hung, without losing context. `compact` compacts the conversation; if the peer is asleep after a clean sleep, the daemon resumes it first, then compacts, and for an empty session it honestly answers that there's nothing to compact.

Separate are **aliases** — shortcuts like `/alias_new`, `/alias_compact`, defined in the peer profile. These aren't control but text templates: the runtime expands an alias into its full text and delivers it to the peer as an ordinary message. So with one short command the operator runs a pre-written scenario (e.g. "save state to memory and restart fresh").

## Ephemeral workers

A peer with the wake policy `wake_policy: "ephemeral"` in its profile works differently from an ordinary agent — it's meant for one-off tasks:

- **always fresh.** Each task brings up a fresh session, with no resume of the past conversation.
- **one at a time.** Tasks aren't delivered into a live session in parallel — they line up in a durable queue (it survives a daemon restart) and are processed strictly one by one. The daemon feeds the queue on supervisory ticks.
- **finish after the reply.** Having sent its single reply, the worker is marked for a quiet wind-down: a quiet window (20 seconds by default) — and the daemon closes the session, waking no one. If the worker stays silent and doesn't reply, a safety bound (600 seconds by default) winds it down anyway.
- **`iapeer self-done`** — a self-call by a worker that has nothing to send: it frees the queue for the next task without waking anyone. The doctrine is "nothing to send — `self-done` instead of an empty reply".

This model keeps a stream of one-off tasks orderly: one worker per task, with no accumulation of parallel sessions and no empty wakes of the recipient.

## Replying to a human: the origin guard

An agent's reply to a human must land in the channel the human wrote from. The router enforces this mechanically: while the human's latest message to that agent is unanswered, a send targeting a *different* channel is held for a one-command confirmation (`iapeer confirm-send <id>`) instead of being delivered. Same-channel replies and initiative pass with no friction. The full contract — the armed-pair model, TTLs, `confirm-send` — is [18 — Origin guard](18-origin-guard.md).

## Internal notifier attribution

Trusted delivery origin is established on the local, in-process CLI path.
It is not accepted from public CLI flags,
MCP/Fleet input, trigger configuration, the message body, or its topic.

A new foundation-owned notifier hosting gets a random per-host capability
from its supervisor. Only its digest is saved alongside the current runtime
and supervisor process identities in the supervisor run directory. The
notifier must not pass the capability or descriptor to trigger/check children.
On a marked send it passes one bounded version-1 JSON frame on the per-child
FD 3 (EOF, at most 1024 UTF-8 bytes) with `version`, `origin`,
`correlationId`, and `proof`. The latter is the per-host capability and is
never put in an envelope, receipt, or log. `IAPEER_NOTIFIER_ORIGIN_FD=3`
opts in to the private path but is not evidence. The CLI verifies the pipe,
actual parent executable and birth token, live supervisor generation, and
capability. This additional proof is needed because an ordinary watch script
can `exec` a CLI and preserve the notifier parent PID. This is not a security
boundary against arbitrary code running as the same host user, which can
inspect or modify owner processes and state.

Only these classes are valid for v1: `notifier.lost_digest` (every relay of a
LostReporter digest), `notifier.trigger_forward` (watcher primary), and
`notifier.trigger_fallback` (user trigger fallback). Ordinary fire, alert,
reply, and separately generated notices remain unmarked. Any missing, stale
or invalid proof falls back to **the same single ordinary submit** without
metadata. An old runtime or supervisor simply continues making ordinary
deliveries until the next supervised launch with both sides updated. No
HTTP daemon is required to attribute a submit.

Attributed delivery outcomes add top-level logfmt fields `origin`,
`correlationId` and `deliveryId`. The notifier chooses one UUID for the
logical signal or digest; the core owns a separate ID for the original
submit. Subsequent custody/acceptance/resolution logs keep that original
`deliveryId` and preserve existing native receipt `id` and status fields.
A new native receipt created during internal redispatch may have a different
native `id`; it does not change the original trace ID. Independent notifier
submissions, including a fallback link, have separate delivery IDs.
Notification summaries are not attributed; when necessary the interruption
log emits one outcome per delivery so a monitor can distinguish mixed
origins without hiding primary failures. The v1 compatibility path refuses authenticated lost digests rather than
dispatching them to a model. Do not mix an old, unmarked notifier with a
new supervisor and expect attribution of past traffic.

### Notifier v2: durable submission, not escalation by another agent

The supervised notifier writes its outbox **before** sending. It uses
`iapeer notifier-prepare TARGET`, `notifier-submit TARGET --message-file -
[--topic TOPIC]`, and `notifier-lookup TARGET`. No sender/runtime override.
Each process receives the same authenticated FD 3 frame:

    {version:2, proof, origin, correlationId:workId, attemptId, untilMs,
     fallback?:personality, createdMs?:epochMs}

Only a primary (`notifier.trigger_forward`, timer or watcher) can nominate
an explicit fallback. A monitor (`notifier.monitor`, selected by the
trusted registration, not its topic) must supply createdMs. The other
origin is `notifier.trigger_fallback`. All IDs are lower-case UUIDs. V2
does **not** degrade to an ordinary send. Stdout is a single JSON verdict:

    {version:2,workId,attemptId,status,incidentId?,retryAtMs?,independentTarget?}

The submitter treats a lost reply as unknown, not as refusal. SQLite
`state/lifecycle/notifier-custody.sqlite` serializes writers across CLI
processes. Prepare is repeatable before submit. Lookup of a prepared
attempt durably fences it as rejected; no late submit can use that ID.
Absent history is unknown. A submit claims unknown before leaving the
transaction to call normal transport, with continuity and the final host
gate still in force. No second route is issued for a claimed work item.
An exact positive acceptance record can settle a lost reply. Accepted
means **kernel custody**, including a durable queue or pending native
receipt, never completion. The monitor is live only (15 seconds maximum):
no wake, composer/ephemeral backlog, held relay, fallback, or retry.
The gate ends at the first native input frame, not at the end of the turn.
It cannot retract started input. Tagged service receipts never launch an
operator or caller model. Late native user input settles the original ID
on the existing acceptance tick. A matching monitor receipt on the last
native Codex input excludes a post-limit continuation nudge.

For the supported Codex file-auth configuration, an account park is
scoped to workspace **and** subject. No identity secret is exported.
Overlapping refusals share an opaque incident UUID. The diagnostic index
`state/iapeer/notifier-incidents/<UUID>.json` records incidentId, identities
and [fromMs,untilMs); absence does not prove a healthy account. Timestamps
are epoch milliseconds. Other providers and ambiguous auth configurations
are not proof of account independence. A stopped primary before dispatch
may authorize its nominated non-ephemeral Codex alternate only with a
proven distinct key and no active block; revalidate before dispatch.
Unknown or common dependency never enables fallback. Only explicit
rejection with retryAtMs allows a later fresh primary attempt within its
original lifetime. Delivery TTL gates transfer to kernel custody, not
execution of an accepted FIFO job. An uncertain FIFO first-input claim
remains held for reconciliation, not resubmission. Never delete claims to
clear old cards. Direct human input keeps the ordinary selector, including
the pre-existing on-demand quota recovery policy.

For audit boundaries, reader bootstrap and notices see [19](19-notices.md).
