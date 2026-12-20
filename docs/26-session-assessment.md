# Optional daemon session assessment v1

This extends [explicit session continuity](25-session-continuity.md). An offer
is a private native user turn, **not** an IAP message, work item, notification
to a human, or order to erase anything. No new memory layer, required handoff
format, task review, token-spending probe, notifier registration or cron job.
Only the agent can request a continuity transition. The operator's stop,
launchd ownership, provider custody and existing routing rules take priority.

## Activation boundary

Off by default. Relative paths here are under
`<IAPEER_ROOT>/state/iapeer/assessment-v1/`. The core never creates
`enabled.json`. The operator opt-in is `{"v":1,"enabled":true}` with an
optional IANA `timeZone`; omission means system local time. No valid opt-in,
no offers. No support for hiding the service turn is assumed of old clients.

Install compatible Web and Telegram readers **and writers** first, then the
core, still disabled. Deploy the approved global goal and the separate command
reference only by explicit host decision. After opt-in, start both bridge
writers with it (restart them if necessary). Only a naturally launched
supervisor supporting the assessment fence can qualify. Roll back by disabling
the switch, letting in-progress service turns drain and verifying normal topic
routing and idle state before reverting any binaries or bridges. Retain the
decision records; do not remove continuity custody or replay uncertain inputs.
A switch change is not an interrupt of an input already submitted.

## Evidence shared with the bridges

* Each authenticated human ingress updates the bridge's **in-memory** high
  watermarks before routing, media/STT processing or a possible delivery
  failure. Record the target by personality when known. A bridge is a single
  writer; preserve per-peer maxima over restarts, not the healthy interval.
  Core also timestamps direct natural callers at route entry, not only success.
* Each writer atomically replaces `ingress/{web,telegram}.json` on ingress and
  every 15 seconds (private directories 0700, files 0600). Schema:
  `{v:1,source:"web"|"telegram",updatedMs,healthySinceMs,lastUserMs,byPeer:{personality:ms}}`.
  All timestamps are UTC epoch milliseconds. Zero lastUserMs means none
  observed. Zero healthySinceMs means incomplete observation. Start a new
  healthy interval after a gap, polling outage, restart or publication failure.
  Loss of accounting must not impede a real message.
* A recent file is **not sufficient**. Each writer serves `web.sock` or
  `telegram.sock`, local Unix stream, same uid, 0600. One JSON request
  `{"v":1,"nonce":"<lowercase UUID>"}` plus LF, one JSON reply plus LF:
  the current in-memory snapshot with echoed nonce and current updatedMs.
  Reading it must not advance the heartbeat or health. Return unknown on a
  gap. This covers a failed atomic write leaving the previous healthy file
  intact. Both replies must match the files' user and health evidence.
  Stale files (>45s), missing/invalid evidence, replay, timeout (1s),
  unsupported active human channel, invalid zone or failed revalidation
  means skip. Probe before cold wake, again before submission and before
  autonomous parking from an offer.
* This is not a distributed lock over Telegram and Web. Silence is observed
  at bridge ingress, not while a message is in transit upstream. A new
  input after the final observation can overlap the turn. The ingress and
  wake locks serialize local delivery against transition commit; a newer
  owner watermark vetoes the old park. A late input is real work, never
  part of the service prompt.
* Before waking or submitting, core publishes `active/<runtime>-<personality>.json`
  with `{v:1,id,identity,sessionId,atMs,expiresMs,source}` and private recovery
  fields. Use only a matching native session and live interval. The native
  input starts with exactly `[iapeer assessment v1 id=<lowercase UUID>]` then
  LF. Not an embedded quote, tool result, or IAP body. Hide the assessment
  including its history, activity and gestures; retain real work, including
  a concurrent inbound and its reply. Use native turn/parent IDs where
  available, otherwise restore visibility at the real user boundary. A
  fleet diagnostic remains diagnostic. No success notices to the owner.

## Daemon decision and recovery

For a due Codex peer, a transient lsof failure (timeout, resource pressure,
signal or unclassified error including .184) can defer ordinary sleep until
the next supervision pass once per idle episode in this daemon. Log
`assessment-defer` with a closed reason. Retain no sample, lock, lease or
delivery across passes. Re-evaluate from scratch; never retry a submission.
Ambiguous rollouts do not qualify. New supervisors distinguish timeout,
missing executable, permission, resource and buffer errors; old codes
remain coarse until natural restart. No bridge or threshold change.

One existing supervision pass owns both the pre-sleep decision and the
window scan. Synchronous heal-at-wake defers ordinary idle reaps to that
pass when enabled. No catch-up queue. Exclude ephemeral and infrastructure
peers. Require a ready, unattached, quiescent exact hosting, settled delivery
and no pending local input, approval, blocked transition or provider hold.
A current native call footprint, not cumulative billing, is required:

* Codex: unique open child rollout, matching metadata/cwd, idle terminal
  turn, last token usage total. Resume by exact rollout session ID.
* Claude: child PID session record, matching cwd, native idle and terminal
  transcript, input including cache plus output. Resume by exact UUID.
