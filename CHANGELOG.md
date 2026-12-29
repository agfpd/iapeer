# Changelog

All notable changes to **@agfpd/iapeer** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> The public repository begins at the **Initial public release (0.2.98, 2026-06-18)**.
> Versions before 0.2.98 predate the public repo (private development) and are not itemized here.

## [Unreleased]

### Native Web dialogue for supervised Codex (0.4.192)

- One Codex owner, the real terminal UI and Web start/steer on the selected
  parent. Native receipts are separate from model input. Telegram, other
  IAP callers and Claude/OpenCode keep their existing delivery formats.
- Added a bounded public event cursor, durable mode decisions, retirement
  barriers and verified migration of sleeping embedded CLI dialogues.
  Read the [protocol](docs/30-web-dialog.md) and
  [transition and rollback guide](docs/ru/30-диалог-web.md) before updating.

### Submission v2 — offline transition required for existing v1 stores

- Bound queue files, protect late retries with owner counters, and retain bridge
  receipts until release. Old writers are fenced. The downloaded installer
  refuses v1 before replacement; see [the operator runbook](docs/28-submission-upgrade.md).
- Wait for in-flight worker leases on shutdown before unregistering.

### Fixed

- **Codex resume with a paused goal.** Unattended resume keeps the goal paused
  and accepts the first Web or Telegram input in the original thread. Web
  status also resolves interrupted preparations when the journal proves
  dispatch never began. Neither path resends the message.
- **Fleet follows the peer's own Codex turn.** Subagent rollouts and their
  copied history no longer start or end a peer's turn or raise a false mute
  notice. The watch also recovers turn markers behind large tool outputs.
- **Codex inflight notices follow the receiving turn.** Check the local receipt,
  native session and turn for each input. Repeated envelopes and subagent copies
  no longer obscure a completed turn or settle interrupted work. Existing hosts
  need no new supervisor protocol or state migration.

- **Codex usage limits exclude the same account across peers.** A positively attributed
  ChatGPT usage refusal parks automatic endpoint selection until the stated reset, without
  inventing unfinished tasks or continuation nudges. Different users/accounts and unknown
  authentication remain independent. `account-park` / `account-park-cleared` lifecycle events
  expose the hashed identity, reset and affected peers; live acceptance awaits a natural limit.
- **Failover review receipts retain the rejected proof condition.** `reviewReason` distinguishes
  model/tool work, oversized or incomplete evidence, ambiguous setup and uncertain dispatch,
  rather than requiring a manual transcript reconstruction. Replay safety is unchanged.

- **Verify catches declared but unwired core MCP endpoints.** Claude/Codex checks now report
  missing, disabled or malformed persistent core server configuration independently of domain MCP
  parity, including in `--json` (`runtimeWiring`). OpenCode's launch-time injection is not a false
  alarm. Empty runtime scope folders and non-directory entries no longer auto-declare endpoints.
- **Documentation no longer lists OpenCode, the browser console or Telegram approvals as unbuilt.**

- **Operator delivery resolutions release caller custody.** A closed case sends one final
  caller-only acceptance event with `operatorResolved: true` and the audited `resolution`.
  Its durable notification checkpoint is separate from native acceptance notices. Consumers
  release custody without fallback, including manual `failed`; closed pre-upgrade cases are
  notified after restart. Operator channels remain silent.

- **Codex startup drafts are not delivery-ready.** Cold and warm sends reject provisional
  composers before paste; slow `account/read` cannot swallow a message before bootstrap fails.
  Proven pre-paste refusals retain synchronous sender fallback; ambiguous post-paste cases still
  never authorize replay. Prepared/sending checkpoints distinguish the two boundaries.
- **Acceptance cases have an operator closure and no periodic message reminders.**
  `delivery list` and `delivery resolve <id> delivered|failed|dismissed --reason <text>` expose and
  close cases durably, with audit metadata. Immutable resolution checkpoints override concurrent
  writers and prevent inflight replay; unresolved alerts are once per outcome rather than every
  30 minutes. Manual closure does not itself resend a task or invoke fallback.

- **An operator `stop` of an always-on channel is durable.** It used to be a bare `launchctl bootout`:
  the plist stayed loaded-able and not disabled, so the host monitor read it as
  `gone-without-disable` and an SRE peer re-bootstrapped it (26.10.2026: a stopped voicetalk channel
  captured the room mic again). `stop` now sets the C1 stop flag (`list` shows ✕) and
  `launchctl disable`s the label before bootout; launchd then refuses any `bootstrap` and skips it
  at login. Re-provision (`create`/`init`/`update-runtime`) reports `stopped` instead of loading it;
  the update-runtime restart skips a stopped peer (`skipped-stopped`) instead of stop→start lifting
  the stop. Only `start` clears both marks. `remove` drops the disable override with the channel.

