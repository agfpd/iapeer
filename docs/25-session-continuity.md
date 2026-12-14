# Explicit session continuity

The no-argument `iapeer self-fresh` keeps its eager restart and existing launch seed.
From a supervised agent session:

- `iapeer self-fresh --on-next-input` retires the current hosting and reserves a
  fresh, unseeded wake for the next routed work input to that endpoint. It is not
  an operator stop, and maintenance notices, background wakes and attach do not
  spend the reservation. An explicit operator `new` can override parking.
- `iapeer self-fresh --message '…'` asks the daemon to save a one-off first
  message before retiring the old hosting. The fresh session receives this text
  instead of `initial_prompt`. If one started, unfinished IAP input is proven,
  the private transition record contains its original text, sender runtime,
  topic and recipient-owned attachment paths. The new session is told to use
  that record for context and reply to the original endpoint, not to rerun the
  original input. The original conversation and transcripts are not modified.

The transition is refused when work is unaccounted for, another input or approval
is pending, or an operator is attached. It is not a way to interrupt arbitrary work. The
daemon accepts the new flags over its local Unix socket only; the supervisor
fences the exact old hosting during the transition. Older supervisors without
that fence, launchd-owned endpoints and ephemeral workers are not supported.
OpenCode has an additional native input fence described below.

The first input starts with the reserved machine header
`[iapeer continuation v1 id=<UUID>]` followed by LF and the continuation text,
not a new human IAP envelope. Transcript observers must classify this header
only at the beginning of the entire native user input, before extracting any
quoted IAP envelopes. The same text inside a normal envelope does not change
its origin. A regular cold IAP input can be preceded by `initial_prompt`, and
Codex may append its native delivery receipt after either type of input.
Telegram/web replies use the normal explicit sender runtime.
There is no success notification to the owner. Maintenance means an input from
the foundation's `core` identity or an internally marked core notice; no
inspection of message bodies is used.
The existing synchronous delivery deadlines still apply to a new routed input;
if a boot cannot be completed, a refusal is not an acceptance of that input.

## Review procedure

Use an isolated daemon root and a disposable Claude or Codex endpoint with a
test-only `initial_prompt` marker. Compare `delivery.log`, `lifecycle.log`,
supervisor generations, and the native transcripts, not just CLI exit codes.

1. Park a quiet endpoint. In `ev=session-continuity`, observe `closing` then
   `parked` for the old generation. There must be no new native session and
   no `.stopped` flag. Try a maintenance wake; then send one normal input
   with a recognizable token. Verify `park-consumed` and that the token is
   the first user input of a different generation, without the launch seed.
2. Send a distinct input with an attachment and topic from Telegram or web.
   While it is still the only started, unfinished IAP input, have the peer use
   `--message` to finish the answer. Compare the old input with the
   `<identity>.continuity-<ID>.original.json` snapshot under
   `state/lifecycle` (which includes the durable attachment path).
   Verify `sending` then `delivered`, exactly one continuation as the first
   new native input, no replay of the original, and exactly one substantive
   reply in the original channel and topic. Verify no second human input row
   or restart banner on the actual bridge. Also send an independent input
   across the close window; it should be handled once, after the continuation
   if retirement was already sealed. If newer work reached the old session
   first and is still outstanding, the transition must refuse, not discard it.
3. Inject a write failure before retirement and confirm the old hosting
   survives. Restart the daemon before retirement and before/after submit.
   A prepared transition can recover only for the same hosting with unchanged
   input and transcript evidence; a different generation or missing retirement
   receipt cannot authorize a fresh continuation. A dead daemon's wake/ingress
   lease can delay recovery until its stale timer expires.

`sending` without a later receipt, or `uncertain`, means submission may have
crossed the native boundary. Check the continuation marker in the new native
transcript and the native acceptance store (`iapeer delivery list`
where applicable); do not resend merely because the match is absent. A definite
boot failure before submission is logged as `boot-failed-before-submit` and
blocks automatic retry. An operator can explicitly replace a blocked or
uncertain transition with `new`.

### Isolated native/Web proof

The stand uses a real native TUI and the selected Web router over loopback,
with a deterministic local model server. It subscribes to both Web SSE streams
before ingress, checks the stored chat and turn history (including
`scope=sessions`), and writes only the selected native input rows and proof
events to the artifact directory. It does not copy account credentials or
preserve the temporary HOME.

```sh
scratch=$(mktemp -d)
bun build --compile src/cli/index.ts --outfile "$scratch/iapeer"
codesign --force --sign - "$scratch/iapeer"
bun scripts/proof-continuation-web.ts --runtime codex --bin "$scratch/iapeer" \
  --web-cli "$HOME/Projects/web-runtime/src/cli.ts" --artifacts /tmp/continuity-proof/codex
bun scripts/proof-continuation-web.ts --runtime claude --bin "$scratch/iapeer" \
  --web-cli "$HOME/Projects/web-runtime/src/cli.ts" --artifacts /tmp/continuity-proof/claude
```

For the negative control use the same Web parser and disable only the anchored
continuation-header check in a disposable Web checkout; pass its CLI and
`--expect-phantom`. The control must still attribute the genuine relay input.
Check the parser's verdict on the actual native row separately from Activity:
turn-window/rebind heuristics can mask an incorrect parser result.
An older Web parser that does not read Codex's
`event_msg/item_completed/UserMessage` cannot be used as evidence that the
quote was suppressed.

## Supervised OpenCode

