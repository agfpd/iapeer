# 28 — Offline transition from core 0.4.183 and Telegram 0.31.20

**Do not publish or activate a candidate from a checkout.** The commands
below refer to the published packages, once released. For the isolated
pre-release reproduction see the end. Use the existing account, root,
owner profile and paths throughout. Never move one journal independently.

## What ordinary update does

The .183 updater closes admissions to volatile routes and pauses claims
before invoking the downloaded installer. The .184 installer refuses an
existing v1 queue **before** replacing the binary, .prev, plists, docs or
tray. The old updater then restores the previous pause and aborts the
cascade. Its final generic npm/build error can follow the more specific
offline-upgrade diagnostic. Do not retry with --force. No automatic
migration, even for an empty v1 table. A clean first install without a
queue still works. A killed updater can leave a pause: use .183 recovery
before beginning this procedure.

## Prepare before stopping anything

Use a real local operator terminal (not a peer shell, unattended job or
remote command sent to a peer). Check that the operator can manage the
daemon and the Telegram service independently of Telegram. Reserve a
maintenance window, pause senders and keep upstream inputs unacknowledged
if the bridge cannot persist them. Keep the interruption within Telegram's
upstream retention window. Preflight packages, disk, compiler, signatures
and permissions. First validate both upgrades on isolated copies with the
same versions. Do not run a copied production bridge against Telegram.

    core="$HOME/.local/bin/iapeer"
    root="${IAPEER_ROOT:-$HOME/.iapeer}"
    db="$root/state/lifecycle/submission-v1/queue.sqlite"
    owner=REPLACE_WITH_TELEGRAM_OWNER
    tg="$root/state/telegram/$owner/submissions/queue.sqlite"
    "$core" version
    npm view @agfpd/telegram-runtime version
    work=$(mktemp -d)
    (cd "$work" && npm pack --silent @agfpd/iapeer@0.4.184 &&
      tar -xzf agfpd-iapeer-0.4.184.tgz &&
      cd package && npm install --omit=dev --no-audit --no-fund)
    next="$work/package/bin/iapeer"
    bash "$next" version

Expect .183 installed, .184 staged, Telegram latest .21 for the runtime
updater below. Stop on any mismatch or failed command. This runbook
assumes one Telegram owner using v1. For a host without Telegram omit the
bridge steps. Never enable a new submission mode on a legacy direct-send
bridge just to update the core. Coordinate multiple owners separately.

## Quiesce and verify, still reversible

1. While both old processes run, inspect the .183 operator list and .20
   inputs. Let them drain. Any review/uncertainty requires independent
   evidence and the existing [operator procedure](27-submission.md);
   never mark delivered for the sake of migration. Stop Telegram first
   and re-check both databases, since a final input can race the stop.

       "$core" resolve-submission --list
       sqlite3 -readonly "$tg" "SELECT count(*) FROM inputs WHERE phase NOT IN ('delivered','cancelled','legacy','rejected','conflict');"
       "$core" stop "$owner" telegram

   Check that the intended service really stopped. For a manually managed
   bridge use its own supervisor to stop it, not a foreign launchd job.
   Keep other senders, old CLI writers, automated updaters and auto-restart
   sources quiescent. Never assume a successful service command proves
   zero outstanding work.
2. Unload **only** the foundation daemon if loaded; otherwise stop the
   known manually launched daemon with TERM and wait for it to exit.

       domain="gui/$(id -u)"
       plist="$HOME/Library/LaunchAgents/com.agfpd.iapeer.plist"
       launchctl print "$domain/com.agfpd.iapeer"
       launchctl bootout "$domain/com.agfpd.iapeer"

   Wait for the job to be gone and verify no independent daemon is running.
   No launchd: omit launchctl. Check the actual files, never create a
   replacement. Expect quick_check=ok, v1 core user_version=0, zero jobs,
   and an empty worker/pause with pid=active=0. Repeat the Telegram count.

       sqlite3 -readonly "$db" "PRAGMA quick_check; PRAGMA user_version; SELECT worker,pid,active,pause FROM control; SELECT count(*) FROM jobs WHERE body IS NOT NULL OR state NOT IN ('delivered','cancelled');"
       sqlite3 -readonly "$tg" "PRAGMA quick_check; SELECT count(*) FROM inputs WHERE phase NOT IN ('delivered','cancelled','legacy','rejected','conflict');"