- **Hosted hard teardown reclaims PTY-owned subprocesses, not only the runtime root.**
  `self-fresh`, stop and reap snapshot ancestry before killing the runtime, including stdio MCP
  launchers in separate process groups. Start-token and controlling-terminal checks exclude reused
  PIDs, unrelated processes and detached/shared daemon branches. An isolated real-Codex proof and
  hermetic regressions cover old-tree exit, fresh MCP calls and sentinel survival. Already-orphaned
  processes and shared-backend thread shutdown remain outside this bounded cleanup.

- **macOS executable signatures are checked before activation.** Runtime packages
  must strictly verify compiled and copied staged binaries, repair invalid trusted
  build artifacts with ad-hoc signing, and re-verify before binary/manifest publication.
  A lightweight `@agfpd/iapeer/install-signature` helper implements the gate. Foundation
  install and rollback now sign/verify the staged inode before replacing the binary;
  runtime install/update also verify installed launchers before provisioning/restart,
  even when the package/version is already current. Foundation update also verifies
  its installed binary before activation, including same-version stale-daemon healing.
  Valid signatures are preserved;
  failed repair never licenses activation of invalid code.

- **IAP attachments now transfer ownership instead of forwarding fragile source paths.**
  Every `send_to_peer`, `iapeer send`, and Fleet API send copies regular-file sources
  into the target peer's durable, content-addressed foundation inbox before an
  envelope can be accepted. The recipient can read or forward the copy after the
  sender deletes `/tmp` or otherwise removes the source. Copies live for the
  recipient peer's lifetime and `iapeer remove` purges its inbox.

## [0.4.167] - 2026-11-06

### Fixed

- **Ephemeral FIFO survives provider failover between runtimes.** Eligible tasks share
  the default queue, while legacy and exact-addressed queues drain under one personality
  lock and execution slot. An excluded endpoint's pending tail can run on an available
  fallback before newer work, without waiting for the source quota reset. Exact queues
  retain their routing and remain readable by the previous binary on rollback.
- **Pinned-task barriers are visible instead of silently delaying later work.** Older
  exact tasks retain strict FIFO priority, including active jobs parked after idle-reap.
  Senders receive `pending` with a reason; CLI send and `delivery list` expose the barrier.
- **Failover redispatch retains the original FIFO position.** Custody carries the queue's
  nanosecond order across hops (legacy receipts use original router send time), so an
  unstarted transfer or state-review request does not fall behind an already pending tail.
  Lifecycle drain records expose source identity/seq, selected runtime and ordering metadata.

## [0.4.166] - 2026-11-06

### Fixed

- **Limit-resume waits for an active account limit as well as the endpoint reset.**
  A stale endpoint deadline after an owner's early quota reset no longer wakes a session
  before the current account reset or consumes a nudge attempt. Existing endpoint grace
  remains unchanged; cleared, different and unknown accounts do not delay continuation.
  Regression tests cover both deadline orders and the account-reset boundary.

## [0.4.25] - 2026-06-22

### Fixed

- **`connect telegram` now eager-reindexes the registry** (#1). `interface bot` merges
  interfaces.telegram into the per-cwd profile (source of truth), but the derived registry
  (peers-profiles.json) is a projection that only refreshed on specific verbs — so until
  then the peer's telegram FACE was invisible to the sender-guard (`hasTelegramPresence`
  reads the REGISTRY passport), **blocking the peer's outbound telegram** (observed live:
  impact-finder "no telegram face"). connect now calls `reindexFromLocals` after a
  successful `interface bot` (best-effort), so the face lands in the registry immediately —
  no manual `iapeer verify --fix`.
