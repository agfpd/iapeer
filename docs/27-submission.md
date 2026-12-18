# 27 — Local queue handoff v1

A successful composer queue ACK (MCP or fleet) transfers custody, not
proof of receipt. The daemon and opt-in Telegram CLI share a durable FIFO
per destination personality (including explicit runtime sends), ordered
by admission commit. Normal immediate sends stay synchronous. No request
deduplication is implied for two independent legacy tool invocations.
The stateless worker FIFO, operator commands and router targets are not
new submission targets.

* Probe `iapeer submission --protocol` before enabling the bridge. Require
  version 1 and ready=true. Keep the choice sticky across restarts.
* `iapeer submit PEER --request-id UUID --message-file FILE [--topic T]
  [--runtime RT] [--attachment ABS]…`, then `iapeer submission UUID`.
  Same local cwd/profile and environment as send, no --from. The local
  operator and same-uid filesystem are trusted, not a remote API.
  Persist a lowercase UUID and immutable payload before acknowledging
  the upstream platform. Retry only that tuple after a lost response;
  a status miss can race the first writer. Do not fall back to send.
* stdout JSON requestId/state, optional reason/runtime/deliveryId. Exit 0:
  queued, sending, delivered, review or cancelled. Exit 2 not-accepted
  (invalid-input, invalid-target, attachment-invalid, unknown-id); 3 conflict.
  Anything else is indeterminate. Unknown owners do not see the record.
  A copied attachment becomes ordinary recipient-owned state. Terminal
  tombstones retain the digest, not an extra copy of the body or files.
* Only the head can run. A native uncertainty holds subsequent work.
  Operator-only adjudication after independent verification:
  `iapeer resolve-submission UUID --outcome delivered|cancelled`.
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
inflight state and backups have their own retention. Terminal rows retain
request ID, owner, destination, digest, timing/order, result/receipt and
bounded routing metadata. No TTL on dedup. No idle purge of undelivered
work. A crash before acceptance may leave an ordinary inbox copy.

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
   outbox. A late matching positive Codex acceptance can release the
   head automatically; an ACK, missing record or timestamp cannot.
   If a separate native acceptance case remains open, adjudicate that
   case too using the normal delivery procedure. If evidence is
   inconclusive, **keep review**. If proven received, use
   `iapeer resolve-submission UUID --outcome delivered`; to deliberately
   abandon the item use `--outcome cancelled`. Both clear the body,
   retain the decision and release the tail without a resend. An
   explicitly authorized new send is a different request.
3. The registered daemon polls the durable head. First it revalidates
   registry and routing, then uses normal continuity, wake, native
   acceptance and inflight paths. Composer jobs are tied to the original
   hosting; a replacement is not a retry target. A dead worker's unresolved
   claims enter review. The safety property concerns acceptance of input,
   not completion of a model turn, downstream effects or the order in
   which concurrent clients *started* their requests.

## Maintenance and recovery

The v1 updater closes claim and volatile MCP/fleet admission atomically,
then waits up to 90 s for active tool routes, supervision and sends.
Timeout aborts before replacing bytes. It is not a drain of every process
on the host. The local Telegram verb can still commit. During the socket
gap the bridge must retain requests not yet acknowledged and reconcile
by UUID. No transparent legacy tool retry on disconnect. After a swap
the daemon must pass health checks and register a new worker generation.
Failure leaves dispatch paused; recover via a compatible
`iapeer update --foundation-only --force` or `iapeer rollback`. Restarting
a worker is not itself permission to clear a maintenance pause.

For the **first** migration from .181 there is no barrier in the old
binary. Arrange the operator window: stop new legacy senders, keep upstream
updates unacknowledged, allow old sends to finish, reconcile every queued
acceptance and unknown outcome, isolate the bridges through the restart.
Do not infer drain from silence. If the first v1 cannot start, keep the
upstream paused. From the installed v1 CLI run `iapeer rollback --legacy-offline`
only under that same operator isolation, after checking the .prev
provenance. This exceptional path preserves the journal frozen; it is not
a downgrade of queued jobs. If the CLI itself cannot run, recover a known
good published binary through the host's independent maintenance path,
without deleting state. Use only the bridge's explicit legacy-new-only
mode for **new** inputs after reconciliation. Do not bypass unresolved v1
work in the same conversation. Once a compatible worker is restored,
check daemon version, health, bridge identities and outstanding jobs.
`iapeer resolve-submission --resume` releases an abandoned pause only for
a live same-version idle worker without a live updater; use after these
checks. Verify `submission --protocol`, resume v1 and reconcile the original
IDs. This does not release review items.

## Reproduction (macOS, Bun, sandbox only)

Run `IAPEER_TEST_SANDBOX=1 bun scripts/proof-submission.ts --baseline`
with tag v0.4.182 locally, then the same command without `--baseline`.
The negative control verifies a queued fleet ACK followed by failure on
shutdown and no paste after clearing the draft. The candidate exercise
compiles two distinct **fixture** versions locally, swaps in a temporary
root, uses a real daemon, MCP, fleet, CLI, supervisors and a byte-reading
fake Codex. It injects installation source and daemon cycling instead of
npm/launchd. It checks receipt order in native history, not HTTP response
order. It also withholds one receipt and checks that a restart cannot
repeat it or advance its tail. This is not a live launchd activation test.