3. If a **dead** .183 process left registration behind, rule out another
   live worker and reconcile interrupted activity first. With ingress
   isolated and no outstanding jobs, run the installed .183 worker
   normally under the same root. This is a real daemon, not a database
   repair utility: it can perform ordinary supervision. Wait for READY,
   verify .183 protocol and stop it gracefully. Do not send a signal to a
   PID read from the database.

       "$core" daemon &
       old=$!
       # Wait for READY; in another terminal verify the expected daemon.
       "$core" submission --protocol
       # Only if the process above is still our own running child:
       kill -TERM "$old"
       wait "$old"

   For an abandoned updater pause, first verify no updater is alive and
   no other maintenance is pending, then use the .183 operator command
   `resolve-submission --resume` with its same-version idle worker running.
   Re-check all drain conditions after shutdown. If not clean, **stop**;
   do not edit SQL, destroy a lock, force a migration or reuse a stale copy.
4. Keep a coordinated offline backup of both state directories, configs
   and binaries outside the live queue. Until migration, abort by keeping
   .183/.20 and the original settings: bootstrap the old daemon if it
   was loaded, otherwise restart the old manual process if applicable.
   Verify old ready=true, then restore the previously running bridge
   (`"$core" start "$owner" telegram` for foundation management).

## Operator boundary and forward recovery

The next command commits the new journal format. It is **not** an
inspection command. It requires the local operator and a real TTY. Never
unset peer markers or synthesize a terminal to get around this check.

    bash "$next" resolve-submission --upgrade-v2

Record the storeId. On any ambiguous result read PRAGMA user_version
with sqlite3 -readonly. Version 0 with intact old schema: recheck drain
and retry or abort as above. Version 2: **forward only**, even if the next
install failed. Unknown state: freeze, investigate, do not start either
stack. Never restore a stale counter or use .183/.20 after crossing.

    bash "$next" install
    "$core" version
    "$core" submission --protocol --binary-only
    launchctl bootstrap "$domain" "$plist"

Require .184 and protocol 2 (binary-only deliberately reports ready=false).
Use the last command only for a launchd-managed daemon. Without launchd
run `"$core" daemon` under the original process supervisor or in a separate
foreground terminal instead. Verify READY, a fresh worker of the right
version, zero outstanding jobs and no pause:

    "$core" resolve-submission --list
    sqlite3 -readonly "$db" "PRAGMA quick_check; SELECT storeId FROM ledger; SELECT version,pid,pause FROM workerControl; SELECT count(*) FROM watermarks;"

Before the first v2 bridge start expect the original migration storeId
and no issued counters. In the owner profile's existing Telegram
`.iapeer/runtimes/telegram/launch.env` set TELEGRAM_SUBMISSION=2.
Only with the verified .21 installer and the old bridge stopped:

    TELEGRAM_SUBMISSION_UPGRADE=2 TELEGRAM_RUNTIME_IAP_BIN="$core" "$core" update-runtime telegram
    "$core" start "$owner" telegram

The runtime update targets **all** registered Telegram users. Check its
reported version and restart outcomes: an operator-stopped peer stays
stopped. Only start it if not already running. For non-launchd operation
do not call the launchd restart path. Install the pinned bridge package
from npm and use the existing manual supervisor with TELEGRAM_SUBMISSION=2
and TELEGRAM_RUNTIME_IAP_BIN pointing at the same installed core:

    TELEGRAM_SUBMISSION_UPGRADE=2 TELEGRAM_RUNTIME_IAP_BIN="$core" npx -y @agfpd/telegram-runtime@0.31.21

The bridge itself must pass the authenticated owner probe (ready=true,
same storeId, maxAccepted=0 for first activation) before polling. Verify
its migration, polling heartbeat, one controlled delivery and release,
then reopen traffic. Never run the .20 bridge against the new core.
If either installation or first start fails, keep ingress shut and retry
the same compatible packages against the same stores, checking the actual
schema before each retry. A v2-to-v2 rollback only is possible. Restore
other previously running foundation-owned services individually; do not
replace foreign plists. See [receipt and pressure semantics](27-submission.md).


## Isolated reproduction (repository checkout only)

    out=$(mktemp -d)
    npm pack --ignore-scripts --pack-destination "$out"
    IAPEER_TEST_SANDBOX=1 bun scripts/proof-submission-upgrade.ts "$out/agfpd-iapeer-0.4.184.tgz"

The test compiles .183 from fffab83. The stock .183 CLI's sandbox guard
refuses real npm installation; the test separately invokes the exact
.183 updater with its installer seam pointed at the extracted tarball,
using local dependencies. It checks the v1 worker, socket and receipt
before/after refusal, SIGKILL recovery without launchd, denial of a
non-interactive operator command and the actual .184 install after a
schema fixture transition. Fixture signing is ad hoc. No TTY impersonation,
live operator acceptance, production signing, npm distribution or launchd
activation is claimed.
