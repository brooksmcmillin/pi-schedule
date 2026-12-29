import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Real local repositories; insteadOf redirects the expected GitHub URLs to them.
const FORK_URL = "https://github.com/brooksmcmillin/pi-schedule.git";
const UPSTREAM_URL = "https://github.com/pungggi/pi-schedule.git";
let root: string;
let fork: string;
let upstream: string;
let env: NodeJS.ProcessEnv;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
function commit(cwd: string, file: string, text: string): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}
function run(cwd: string, script: string, sha: string) {
  const result = spawnSync(join(cwd, "scripts", script), [sha], { cwd, env, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}
const worktree = (sha: string) => join(root, ".worktrees/brooksmcmillin/pi-schedule", `upstream-${sha.slice(0, 12)}`);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sync-")));
  fork = join(root, "fork");
  upstream = join(root, "upstream");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "npm $*"\n[ "$(uname)" != Darwin ] || echo "TMPDIR $TMPDIR $(/usr/bin/stat -f %Lp "$TMPDIR")"\n[ -z "$DIRTY" ] || echo changed > shared\n`, { mode: 0o755 });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  env = {
    ...inherited, HOME: root, PATH: `${bin}${delimiter}${process.env["PATH"]}`,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  writeFileSync(join(root, "gitconfig"), `[user]\nname = Fixture\nemail = fixture@example.com
[url "${upstream}"]\ninsteadOf = ${UPSTREAM_URL}\n[url "${fork}"]\ninsteadOf = ${FORK_URL}\n`);
  mkdirSync(upstream);
  git(upstream, "init", "-qb", "master");
  cpSync("scripts", join(upstream, "scripts"), { recursive: true });
  commit(upstream, "shared", "base\n");
  git(root, "clone", "-q", upstream, fork);
  git(fork, "switch", "-qc", "installed-v0.3.6");
  git(fork, "remote", "set-url", "origin", FORK_URL);
  git(fork, "remote", "add", "upstream", UPSTREAM_URL);
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

// Each test runs many Git processes, which can exceed the default 5s under full-suite load.
describe("upstream sync scripts", { timeout: 30_000 }, () => {
  it("prepares and validates a clean merge without committing", () => {
    const forkHead = commit(fork, "fork-only", "fork\n");
    const sha = commit(upstream, "incoming", "new\n");
    expect(run(fork, "check-upstream-sync", sha).output).toContain("Expected the upstream commit");

    expect(run(fork, "prepare-upstream-sync", sha).status).toBe(0);
    const path = worktree(sha);
    expect(git(path, "rev-parse", "HEAD")).toBe(forkHead);
    expect(git(path, "rev-parse", "MERGE_HEAD")).toBe(sha);
    expect(git(fork, "status", "--porcelain")).toBe("");

    const checked = run(path, "check-upstream-sync", sha);
    expect(checked).toMatchObject({ status: 0, output: expect.stringContaining("npm run check") });
    env["DIRTY"] = "1";
    expect(run(path, "check-upstream-sync", sha).status).toBe(1);
    expect(run(fork, "prepare-upstream-sync", sha).output).toContain("refusing reuse");
  });

  // tsx runs cached code from the temp directory, so other accounts must not be able to write there.
  it.runIf(process.platform === "darwin")("validates in a private temp directory and removes it", () => {
    const checked = run(fork, "check-upstream-sync", git(upstream, "rev-parse", "HEAD"));
    expect(checked.status).toBe(0);
    const [, dir, mode] = /^TMPDIR (\S+) (\d+)$/m.exec(checked.output) ?? [];
    expect(dir).toMatch(/^\/private\/tmp\/pi\.\w{6}$/);
    expect(mode).toBe("700");
    expect(existsSync(dir!)).toBe(false);
  });

  it("leaves conflicts in the new worktree and refuses to validate them", () => {
    commit(fork, "shared", "fork\n");
    const sha = commit(upstream, "shared", "upstream\n");
    const prepared = run(fork, "prepare-upstream-sync", sha);
    expect(prepared.status).toBe(1);
    expect(prepared.output).toContain("Paths changed on both sides:\nshared\n");
    const path = worktree(sha);
    const unresolved = run(path, "check-upstream-sync", sha);
    expect(unresolved.status).toBe(1);
    expect(unresolved.output).not.toContain("npm run check");
    writeFileSync(join(path, "shared"), "resolved\n");
    git(path, "add", "shared");
    expect(run(path, "check-upstream-sync", sha).status).toBe(0);
  });

  it("stops before creating a worktree for stale, merged or misdirected syncs", () => {
    const base = git(upstream, "rev-parse", "HEAD");
    expect(run(fork, "prepare-upstream-sync", base)).toMatchObject({ status: 0, output: expect.stringContaining("already contains") });
    const sha = commit(upstream, "incoming", "new\n");
    expect(run(fork, "prepare-upstream-sync", base).output).toContain("does not match the requested SHA");
    git(fork, "remote", "set-url", "upstream", "https://github.com/other/pi-schedule.git");
    expect(run(fork, "prepare-upstream-sync", sha).output).toContain("Expected remote upstream");
    expect(existsSync(join(root, ".worktrees"))).toBe(false);
  });
});