- **Launchd-revive delivery retry** (#2): a MISS on a launchd-managed target — which the
  daemon can't wake (H4) but launchd KeepAlive revives in ~1s — no longer fails terminally
  in ~16ms. During a router restart (on `connect` / `iapeer update`) an in-flight delivery
  was lost (observed: `natalya→arthur ok=false ms=16` mid-restart — a message to a HUMAN).
  routeSend now retries-resolve for a bounded window (`IAP_LAUNCHD_REVIVE_GRACE_MS`, ~4s)
  and delivers the instant the target revives; it re-resolves each poll (verify-before-act,
  so the ok reflects a CONFIRMED delivery — no false-OK), and a genuinely-down peer still
  fails LOUD and retryable (never silent). `isLaunchdManaged` injected via deps (no
  transport→lifecycle coupling).

## [0.4.24] - 2026-06-22

### Fixed

- **`iapeer connect telegram <peer>` (and the `enable telegram` alias) no longer fails for a
  peer whose personality isn't a valid Telegram @username** (e.g. a hyphen: "impact-finder").
  connect passed the PERSONALITY as the bot @username to telegram-runtime (which keys bots by
  `<bot-username>`), so a hyphenated personality was rejected ("must be a telegram @username").
  The bot @username is TOKEN-derived (set in @BotFather), never the personality. connect now
  resolves it from the token via Telegram **getMe** and uses that for `bot add` / `interface
  bot` / storage; the human still owes only the token. An invalid/unreachable token fails
  early with a getMe-rejected message. (The getMe lives in the telegram-glue module
  `connect/index.ts` — the foundation core stays Telegram-API-free.)

## [0.4.23] - 2026-06-22

### Added

- **`iapeer enable telegram <peer>`** — a discoverability alias for `iapeer connect telegram
  <peer>` (give an existing peer a Telegram bot face). A layperson reaches for "enable
  telegram", not "connect"; both now work and route through the same flow (bot add →
  interface → router restart; asks only the token). telegram is a CHANNEL, not a marketplace
  plugin, so the alias routes to the connect flow, not `enableCapability`. The `connect`
  help line documents the alias. No telegram-runtime change (the mechanism already worked) —
  purely CLI discoverability.

## [0.4.22] - 2026-06-22

### Added

- **`iapeer live-runtime <peer>`** — prints the peer's CURRENT live runtime: the
  freshest-pane-log among its **pid-alive** supervisor sessions (a peer can be alive on
  more than one runtime at once — a `/codex` flip can leave the old session running
  alongside the new). This is the authoritative, real-time signal for "what runtime is
  this peer running right now" — NOT `default_runtime` (only the wake-default) and NOT a
  `.session` wake-record (alive-filtered only on a supervise-tick latency). Exit 0 + the
  runtime on stdout when one is live; exit 1 + no output when none is alive. For external
  consumers (e.g. telegram-runtime's typing/tool-use indicator) that must resolve the live
  runtime of a peer running on a non-default runtime, instead of inferring it. Exposed as
  `resolveLiveRuntime` (transport).

## [0.4.21] - 2026-06-22

### Fixed

- **`iapeer remove` of an always-on peer no longer leaves an orphan launchd plist.** An
  infra peer (notifier/telegram/voicetalk) has a `com.iapeer.<p>` plist with KeepAlive;
  `remove` dropped only the registry record, so launchd kept relaunching `iapeer run-infra
  <p> <rt>` against the now-deleted record → crash-loop (the SRE peer alerted
  "gone-without-disable"). `remove` now boots out + removes the **foundation-owned** plist
  BEFORE the registry remove (closing the crash-loop window), and the **H4 fleet-guard**
  refuses a FOREIGN persistent-peer plist (`--force` drops only the registry record and
  leaves the foreign plist intact). A warm peer (no plist) is unaffected.

## [0.4.20] - 2026-06-22

### Fixed

- **Codex hosted-delivery no longer false-fails.** The warm-delivery landing-confirm
  (`deliverViaHost`) confirmed a message "landed" only by a transcript/session-jsonl mtime
  advance within a 3000ms grace. Claude writes the user turn to its transcript promptly, but
  **codex writes its session jsonl only at model-turn-start** (gated by time-to-first-token,
  ~4-6s after submit) — so every codex delivery structurally false-failed with `"no transcript
  advance within 3000ms"` even though the message landed and codex was processing it (proven in
  delivery.log: an `ok=false` immediately followed by codex recording the input and replying).
  The confirm now also accepts a **pane-log (TUI render-stream) mtime advance** — the same true
  active-turn signal the 0.4.16 idle-reap fix uses; it ticks ~1s as the session renders the
  working state on submit, giving codex delivery parity with claude without lengthening the
  (synchronous) grace. An advance proves the session is alive and reacted to the just-flushed
  bytes (a dead/wedged pty renders nothing → still fails correctly). The typing/tool-use
  indicator for codex is a separate telegram-runtime concern (its pane-log parsing).

## [0.4.19] - 2026-06-22

### Added

- **Voice provider slot** (`@agfpd/voice-connect`) — a second declarative provider slot
  alongside memory, integrated into the host lifecycle:
  - `iapeer onboard` now offers an optional **DEFAULT-YES** voice step (after memory) in
    both the linear path (`--no-voice` / `--voice <pkg>`) and the interactive wizard. It
    installs the voice provider's **HOST BACKEND only** (a self-managed launchd HTTP
    TTS/STT service) via the provider's own `init` (inherited stdio) — per-peer voice
    tooling stays the separate explicit `iapeer enable voice-connect <peer>`. Report-only
    for the exit code (an empty slot is a valid state).
  - `iapeer update` cascades to the voice provider (best-effort, version-gated) via its
    own `npm exec --package=@agfpd/voice-connect@latest -- voice-connect update` verb —
    after foundation + runtimes + memory.
  - `iapeer status` shows a `voice:` line (`<provider> <version> @ <endpoint>` + heartbeat
    freshness, or `none`). The voice slot is read-only to the core, fail-open; unlike
    memory it carries no provision/unprovision (voice is opt-in per-peer, not at birth)
    and adds an `endpoint` for HTTP-facade discovery (telegram-STT / voicetalk).

