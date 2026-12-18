# Accepted runtime activation v1

This is an opt-in transaction for **reversible Telegram v2 patch updates**,
not another name for latest. Use only a trusted release controller operating
on independently approved package name, version, SHA-512 SRI and previous
healthy binary SHA-256. The controller must review that code, confirm the
same data ABI in both directions and exclude other installers, operator
lifecycle changes and migrations throughout. SRI is a byte check, not
publisher authentication. The normal update-runtime command still pins its
own npm resolution and is not an alternative for this protocol.

Probe `iapeer accepted-runtime --protocol` and require JSON version 1.
Never send new flags to an older update-runtime: it may ignore them.
Persist a fresh lowercase UUID and the request before invoking:

    iapeer accepted-runtime telegram --accepted UUID --expected-version X --integrity sha512-BASE64 --from-version Y --from-sha256 HEX --compatibility telegram-submission-v2
    iapeer accepted-runtime telegram --accepted UUID --action status
    iapeer accepted-runtime telegram --accepted UUID --action commit
    iapeer accepted-runtime telegram --accepted UUID --action rollback

Only @agfpd/telegram-runtime, stock single launcher, operator-add manifest,
healthy registered foundation-managed Telegram hosts, existing matching v2
queues, 0.31.21 or newer to a higher 0.31 patch. The accepted archive must
bundle its dependencies and declare iapeerCompatibility=telegram-submission-v2
in package.json. No arbitrary hooks, data conversion, self-config, registry
rewrite or docs deployment. An incompatible schema, missing baseline,
unmanaged endpoint or ambiguous rollback requires operator intervention.
No automatic first migration. Signatures verify executability, not provenance.

JSON: operation, state, from, to, sha256 (installed launcher), peers
(personality,cwd,log,pid,startedAt in epoch ms), optional detail. Preflight
rejection is nonzero. Apply yields pending, **not** delivery success.
Check all new runtime PIDs, doctor and fresh polling evidence since startedAt
before commit. On health failure request rollback. Verify old health too.
Exit 0 for completed commands; automatic rollback on failed apply returns
nonzero even if rolled-back. Reconcile interruption via status with the same
UUID. Unknown means no journal for that ID; never infer success. A pending
operation can be checked again; applying/rolling-back must be rolled back.
Do not issue a new UUID to bypass recovery-required. No unattended expiry.
The last terminal result can be queried until superseded; old UUIDs cannot
roll back or reapply. A rollback restores only the saved executable and
manifest, never user data, offsets or deduplication history. A changed queue
schema, store binding or unexpected file prevents blind restoration.

Status reports the last durable observation, not current health (in particular
during an interrupted swap). The journal and lock can be created even on
rejection. Core Telegram installs share the lock; an external installer,
older core or direct self-install does not. Keep exclusive maintenance until
a terminal decision. A killed build may leave a private stage-* directory in
state/iapeer/accepted-telegram; never reuse it. Remove only after excluding
surviving builders. Installed runtime docs remain at their prior revision.

## Isolated proof (macOS, Bun, codesign)

    IAPEER_TEST_SANDBOX=1 bun test src/runtime/
    IAPEER_TEST_SANDBOX=1 bun scripts/proof-accepted-runtime.ts

The second command substitutes local archives and real temporary child
processes for the registry and launchd. It tests rejection before replacement,
failure after replacement, SIGKILL and recovery, drift refusal, rollback
with preserved data, commit and stale requests. It does not certify live
launchd bindings or Telegram polling.