The OpenCode adapter uses the same transition store, Unix control endpoint and
retirement receipt, but not PTY input acknowledgement as proof of IAP input.
The old supervisor holds its input/attach gate and obtains a lease from the
core-owned OpenCode plugin. The plugin checks pending native work and approvals,
and seals the same launch, session and input revision before retirement. A
prepared transition cannot retire a replacement generation. A hosting with
direct PTY input since launch is conservatively refused: the PTY byte count does
not prove a native submit or establish which message it submitted. Use ordinary
routed IAP for a continuity-managed hosting. The gate does not claim ownership
over a separate or externally attached OpenCode server.

An idle plugin can park or accept a one-off first input. A busy one may accept
a continuation only with a single outstanding native input that matches a
started IAP in this hosting's ledger. Existing hosting generations without the
new gate or exact custody are not force-replaced. Native approval and other
pending input block retirement. In OpenCode 1.19.3 the native chat hook runs
before user persistence; pending work is checked both at acquire and at seal.

The first input uses a one-use native allocation. Foundation checkpoints the
new launch, native session and message ID before submit, including for the
first ordinary IAP after a park. Acknowledgement requires the durable native
user metadata and its text part. On ambiguity, a matching journal record settles
the checkpoint; a missing or rotated-away record is not a negative receipt.
Neither the original input nor the continuation is resent. Old and replacement
processes with identical input text do not share proof. The public command and
envelope are unchanged; bridges continue using the existing v1 leading header.

For an isolated native proof, use an installed OpenCode binary and a seed
config containing the native plugin package (no provider credentials are
copied):

```sh
bun scripts/proof-opencode-continuity.ts /path/to/compiled-iapeer \
  /path/to/opencode /path/to/seed-config /path/to/evidence \
  /path/to/compatible-web-runtime/src/cli.ts
```

Omit the last argument to check only parking and routed first input. The Web
pass uses the actual loopback Web bridge and native Bash tool with a local
model stub. For an ACK-cut contrast, use a separate test binary whose sole
change is to withhold the continuation deliver reply after `await persisted`;
pass `--ack-cut` after the Web CLI argument. The stand restarts the daemon while
`sending` is durable and checks that the new native input occurs only once.

## Autonomous decisions (stage 2; not enabled by installing these docs)

No scheduler, mandatory review, memory format, or new agent tool. At activation
the host operator can add the following **verbatim goal** to the global
`~/.iapeer/IAPEER.md` (layer 2). The command reference below is separate;
it can travel in a global `fragments/*.md` (layer 5). Neither file is written
by this change. Both are composed at launch, not injected into a live turn.

> Поддерживай естественную непрерывность общения и работы независимо от границ сессий. Самостоятельно распоряжайся своим контекстом и памятью. Обновляй сессию, когда это принесёт существенную пользу дальнейшей работе. Учитывай ценность накопленного контекста и стоимость его восстановления. Смена сессии должна оставаться незаметной для собеседника.

Command reference for agents:

> Чтобы закрыть сессию до следующего рабочего входа, используй `iapeer self-fresh --on-next-input` последним действием. В текущем ходе парковка может дождаться его завершения и отмениться при новом входе. Чтобы сразу продолжить в свежей сессии, используй `iapeer self-fresh --message '…'` с разовым текстом продолжения. При отказе оставайся в текущей сессии; вызов без флагов не заменяет эти режимы.

The CLI needs the supervisor's generation in `IAPEER_HOST_TOKEN` and a matching
fence. A pre-0.4.173 hosting cannot acquire these by upgrading the daemon.
The stage-2 supervisor also supplies child-bound native metrics and, for
deferred park, the Codex rollout or OpenCode last user ID. Missing evidence is
not inferred from a neighbouring transcript. Older hosts gain these capabilities
on their next natural launch.

A park from inside one proven started work input is a **conditional intent**.
Waiting for the tool caller's own native completion before returning from the
CLI would deadlock. Instead the daemon returns after accepting the intent,
without claiming the input or holding a fence. For up to 60 seconds it waits
for positive completion evidence. Before committing it reacquires both locks
and the native fence, checks the same hosting, input sequence and transcript
(OpenCode: launch, session and last user message), and repeats the normal
eligibility, approval and custody checks. Changed input, ambiguous evidence,
timeout or daemon death before commitment leaves no durable park authorization.
After commitment normal durable recovery applies. A quiet park remains immediate.
There is no general permission to retire an unfinished work input.

A delivered continuation cannot itself authorize a further immediate
continuation. This guard survives daemon restarts. A new external routed work
delivery or a distinct proven started work input breaks the chain; a maintenance
notice, self-send or a mere queue acknowledgement does not. No cooldown or
per-day limit. The legacy no-argument command is unchanged.

Read `ev=session-continuity` in lifecycle.log by transition ID, **not** by
counting rows. `source=self-fresh` names the mechanism. `initiative=agent`
is the only producer here; `night` and `before-sleep` are reserved for later
daemon-owned evaluations, not agent-supplied flags. `decision=park|continue`
records the choice; `result` records its progress or outcome, including
`awaiting-turn-end`, `park-cancelled`, `loop-blocked`, `parked` and `delivered`.
An unrequested decision to stay is not observable and requires no acknowledgement.
`session_age_ms` is based on the native session start, not `old_age_ms`
(hosting age). `since_previous_ms` measures between committed requests for
this endpoint, skipping cancelled attempts. `context_tokens` is the latest
native call footprint, not cumulative spend: Codex last usage total, Claude
input including cache plus output, OpenCode input/cache/output/reasoning.
It is a sampled value, not a live tokenizer or a scheduling signal. Missing
samples are `unknown`, not zero. No continuation text is logged.
