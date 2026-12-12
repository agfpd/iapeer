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
that fence, launchd-owned endpoints, ephemeral workers and structural runtimes
are not supported by these flags.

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
