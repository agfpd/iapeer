# 27 — Bounded local queue handoff v2

A successful composer queue ACK (MCP or fleet) transfers custody, not
proof of receipt. The daemon and opt-in Telegram CLI share a durable FIFO
per destination personality (including explicit runtime sends), ordered
by admission commit. Normal immediate sends stay synchronous. No request
deduplication is implied for two independent legacy tool invocations.
The stateless worker FIFO, operator commands and router targets are not
new submission targets.

* Probe `iapeer submission --protocol` from the registered Telegram owner.
  Require version 2, ready=true, pin storeId (UUID) and reconcile maxAccepted
  (per owner, starts at zero, includes definitive rejections). Stop and alert
  on store change, missing history or counter divergence. Never reset either
  side independently. One durable allocating writer per owner.
* `iapeer submit PEER --request-id ID --store-id UUID --message-file FILE
  [--topic T] [--runtime RT] [--attachment ABS]…`, status via
  `iapeer submission ID --store-id UUID`. Same cwd/profile as send. Persist
  source, bytes, immutable tuple and ID before first attempt. ID =
  v2:N:lowercase-uuid; N canonical decimal safe integer, exactly maxAccepted+1
  at admission. Never reuse N. Serialize first admissions through definite
  acceptance or rejection; independently poll existing work and release
  terminals even under pressure. Never fall back to send. 16000 UTF-16 units,
  20 attachments, each at most 20 MiB for submit; encoded job <=256 KiB.
* JSON requestId/state plus optional reason/runtime/deliveryId. Exit 0:
  queued/sending/review/delivered/cancelled. Exit 2 not-accepted: invalid-input,
  invalid-target, attachment-invalid are durable terminal rejections for valid
  v2 IDs; unknown-id on status is a miss which can race admission. Retry only
  the same uncertain tuple. Exit 3 conflict: stop and reconcile. Exit 4 expired:
  forgotten or fenced ID, never executed again; outside release reconciliation
  stop and alert, never silently discard or renumber. Exit 5 retryable/capacity:
  no **core admission ACK**. Keep the bridge's durable input, warn, back off
  and retry the same ID. This is independent of Telegram polling: the bridge
  can advance the upstream offset after its own durable local commit, before
  attempting CLI admission. If the bridge spool cannot commit, it must not
  advance that offset. Continue status and release during pressure. Exit 6 blocked
  (sequence/store-id): stop and reconcile. Other errors are indeterminate.
* After committing a terminal result locally persist a release obligation:
  repeat status with --release until the terminal result or expired. Release
  does not change nonterminal state. Only released terminals and internal
  terminals (no external client) can be evicted oldest completion first.
  A lost reply cannot authorize eviction. A missing old v1 UUID is fenced;
  no new UUID-only admissions. No independent replay for MCP/fleet.
* Only the earliest queued/sending item per destination can run. A held
  composer stays in that FIFO. **Review is separate custody**, not a
  scheduling barrier, including pre-upgrade and worker-lost reviews. Poll
  them independently; admit later inputs in order. Never release, renumber
  or resubmit a review. Older v2 workers will block again on rollback.
  A positive pre-input refusal permits one re-selection under the same
  requestId and sequence, preserving all hosting constraints. No retry on
  an ambiguous boundary. A review runtime denotes the attempted endpoint,
  not the recipient of a separate failover state-review (docs/23).
  Operator notices contain references, not instructions to repeat work.
  Operator-only adjudication after independent verification:
  `iapeer resolve-submission ID --outcome delivered|cancelled`.
  Neither action sends anything. No deadline authorizes replay.
* A compatible update or rollback stops new claims, waits for active sends
  to settle, and leaves unstarted work on disk for the next worker.
  First migration from an older binary requires a coordinated maintenance
  pause and manual reconciliation. Legacy direct CLI sends, interrupted
  external clients and arbitrary host failure are not transactional.

## Operator runbook

`~/.iapeer/state/lifecycle/submission-v1/queue.sqlite` is private mutable
state, never a cache. Keep it on the same healthy local volume and under
the same UID on both versions. Neither copying a stale database back nor
removing a lock by hand is safe. The owner key is the registry-resolved
bridge address. Payload equality covers the bound source and destination
directories, addressing, text, topic and content-addressed attachment
paths (basename + SHA-256). Keep the original attachment until acceptance.
The spool is the usual recipient inbox, **not** another archive in this
database. Existing native transcripts, acceptance records, ordinary
inflight state and backups have their own retention.

The 64 MiB limit is on logical queue file lengths, not
filesystem free space, allocation units or snapshots. Ordinary routeSend
recipient copying before route selection is outside this budget. No TTL
on unresolved work. External disk exhaustion still requires restoring space.
A crash before acceptance may leave an ordinary inbox copy.

Every writer checks SQLite DELETE mode, 4096-byte pages, a 3072-page
ceiling (12 MiB including indexes, counters and free pages), memory temp
storage and disabled cache spill. Budget 14 MiB each for the rollback
journal and statement scratch, 20 MiB for the single submit stage, 4 MiB
margin. Only one writer can stage, and only after provisional admission.
The next writer reuses a crash leftover; worker startup removes it. No
online vacuum or database copy. Dequeue verifies inbox hashes in place.
The admission estimate reserves 64 pages shared, 12 pages per unresolved
job (bounded result, hold and index updates), plus encoded payload pages.
On pressure, reclaim eligible batches in completion order (admission order
for imported v1 terminals with unknown completion time). The file need not
shrink. Unreleased external terminals, disputed work and permanent owner
watermarks can exhaust admission space. Restore bridge reconciliation,
settle disputes using evidence, or stop; never discard these rows manually.