* OpenCode: same launch/session, structural barrier and revision, native
  user and completed assistant timestamps, per-step input/cache/output/
  reasoning counters. Rebuild sample from native history on resume.

Below 100000 skip. Above 250000 offer only at the normal idle-reap boundary,
irrespective of the wall-clock window. For 100000–250000 inclusive require
positive routed work evidence at most 24 hours old (inclusive) for both
live and sleeping sessions, including snapshot retention. Local windows are
01:00–05:00 and 06:00–10:00, inclusive to the minute (05:00:59.999
and 10:00:59.999 are in; 05:01 and 10:01 are out). Never round the last
input time: require four full hours since the latest observed human input
to **this personality**, across runtimes (Web and Telegram `byPeer`, direct
natural route entry). A valid map without a prior entry records no observed
input. Other peers, global activity, bridge uptime, restarts and heartbeats
do not start or reset this clock. Missing or unhealthy evidence vetoes an
offer, not elapsed time. On recovery use the updated maxima immediately,
including delayed arrivals at bridge ingress. Apply the same rule at
selection, before cold wake and at final dispatch in both windows.

The daemon retains observed per-source maxima in `history/{web,telegram}.json`
across passes and restarts. A fresh valid map dropping or lowering a known
entry is actual regression: for that peer alone also require four hours
from first detection or restoration of the previous maximum, whichever
comes first. Repeated reads do not extend this guard. Health and live
confirmation remain mandatory. This guard cannot recover input never seen
by the daemon, or loss of both copies. Neither this guard nor the four-hour
rule applies to the >250000 before-sleep path.

Space dispatches by at least five minutes from actual
submission, not from slot labels. The supervision tick can make them later.
Do not start a backlog after either window. Skip refreshed contexts in the
morning; an inconclusive primary may use the reserve once. Revalidate at
dispatch, including after any boot.

For a sleeping candidate retain the measured native ID, terminal timestamp,
footprint and exact clean-park stamp. Start only with explicit exact resume,
no task/seed/topic. Recheck under the new supervisor's native fence. Never
fallback to --last, a cwd neighbour or a fresh context. A service-only wake
does not consume normal routing intent. For an incoming executor job the
usual topic set determines resume vs fresh; a different topic may supersede
only a proven service-only hosting. If safe ownership is not established,
the send fails explicitly rather than acknowledging the wrong destination.
Normal work takes priority over an assessment. At a proven service end,
restore sleep or discount its activity from the idle clock.

The prompt carries context size and idle time. If useful and safe the agent
can park using the existing --on-next-input command. A real overlapping input
may instead be handled in context or continued with --message per document 25.
A successfully completed assessment with no transition means keep. Silence
without positive terminal evidence is not a completed decision. Persist
decisions by endpoint, cwd and native session ID. Keep survives restarts,
morning reserve and later auto-sleep until another human input to that peer,
even a short acknowledgement. A different native session does not inherit
the refusal. Before submission persist pending custody and spacing; ambiguous
submission is not replayed. A five-minute assessment expiry is not a fresh
request. Never infer consent from timeout, failed preservation or a crash.

Use lifecycle.log: `ev=session-assessment` with assessment ID, initiative
(night includes the reserve; before-sleep is separate), context_tokens,
session_age_ms, idle_ms, since_previous_ms and result. Correlate with
session-continuity by assessment ID; independent requests remain agent.
No message bodies or token-saving estimates. Test with `bun run test`;
the assessment fixtures use byte readers, local sockets and recorded native
event shapes, not models. Human-visible continuity across multiple sessions
and the value of preserved nuances require real work, not a fixture.

Exact service resumes retain `ev=wake cause=attach` with `source=assessment`.
In lifecycle.log, `ev=assessment-skip` is **not** a submission count.
`stage=ingress-lock|wake-lock reason=busy` means nonblocking acquisition
lost contention, not a failed assessment or proof of who owns the lock.
These checks can precede window eligibility. Exceptions use `reason=error`
with a bounded error category, never raw exception text or names. Cold
resume skips also identify the preview and report the wake, native fence,
sample or offer check. A pending fence is not proof of a busy model.
An unsubmitted preview can return to sleep on reconciliation and wake
again after the five-minute attempt guard; this is not a submission retry.

With assessment enabled, an ordinary supervised idle reap that did not
save a night snapshot emits one `ev=assessment-skip stage=asleep` for that
identity, not an event per scan. The reason is the first failed snapshot
check (availability, readiness, fence, native measurement, token band,
work recency, idle marker or persistence), **not** an offer decision.
A refused offer can still produce a snapshot. Storage errors include only
a bounded error class. No new event for success, operator stop, ephemeral
reap or disabled assessment. As with all lifecycle logs, absence alone is
not proof of success (crash, rotation or unavailable log).

The fence operation is unchanged. New hosts may add an optional diagnostic
code. Only known codes and exact legacy errors map to specific categories;
older combined errors cannot distinguish their subconditions retroactively.
An unrecognized negative reply is classified by pending vs failed, never
logged verbatim. No host restart is required for compatibility.
