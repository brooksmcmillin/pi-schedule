# Syncing the pi-schedule fork

This fork's default branch is `installed-v0.3.6`; upstream is `pungggi/pi-schedule:master`. The weekly [proposal workflow](../.github/workflows/upstream-sync.yml) opens a PR when upstream has new commits and never merges it.

If a proposal touches no path the fork has changed and none of the behavior below, review its diff, approve its CI run, and merge it with a merge commit once CI passes. GitHub holds CI on these bot-opened PRs until someone approves it, so no checks appear at first. Otherwise prepare an integration branch.

## Once per clone

Check `git remote -v`: `origin` must be `brooksmcmillin/pi-schedule`. The settings are optional and apply to all worktrees of the clone. The last one keeps plain `gh` commands off upstream.

```sh
git remote add upstream https://github.com/pungggi/pi-schedule.git
git config --local remote.pushDefault origin
git config --local rerere.enabled true
git config --local rerere.autoupdate false
git config --local merge.conflictStyle zdiff3
gh repo set-default brooksmcmillin/pi-schedule
```

## Prepare an integration

```sh
sha=$(gh pr view <number> -R brooksmcmillin/pi-schedule --json headRefOid --jq .headRefOid)
scripts/prepare-upstream-sync "$sha"
```

The script checks both remotes and that `$sha` is still upstream's tip, then lists incoming paths, overlaps and files that need a closer look. It starts an uncommitted merge on `sync/upstream-<12-hex>` in `~/.worktrees/brooksmcmillin/pi-schedule/`. It never commits or pushes. A conflict returns nonzero: continue in the printed worktree rather than rerunning.

## What to preserve

**A clean merge is not enough.** Upstream schedules inside each interactive session from JSON files. The fork schedules in one dispatcher backed by SQLite, and calls only `ScheduleRunner.executeClaimed` from upstream's runner. Upstream fixes to the runner's ticker, due-job waves, locks, ledger or JSON store can merge cleanly and pass their tests without affecting the fork. For each one, decide whether `src/dispatcher.ts`, `src/receiver.ts` or `src/authority-store.ts` needs the same fix.

| Behavior | Owner in `src/` | Tests in `test/` |
| --- | --- | --- |
| Interactive sessions never schedule locally or fall back to JSON writes ([dispatcher](DISPATCHER.md)) | `extension.ts`, `client.ts`, `dispatcher.ts` | `client-receiver`, `dispatcher` |
| SQLite is the only live store; stale claims and corrupt or unsupported data are rejected without overwriting ([authority](AUTHORITY.md)) | `authority-*.ts` | `authority-store`, `authority-protocol`, `interrupted-runs` |
| Session jobs run only in their owning session and workspace; background jobs run in fresh processes ([targets](BACKGROUND.md)) | `routing.ts`, `receiver.ts`, `worker.ts` | `client-receiver`, `runner`, `worker` |
| The privilege fence follows registered custom deliveries, not prompt text, and `read_only` cannot be relaxed by an environment variable | `privilege.ts`, `worker-guard.ts` | `privilege`, `client-receiver`, `worker` |
| Dispatch, execution, application and notification results stay separate; a missing receipt is unverified ([outcomes](OUTCOMES.md)) | `outcome.ts`, `outcome-tool.ts`, `prompt.ts` | `run-outcomes`, `outcome-visibility`, `prompt` |
| Prompt updates keep a job's identity, cadence, budget and history | `tool.ts`, `dispatcher.ts` | `prompt-update` |
| The watchdog is read-only and never replays work ([watchdog](WATCHDOG.md)) | `watchdog*.ts` | `watchdog`, `watchdog-command` |
| Only opted-in recurring background jobs resume after a proven Linux reboot | `dispatcher.ts`, `watchdog.ts` | `reboot-recovery` |
| Migration and rollback are explicit, restartable commands ([migration](MIGRATION.md)) | `migration*.ts`, `docs/install-worker.mjs` | `migration`, `installer` |
| Shell output is redacted before it is persisted, including in follow-up prompts | `redact.ts`, `runner.ts` | `redact`, `runner` |

Also check that:

- `package.json` keeps the fork's commands, `tsx` as a runtime dependency and Node >=22.13 (for `node:sqlite`).
- `release.yml` keeps its repository guard. Forks must not publish `pi-schedule` to npm.
- `skills/schedule/SKILL.md` and the README describe the fork's execution targets.

Record fork-only changes in [FORK_CHANGELOG.md](https://github.com/brooksmcmillin/pi-schedule/blob/installed-v0.3.6/FORK_CHANGELOG.md), leaving `CHANGELOG.md` to upstream.

## Validate and deliver

Review the merge, including automatic resolutions, then stage it. In the integration worktree:

```sh
npm ci
scripts/check-upstream-sync "$sha"
```

This requires the upstream commit to be the merge parent or already in history, and everything to be staged or committed. It then runs `npm run check`. To run that directly on macOS, use `TMPDIR=$(mktemp -d /private/tmp/pi.XXXXXX) npm run check`: the default temp path is too long for the test sockets, and `/private/tmp` itself is shared with other accounts. On macOS the Linux-only tests are skipped, so wait for PR CI. Neither replaces trying the dispatcher in a disposable `HOME` when its behavior changed.

Commit the merge, open a PR against `installed-v0.3.6` that links the proposal, and merge with a **merge commit**. Squashing or rebasing loses the upstream parent and brings the same changes back next week. Afterwards, confirm delivery:

```sh
git fetch origin installed-v0.3.6
git merge-base --is-ancestor "$sha" origin/installed-v0.3.6 && echo delivered
```

To list everything the fork changes, run `git diff --no-renames --name-status "$sha" origin/installed-v0.3.6`.