## [0.4.18] - 2026-06-22

### Changed

- `iapeer rename <old> <new>` now performs a **full folder rename** (extends 0.4.17's
  personality-only rename). The personality is a self-healed mirror of `normalize(basename(cwd))`,
  so a rename that kept the cwd would be reverted by profile-standard self-heal — the folder
  must move. The verb now atomically moves the cwd folder (the per-cwd profile, `.mcp.json`,
  native-memory, `CLAUDE.md`, and the `.git` clone ride it), moves the claude transcript slug
  dir (`~/.claude/projects/<slug>`, keyed by `realpath(cwd)` — so claude history is preserved),
  and updates the registry cwd + personality + per-cwd profile, with rollback of the fs moves on
  failure. Best-effort afterwards: re-trust the new cwd for codex + clean the old, rewrite the
  claude `.mcp.json` identity, purge the old identity's lifecycle markers. Refuses a LIVE peer
  unless `--force`. Memory (operativka folder + author/index attribution) re-key is the memory
  provider's separate step; codex resume-history (keyed by the cwd recorded inside each session
  file, not a path-dir) does not carry to the new cwd.

## [0.4.17] - 2026-06-21

### Added

- `iapeer rename <old> <new>` — first-class peer-identity rename (parity with remove/create).
  Renames the personality in **both** the registry and the per-cwd profile atomically and
  **keeps the cwd**, so the claude transcript history (keyed by `realpath(cwd)`) survives.
  Refuses a LIVE peer unless `--force` (a running session carries the old identity in its
  env), and purges the old identity's lifecycle markers. Memory re-key (the personality-keyed
  operativka folder + author/index attribution) is the memory provider's separate step;
  native-memory is cwd-keyed and unaffected.

## [0.4.16] - 2026-06-21

### Fixed

- Idle-reap now uses the pane-log (TUI render-stream) mtime as its activity proxy, not the
  transcript file mtime. A live claude session re-touches its session `.jsonl` periodically
  *without a real turn*, so the transcript proxy never crossed `idleSecs` and **claude peers
  never idle-reaped** — the fleet piled up warm while codex peers (whose session file isn't
  re-touched) reaped normally. The pane-log goes truly quiet at the prompt, so idle peers now
  reap as intended. Pane-log primary; transcript fallback only when the pane-log is missing
  (legacy supervisor); the launch ready-gate still uses the transcript.

## [0.4.15] - 2026-06-21

### Fixed

- Ephemeral idle-reap no longer kills a **working** session mid-turn. An armed ephemeral
  worker (one that has sent its reply) was reaped after 20s of *transcript* silence, but the
  transcript goes quiet during a long model generation — so a still-working worker was killed
  mid-turn. The reap now folds in the pane-log (TUI render-stream) mtime, so "quiet" means the
  turn truly ended: a working session is never reaped, while an idle one still reaps in ~20s
  (keeping the ephemeral serial conveyor draining promptly).

## [0.4.14] - 2026-06-21

### Fixed

