# Fork changelog

Fork-only changes from here on. Upstream release notes stay in [CHANGELOG.md](CHANGELOG.md); earlier fork changes are in Git history.

## Unreleased

- Add a [sync guide](docs/fork-maintenance.md) and scripts to prepare and validate upstream merges.
- Stop the inherited release workflow from publishing to npm from forks.
- Skip the Linux-only installer tests on other platforms so `npm run check` can pass on macOS.