From a local operator terminal outside a peer environment:

1. `iapeer resolve-submission --list` lists outstanding jobs in commit
   order without bodies. Match `requestId` in `logs/iapeer/delivery.log`
   (`ev=submission`). `queued` behind a draft stays queued, including
   after restart. `reason=composer-wait` is a one-shot warning after
   `IAPEER_COMPOSER_QUEUE_TIMEOUT_MS` (120 s default), **not** a deadline
   to force delivery. Ask the person typing to finish or clear the draft.
   Do not kill, blindly press Enter or write into their terminal. The
   detector uses the existing attached/viewport signals; no guarantee
   against simultaneous raw PTY input outside that observation.
2. `sending` covers the claim through the result write. Never resolve
   a running send. For `review`, compare deliveryId with native user
   input, the exact session, `iapeer delivery list` and the sender's
   outbox. A late matching positive Codex acceptance can settle the
   review automatically. For new unconfirmed Claude inputs with a unique
   task marker, the worker also compares the stored SHA-256 of the actual
   first input (including the launch seed, never reconstructed from a later
   profile) or warm envelope against complete native user or queued-command
   inputs. Only CR, outer whitespace, the final task-marker line break
   before the closing msg tag, and one complete native pasted_content
   wrapper are normalized. The probe checks 1 MiB tails of two recent
   transcripts. No inference from a timestamp, an ACK, absent evidence or
   a legacy review without a binding. A separate state-review is not a receipt.
   The worker cycles reviews independently, one per tick. Unsettled cases
   appear on the operator board as submission-review (native-pending has
   a two-minute grace from admission). One alert per outstanding ID per
   worker lifetime, not renewed on board expiry. Check current status
   before acting; the durable list outlives the notice.
   Retry is recorded as queued/retry-before-input, then review/refused-before-input
   if refused again. Worker metadata does not change the admission digest,
   pin, watermark or release obligations.
   If a separate native acceptance case remains open, adjudicate that
   case too using the normal delivery procedure. If evidence is
   inconclusive, **keep review**. If proven received, use
   `iapeer resolve-submission ID --outcome delivered`; to deliberately
   abandon the item use `--outcome cancelled`. Both clear the body,
   retain the decision and do not affect the live FIFO. An
   explicitly authorized new send is a different request.
3. The registered daemon polls the durable head. First it revalidates
   registry and routing, then uses normal continuity, wake, native
   acceptance and inflight paths. Composer jobs are tied to the original
   hosting; a replacement is not a retry target. A dead worker's unresolved
   claims enter review. The safety property concerns acceptance of input,
   not completion of a model turn, downstream effects or the order in
   which concurrent clients *started* their requests.

## Maintenance and recovery

For .183 and Telegram .20 use the [offline transition runbook](28-submission-upgrade.md).

Only v2-to-v2 swaps use the automatic maintenance barrier. For .183/.20
stop ingress and drain BOTH stores (including uncertain inputs, reviews and
claims), stop old writers, test on an isolated copy, keep a coordinated
offline backup. With old worker unregistered and no pause explicitly run
`iapeer resolve-submission --upgrade-v2` from the new binary offline. Do
not use the .183 online updater for this transition. A fresh empty store
starts at v2. Start the v2 worker and verify the bridge probe before ingress.
Migration fences old SQL writers. Abort before migration if too large,
busy or unresolved. No downgrade to .183/.20 after switching; recover
forward with compatible binaries and the same journals. Never restore
a stale counter or clear a pause to bypass an uncertain delivery.
`iapeer resolve-submission --resume` requires an idle same-version live
worker and an abandoned maintenance pause.

## Reproduction (macOS, Bun, sandbox only)

Run `IAPEER_TEST_SANDBOX=1 bun test src/daemon/submissionBudget.test.ts`
for turnover with a 128-page main database, capacity, release, replay,
attachment integrity and injected SQLITE_FULL. Run
`IAPEER_TEST_SANDBOX=1 bun scripts/proof-submission-budget.ts` for
real .183 writer fencing and SIGKILL with a full-size stage. Add
`--stress` for 5,000 submissions at production settings, filling to
backpressure, settling, releasing and retrying. The reported file peak
samples committed states, not the transient journal high-water mark.

Run `IAPEER_TEST_SANDBOX=1 bun scripts/proof-submission.ts --baseline`
with tag v0.4.182 locally, then the same command without `--baseline`.
The negative control verifies a queued fleet ACK followed by failure on
shutdown and no paste after clearing the draft. The candidate exercise
compiles two distinct **fixture** versions locally, swaps in a temporary
root, uses a real daemon, MCP, fleet, CLI, supervisors and a byte-reading
fake Codex. It injects installation source and daemon cycling instead of
npm/launchd. It checks receipt order in native history, not HTTP response
order. It also withholds one receipt and checks that after restart the
uncertain input is not repeated but its successor is delivered. This is not a live launchd activation test.