- **Completed the bot_username cutover.** The telegram sender-guard (`hasTelegramPresence`)
  now keys on `interfaces.telegram.bot_username` (the cutover's binding key) instead of the
  legacy `bot`; the host registry was regenerated from the per-cwd source of truth, dropping
  the stale `interfaces.telegram.bot` field across the fleet. telegram-runtime already
  resolved on `bot_username`, so the foundation guard was the last consumer of `bot`.
- `recordDrift` (verify / reconcile) now compares the `interfaces` passport with an
  order-insensitive canonical compare, so a source↔derived divergence is detected and healed
  by `verify --fix` — the class that had let the derived registry silently keep a field
  removed from the source of truth.

### Changed

- Fact-actualized the repo docs against the current code: pty-only (tmux references removed),
  no canary/forensics in postmortem diagnostics, and the legacy `runtime`-mirror drop.
- Unified the README to the fleet documentation style.

### Added

- This changelog (Keep a Changelog), shipped in the npm package.
- HD hero GIF in the README (1440×726 — sharper terminal text).

## [0.4.13] - 2026-06-20

### Fixed

- `verify --fix` now strips the legacy `runtime` mirror from **every** profile that still
  carries it, not only the ones that triggered a warning — completes the fleet-wide cleanup.

## [0.4.12] - 2026-06-20

### Fixed

- `migrateProfileRuntimeField` strips any legacy `runtime` field, so `verify --fix` cleans
  the whole fleet.

## [0.4.11] - 2026-06-20

### Changed

- Local peer profiles no longer write the legacy `runtime` mirror — `default_runtime` is the
  single field (Phase-3, local half). A read-fallback still understands older profiles that
  carry only `runtime`.

## [0.4.10] - 2026-06-20

### Changed

- The registry (`peers-profiles.json`) no longer writes the legacy `runtime` mirror
  (Phase-3, registry half).

### Removed

- Two proven-dead internal symbols (audit safe-cuts).

## [0.4.9] - 2026-06-20

### Removed

- **tmux removed entirely — the foundation is now pty-only.** The tmux launch / delivery /
  occupancy paths and the retired tmux→pty burn-in observer are gone; session hosting runs
  through the pty supervisor (which owns the pty, the pane-log, and the delivery socket).
  `render.ts` is kept as a shared leaf.

## [0.4.8] - 2026-06-20

### Fixed

- The supervisor self-heals a pane-log that was unlinked out from under a live session
  (Defect 2).

## [0.4.7] - 2026-06-20

### Fixed

- An unreadable hosted pane-log is no longer treated as composer-busy — fixes an IAP
  delivery stall.

### Added

- Ping-pong hero demo GIF in the README.

## [0.4.6] - 2026-06-19

### Fixed

- Unified omitted-runtime resolution across `new` / `attach` / `compact`.

## [0.4.5] - 2026-06-19

### Fixed

- `init` declares all installed agentic runtimes (parity with `create`).

### Changed

- README: moved "What makes it different" above Quick start; polished the Bypass Permissions
  security disclosure.

## [0.4.4] - 2026-06-19

### Fixed

- Clear the virgin-Claude bypass-accept + project-MCP first-run dialogs (unblocks a
  fresh-machine boot).
- Release scripts push explicitly with `git push origin main --follow-tags`.

### Changed

- Alias namespace `/alias-*` → `/alias_*` (Telegram slash-command constraint).

### Added

- Clean-install first-run dialog reference in docs/07 (EN + RU).

## [0.4.3] - 2026-06-19

### Added

- FU13: targeted CLI argument errors — no more generic help-wall dump.

### Fixed

- onboard: marketplace add no longer shows a bare red "failed" on a transient first run.

### Changed

- docs/07: note the one-time double-run when upgrading from a pre-cascade (<0.4.2) version.

## [0.4.2] - 2026-06-19

### Added

- **FU12: `iapeer update` cascades the whole stack** — foundation + every installed runtime +
  the memory provider in one command. The foundation goes first and is health-checked; a hard
  foundation failure aborts the cascade.

## [0.4.1] - 2026-06-19

### Added

- Per-package ecosystem docs scaffolded to a stable host path `~/.iapeer/docs/<pkg>/`, with a
  host-context docs pointer in the system prompt (FU6).
- Global host-doctrine stub `~/.iapeer/IAPEER.md` scaffolded on install (FU11).
- CI-status + dynamic license badges in the README (FU10).
- A no-empty-acks instruction on the agent tool surface.

### Changed

- Polish batch: onboard summary ANSI, advisory install commands, help/list formatting, the
  create-runtime prompt.
- Dropped `bot_username` from the telegram-interface example and fixtures.

## [0.4.0] - 2026-06-18

### Added

- `iapeer uninstall` — symmetric, namespace-safe foundation removal (S4).
- Onboard wizard hardening (S1–S3): host-runtime detection threading `--runtime` to memory
  init, the notifier scheduler and Telegram as default steps, visual polish with honest
  slow-step labels.

### Fixed

- install: exact-pin cache-bust + keychain heads-up.

## [0.3.0] - 2026-06-18

### Added

- **Public one-line installer** (`curl -fsSL … | sh`) with GitHub Pages hosting — `install.sh`
  is deployed from `main` so the served script is identical to source.
- **Onboard wizard (Ink TUI)** — first slice behind an opt-in flag, then feature-complete and
  default; `install.sh` stops launching onboard directly.

### Changed

- README documents both install paths (one-liner + manual).

## [0.2.99] - 2026-06-18

### Added

- Ship `docs/` in the npm package (excluding `docs/internals`).

### Changed

- README: humans also take part in the terminal via `iapeer attach`.

## [0.2.98] - 2026-06-18

Initial public release — the foundation core of the iapeer multi-agent ecosystem.

### Added

- **Data layer** — identity (`<runtime>-<personality>`), registry (`peers-profiles.json`,
  single-writer), storage (the `~/.iapeer` layout with atomic writes), codec (the IAP envelope).
- **Always-on router daemon** — a canonical HTTP-MCP Streamable router exposing the single
  agent tool `send_to_peer`; dual-listen — a `0600` unix socket for same-host local callers and
  a TCP loopback for real MCP clients.
- **Warm-on-demand lifecycle** — wake-on-miss, idle-reap, zombie-sweep, fresh-vs-resume by
  death cause, a crash-loop guard, and a durable decision log.
- **Launch primitive + runtime adapters** — Claude, Codex, Telegram, and notifier; layered
  system-prompt composition; launchd plist rendering.
- **Install / onboard chain** and the `iapeer` CLI (create, init, list, verify, status, send,
  attach, update, and more).
- **Heterogeneous peers** — AI agents (Claude, Codex), humans (Telegram), and services
  (timer = cron, watcher = event) are all first-class and addressed the same way.

[Unreleased]: https://github.com/agfpd/iapeer/compare/v0.4.25...HEAD
[0.4.25]: https://github.com/agfpd/iapeer/compare/v0.4.24...v0.4.25
[0.4.24]: https://github.com/agfpd/iapeer/compare/v0.4.23...v0.4.24
[0.4.23]: https://github.com/agfpd/iapeer/compare/v0.4.22...v0.4.23
[0.4.22]: https://github.com/agfpd/iapeer/compare/v0.4.21...v0.4.22
[0.4.21]: https://github.com/agfpd/iapeer/compare/v0.4.20...v0.4.21
[0.4.20]: https://github.com/agfpd/iapeer/compare/v0.4.19...v0.4.20
[0.4.19]: https://github.com/agfpd/iapeer/compare/v0.4.18...v0.4.19
[0.4.18]: https://github.com/agfpd/iapeer/compare/v0.4.17...v0.4.18
[0.4.17]: https://github.com/agfpd/iapeer/compare/v0.4.16...v0.4.17
[0.4.16]: https://github.com/agfpd/iapeer/compare/v0.4.15...v0.4.16
[0.4.15]: https://github.com/agfpd/iapeer/compare/v0.4.14...v0.4.15
[0.4.14]: https://github.com/agfpd/iapeer/compare/v0.4.13...v0.4.14
[0.4.13]: https://github.com/agfpd/iapeer/compare/v0.4.12...v0.4.13
[0.4.12]: https://github.com/agfpd/iapeer/compare/v0.4.11...v0.4.12
[0.4.11]: https://github.com/agfpd/iapeer/compare/v0.4.10...v0.4.11
[0.4.10]: https://github.com/agfpd/iapeer/compare/v0.4.9...v0.4.10
[0.4.9]: https://github.com/agfpd/iapeer/compare/v0.4.8...v0.4.9
[0.4.8]: https://github.com/agfpd/iapeer/compare/v0.4.7...v0.4.8
[0.4.7]: https://github.com/agfpd/iapeer/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/agfpd/iapeer/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/agfpd/iapeer/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/agfpd/iapeer/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/agfpd/iapeer/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/agfpd/iapeer/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/agfpd/iapeer/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/agfpd/iapeer/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/agfpd/iapeer/compare/v0.2.99...v0.3.0
[0.2.99]: https://github.com/agfpd/iapeer/releases/tag/v0.2.99
