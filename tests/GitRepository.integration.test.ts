// @vitest-environment node
import "fake-indexeddb/auto";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HttpOptions, HttpResponse } from "@capacitor/core";
import type { AndroidGitRepository } from "../src/mobile/GitRepository";
import { repoStorageKey } from "../src/mobile/model";

const httpRequest = vi.hoisted(() => vi.fn());
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    CapacitorHttp: {
      ...actual.CapacitorHttp,
      request: httpRequest,
    },
  };
});

const alphaId = "11111111-1111-4111-8111-111111111111";
const betaId = "22222222-2222-4222-8222-222222222222";
const presetId = "33333333-3333-4333-8333-333333333333";

let tempRoot = "";
let remoteDir = "";
let communityWork = "";
let communityRemote = "";
let repository: AndroidGitRepository;
let RepositoryClass: typeof AndroidGitRepository;
let serverUrl = "";
let liveHttpRequest: (options: HttpOptions) => Promise<HttpResponse>;

Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "skills-manager-integration-test" },
  configurable: true,
});
const storedValues = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => storedValues.get(key) ?? null,
    setItem: (key: string, value: string) => storedValues.set(key, value),
    removeItem: (key: string) => storedValues.delete(key),
  },
  configurable: true,
});

function runGit(args: string[], cwd?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: pathJoin(tempRoot, "home"),
    },
  });
}

function runGitBuffer(args: string[]): Buffer {
  return execFileSync("git", args, {
    encoding: "buffer",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: pathJoin(tempRoot, "home"),
    },
  });
}

function runGitInput(args: string[], input: Buffer | string, env: Record<string, string> = {}) {
  return execFileSync("git", args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: pathJoin(tempRoot, "home"),
      ...env,
    },
  }).trim();
}

function bareRepoFor(owner: string, repo: string): string {
  if (owner === "test" && repo === "skills") return remoteDir;
  if (owner === "test" && repo === "community") return communityRemote;
  throw new Error(`Unknown API repository ${owner}/${repo}`);
}

function apiJson(value: unknown, status = 200): HttpResponse {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  return {
    data: encoded.buffer,
    status,
    headers: { "content-type": "application/json" },
    url: "https://api.github.com/mock",
  };
}

function apiError(status: number, message: string): HttpResponse {
  return apiJson({ message }, status);
}

function apiBytes(bytes: Buffer): HttpResponse {
  const data = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
  return {
    data,
    status: 200,
    headers: { "content-type": "application/x-gzip" },
    url: "https://api.github.com/mock",
  };
}

function repoTreeRows(repoDirValue: string, revision: string, recursive = true) {
  const args = ["--git-dir", repoDirValue, "ls-tree"];
  if (recursive) args.push("-r");
  args.push("-l", "--full-tree", revision);
  return runGit(args)
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split("\t");
      const [mode, type, sha, size] = meta.split(/\s+/);
      return { path, mode, type, sha, size: Number(size) || 0 };
    });
}

function commitFileToBare(
  repoDirValue: string,
  branch: string,
  path: string,
  content: string,
  message: string
) {
  const blob = runGitInput(
    ["--git-dir", repoDirValue, "hash-object", "-w", "--stdin"],
    content
  );
  const indexFile = pathJoin(tempRoot, `index-${Date.now()}-${Math.random()}`);
  const parent = runGit([
    "--git-dir",
    repoDirValue,
    "rev-parse",
    `refs/heads/${branch}`,
  ]).trim();
  runGitInput(["--git-dir", repoDirValue, "read-tree", parent], "", {
    GIT_INDEX_FILE: indexFile,
  });
  runGitInput(
    ["--git-dir", repoDirValue, "update-index", "--index-info"],
    `100644 ${blob}\t${path}\n`,
    { GIT_INDEX_FILE: indexFile }
  );
  const tree = runGitInput(["--git-dir", repoDirValue, "write-tree"], "", {
    GIT_INDEX_FILE: indexFile,
  });
  const commit = runGitInput(
    ["--git-dir", repoDirValue, "commit-tree", tree, "-p", parent],
    message,
    {
      GIT_AUTHOR_NAME: "Other Device",
      GIT_AUTHOR_EMAIL: "other@example.com",
      GIT_COMMITTER_NAME: "Other Device",
      GIT_COMMITTER_EMAIL: "other@example.com",
      GIT_AUTHOR_DATE: new Date().toISOString(),
      GIT_COMMITTER_DATE: new Date().toISOString(),
    }
  );
  runGit([
    "--git-dir",
    repoDirValue,
    "update-ref",
    `refs/heads/${branch}`,
    commit,
    parent,
  ]);
}

async function writeSkillSeed(root: string, id: string, name: string) {
  const skillName = name.split("/").filter(Boolean).pop() || name;
  await mkdir(pathJoin(root, name), { recursive: true });
  await writeFile(
    pathJoin(root, name, "SKILL.md"),
    `---\nname: "${skillName}"\ndescription: "${skillName} test skill"\n---\n\n# ${skillName}\n`
  );
  await mkdir(pathJoin(root, ".skills-manager", "skills"), { recursive: true });
  await writeFile(
    pathJoin(root, ".skills-manager", "skills", `${id}.json`),
    JSON.stringify(
      {
        schema_version: 1,
        skill_id: id,
        path: name,
        path_key: name,
        enabled: true,
        tags: [],
        source: { type: "local", ref: null, subpath: null, branch: null },
      },
      null,
      2
    ) + "\n"
  );
}

async function seedRemote() {
  const work = pathJoin(tempRoot, "work");
  await mkdir(pathJoin(tempRoot, "home"), { recursive: true });
  await writeSkillSeed(work, alphaId, "alpha");
  await writeSkillSeed(work, betaId, "beta");
  await mkdir(pathJoin(work, ".skills-manager", "scenarios"), { recursive: true });
  await writeFile(
    pathJoin(work, ".skills-manager", "schema.json"),
    JSON.stringify({ schema_version: 1, app_min_version: "2.0.0", created_by: "test" }, null, 2) + "\n"
  );
  await writeFile(
    pathJoin(work, ".skills-manager", "scenarios", `${presetId}.json`),
    JSON.stringify(
      {
        schema_version: 1,
        scenario_id: presetId,
        name: "Release",
        description: null,
        icon: "rocket",
        sort_order: 0,
      },
      null,
      2
    ) + "\n"
  );
  for (const [index, id] of [alphaId, betaId].entries()) {
    await mkdir(pathJoin(work, ".skills-manager", "scenario-skills", presetId), { recursive: true });
    await writeFile(
      pathJoin(work, ".skills-manager", "scenario-skills", presetId, `${id}.json`),
      JSON.stringify(
        {
          schema_version: 1,
          scenario_id: presetId,
          skill_id: id,
          sort_order: index,
          tools: {},
        },
        null,
        2
      ) + "\n"
    );
  }

  runGit(["init", "-b", "main"], work);
  runGit(["config", "user.name", "Integration Test"], work);
  runGit(["config", "user.email", "test@skills-manager.local"], work);
  runGit(["add", "-A"], work);
  runGit(["commit", "-m", "seed repository"], work);

  remoteDir = pathJoin(tempRoot, "remotes", "repo.git");
  await mkdir(pathJoin(tempRoot, "remotes"), { recursive: true });
  runGit(["init", "--bare", "-b", "main", remoteDir]);
  runGit(["--git-dir", remoteDir, "config", "http.receivepack", "true"]);
  runGit(["--git-dir", remoteDir, "symbolic-ref", "HEAD", "refs/heads/main"]);
  runGit(["remote", "add", "origin", remoteDir], work);
  runGit(["push", "origin", "main"], work);

  communityWork = pathJoin(tempRoot, "community-work");
  await writeSkillSeed(communityWork, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "skills/remote-alpha");
  await writeSkillSeed(communityWork, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "skills/remote-beta");
  await symlink("SKILL.md", pathJoin(communityWork, "skills", "remote-alpha", "reference-link.md"));
  await symlink("../remote-beta", pathJoin(communityWork, "skills", "remote-alpha", "beta-link"));
  await writeFile(pathJoin(communityWork, "skills", "remote-alpha", "run.sh"), "#!/bin/sh\n");
  await chmod(pathJoin(communityWork, "skills", "remote-alpha", "run.sh"), 0o755);
  await mkdir(pathJoin(communityWork, "skills", "remote-alpha", "node_modules"), { recursive: true });
  await writeFile(
    pathJoin(communityWork, "skills", "remote-alpha", "node_modules", "noise.js"),
    "throw new Error('must not be installed');\n"
  );
  await mkdir(pathJoin(communityWork, "skills", "remote-alpha", ".hub"), { recursive: true });
  await writeFile(
    pathJoin(communityWork, "skills", "remote-alpha", ".hub", "cache.json"),
    "{}\n"
  );
  runGit(["init", "-b", "main"], communityWork);
  runGit(["config", "user.name", "Community Author"], communityWork);
  runGit(["config", "user.email", "community@skills-manager.local"], communityWork);
  runGit(["add", "-A"], communityWork);
  runGit(["commit", "-m", "seed community skills"], communityWork);
  communityRemote = pathJoin(tempRoot, "remotes", "community.git");
  runGit(["init", "--bare", "-b", "main", communityRemote]);
  runGit(["--git-dir", communityRemote, "config", "http.receivepack", "true"]);
  runGit(["remote", "add", "origin", communityRemote], communityWork);
  runGit(["push", "origin", "main"], communityWork);
}

beforeAll(async () => {
  tempRoot = await mkdtemp(pathJoin(tmpdir(), "skills-manager-mobile-"));
  await seedRemote();
  serverUrl = "https://github.com/test/skills.git";

  liveHttpRequest = async (options) => {
    const api = options.url.match(
      /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)(\/[^?]*)?(?:\?(.*))?$/
    );
    if (!api) return apiError(404, "Unknown API route");
    const [, owner, repo, rawPath = "", query = ""] = api;
    const method = (options.method || "GET").toUpperCase();
    const requestBody = options.data
      ? (JSON.parse(Buffer.from(String(options.data), "base64").toString("utf8")) as Record<
          string,
          unknown
        >)
      : {};
    const gitDir = bareRepoFor(owner, repo);
    const path = decodeURIComponent(rawPath);

    if (path === "" || path === "/") {
      return apiJson({ default_branch: "main" });
    }

    const refMatch = path.match(/^\/git\/ref\/(.+)$/);
    if (refMatch && method === "GET") {
      const ref = decodeURIComponent(refMatch[1]);
      if (!ref.startsWith("heads/")) return apiError(404, "Reference not found");
      try {
        return apiJson({
          object: {
            sha: runGit(["--git-dir", gitDir, "rev-parse", `refs/${ref}`]).trim(),
          },
        });
      } catch {
        return apiError(404, "Reference not found");
      }
    }

    const commitMatch = path.match(/^\/git\/commits\/([0-9a-f]+)$/);
    if (commitMatch && method === "GET") {
      try {
        return apiJson({
          sha: commitMatch[1],
          tree: {
            sha: runGit([
              "--git-dir",
              gitDir,
              "rev-parse",
              `${commitMatch[1]}^{tree}`,
            ]).trim(),
          },
        });
      } catch {
        return apiError(404, "Commit not found");
      }
    }

    const treeMatch = path.match(/^\/git\/trees\/([0-9a-f]+)$/);
    if (treeMatch && method === "GET") {
      try {
        return apiJson({ tree: repoTreeRows(gitDir, treeMatch[1]), truncated: false });
      } catch {
        return apiError(404, "Tree not found");
      }
    }

    const blobMatch = path.match(/^\/git\/blobs\/([0-9a-f]+)$/);
    if (blobMatch && method === "GET") {
      try {
        const bytes = runGitBuffer(["--git-dir", gitDir, "cat-file", "-p", blobMatch[1]]);
        return apiJson({ content: bytes.toString("base64"), encoding: "base64" });
      } catch {
        return apiError(404, "Blob not found");
      }
    }

    const archiveMatch = path.match(/^\/tarball\/(.+)$/);
    if (archiveMatch && method === "GET") {
      try {
        const revision = decodeURIComponent(archiveMatch[1]);
        return apiBytes(
          runGitBuffer([
            "--git-dir",
            gitDir,
            "archive",
            "--format=tar.gz",
            "--prefix=mock/",
            revision,
          ])
        );
      } catch {
        return apiError(404, "Archive not found");
      }
    }

    if (path === "/commits" && method === "GET") {
      const branch = new URLSearchParams(query).get("sha") || "main";
      const rows = runGit([
        "--git-dir",
        gitDir,
        "log",
        "--format=%H%x09%an%x09%aI%x09%s",
        "-n",
        "6",
        branch,
      ])
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, author, date, message] = line.split("\t");
          return {
            sha,
            commit: { message, author: { name: author, date } },
          };
        });
      return apiJson(rows);
    }

    if (path === "/git/blobs" && method === "POST") {
      if (requestBody.encoding !== "base64" || typeof requestBody.content !== "string") {
        return apiError(422, "Invalid blob");
      }
      const sha = runGitInput(
        ["--git-dir", gitDir, "hash-object", "-w", "--stdin"],
        Buffer.from(requestBody.content, "base64")
      );
      return apiJson({ sha }, 201);
    }

    if (path === "/git/trees" && method === "POST") {
      try {
        const indexFile = pathJoin(tempRoot, `index-${Date.now()}-${Math.random()}`);
        const baseTree = String(requestBody.base_tree || "");
        runGitInput(["--git-dir", gitDir, "read-tree", baseTree], "", {
          GIT_INDEX_FILE: indexFile,
        });
        const changes = (requestBody.tree || []) as Array<{
          path?: string;
          mode?: string;
          sha?: string | null;
        }>;
        const indexInfo = changes
          .filter((change) => change.path)
          .map((change) =>
            change.sha === null
              ? `0 ${"0".repeat(40)}\t${change.path}`
              : `${change.mode || "100644"} ${change.sha}\t${change.path}`
          )
          .join("\n");
        if (indexInfo) {
          runGitInput(
            ["--git-dir", gitDir, "update-index", "--index-info"],
            `${indexInfo}\n`,
            { GIT_INDEX_FILE: indexFile }
          );
        }
        const sha = runGitInput(["--git-dir", gitDir, "write-tree"], "", {
          GIT_INDEX_FILE: indexFile,
        });
        return apiJson({ sha }, 201);
      } catch (error) {
        return apiError(422, String(error));
      }
    }

    if (path === "/git/commits" && method === "POST") {
      const treeSha = String(requestBody.tree || "");
      const parents = (requestBody.parents || []) as string[];
      const args = ["--git-dir", gitDir, "commit-tree", treeSha];
      for (const parent of parents) args.push("-p", parent);
      const sha = runGitInput(args, String(requestBody.message || "mobile commit"), {
        GIT_AUTHOR_NAME: "Skills Manager Android",
        GIT_AUTHOR_EMAIL: "android@skills-manager.local",
        GIT_COMMITTER_NAME: "Skills Manager Android",
        GIT_COMMITTER_EMAIL: "android@skills-manager.local",
        GIT_AUTHOR_DATE: new Date().toISOString(),
        GIT_COMMITTER_DATE: new Date().toISOString(),
      });
      return apiJson({ sha }, 201);
    }

    const refsMatch = path.match(/^\/git\/refs\/(.+)$/);
    if (refsMatch && method === "PATCH") {
      const ref = decodeURIComponent(refsMatch[1]);
      const next = String(requestBody.sha || "");
      const current = runGit([
        "--git-dir",
        gitDir,
        "rev-parse",
        `refs/${ref}`,
      ]).trim();
      if (requestBody.force !== true && current !== next) {
        try {
          runGit([
            "--git-dir",
            gitDir,
            "merge-base",
            "--is-ancestor",
            current,
            next,
          ]);
        } catch {
          return apiError(422, "Reference update is not a fast-forward");
        }
      }
      runGit(["--git-dir", gitDir, "update-ref", `refs/${ref}`, next, current]);
      return apiJson({ object: { sha: next } });
    }

    return apiError(404, `Unsupported API route ${method} ${path}`);
  };
  httpRequest.mockImplementation(liveHttpRequest);

  const { AndroidGitRepository: Repository } = await import("../src/mobile/GitRepository");
  RepositoryClass = Repository;
  repository = await Repository.connectConnection(
    {
      owner: "test",
      repo: "skills",
      branch: "main",
      remoteUrl: serverUrl,
    },
    "test-token"
  );
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("Android Git repository integration", () => {
  it("loads through GitHub API, commits changes, and manages preset membership", async () => {
    const initial = await repository.snapshot();
    expect(
      httpRequest.mock.calls.every(([options]) =>
        String(options.url).startsWith("https://api.github.com/")
      )
    ).toBe(true);
    expect(initial.skills.map((skill) => skill.name).sort()).toEqual(["alpha", "beta"]);
    expect(initial.presets[0].skillIds.sort()).toEqual([alphaId, betaId].sort());

    const created = await repository.saveSkill({
      name: "gamma",
      description: "created on Android",
      tags: ["mobile"],
      content: "# Gamma\n\nCreated through the mobile repository layer.",
    });
    const gamma = created.snapshot.skills.find((skill) => skill.name === "gamma")!;
    expect(gamma).toBeTruthy();

    const assigned = await repository.setPresetSkill(presetId, gamma.id, true);
    expect(assigned.snapshot.presets[0].skillIds).toContain(gamma.id);

    const deleted = await repository.deleteSkill(alphaId);
    expect(deleted.snapshot.skills.some((skill) => skill.id === alphaId)).toBe(false);
    expect(deleted.snapshot.skills.some((skill) => skill.id === betaId)).toBe(true);
    expect(deleted.snapshot.skills.some((skill) => skill.id === gamma.id)).toBe(true);
    expect(deleted.snapshot.presets[0].skillIds.sort()).toEqual([betaId, gamma.id].sort());

    const betaMembership = runGit([
      "--git-dir",
      remoteDir,
      "show",
      `main:.skills-manager/scenario-skills/${presetId}/${betaId}.json`,
    ]);
    expect(JSON.parse(betaMembership).skill_id).toBe(betaId);
    expect(() =>
      runGit([
        "--git-dir",
        remoteDir,
        "show",
        `main:.skills-manager/skills/${alphaId}.json`,
      ])
    ).toThrow();
    expect(
      runGit(["--git-dir", remoteDir, "show", "main:gamma/SKILL.md"])
    ).toContain("created on Android");
  });

  it("falls back to retrying Blob sync when the repository archive is unavailable", async () => {
    let failedBlob = false;
    httpRequest.mockImplementation(async (options) => {
      if (options.url.includes("/tarball/")) return apiError(404, "Archive unavailable");
      if (
        options.method === "GET" &&
        options.url.includes("/git/blobs/") &&
        !failedBlob
      ) {
        failedBlob = true;
        throw new Error("Network request failed");
      }
      return liveHttpRequest(options);
    });
    const forced = await repository.forceSyncRemote();
    expect(failedBlob).toBe(true);
    expect(forced.snapshot.skills.some((skill) => skill.name === "gamma")).toBe(true);
    httpRequest.mockImplementation(liveHttpRequest);
  });

  it("opens an existing cache without waiting for the network", async () => {
    httpRequest.mockClear();
    const reopened = await RepositoryClass.connectConnection(
      {
        owner: "test",
        repo: "skills",
        branch: "main",
        remoteUrl: serverUrl,
      },
      "test-token"
    );
    expect(httpRequest).not.toHaveBeenCalled();
    const snapshot = await reopened.snapshot();
    expect(snapshot.skills.some((skill) => skill.name === "gamma")).toBe(true);
    expect(snapshot.sync.pendingChanges).toBe(0);
  });

  it("keeps a local change when the API write fails, then recovers on sync", async () => {
    httpRequest.mockImplementation(async (options) => {
      if (
        (options.method === "POST" || options.method === "PATCH") &&
        options.url.startsWith("https://api.github.com/repos/test/skills/")
      ) {
        throw new Error("Network request failed");
      }
      return liveHttpRequest(options);
    });

    const saved = await repository.saveSkill({
      name: "offline-change",
      description: "written while the push endpoint is unavailable",
      tags: ["offline"],
      content: "# Offline\n\nThe local commit must survive.",
    });
    expect(saved.pushed).toBe(false);
    expect(saved.notice).toContain("保存在手机上");
    expect(saved.snapshot.skills.some((skill) => skill.name === "offline-change")).toBe(true);
    expect(() =>
      runGit(["--git-dir", remoteDir, "show", "main:offline-change/SKILL.md"])
    ).toThrow();

    httpRequest.mockImplementation(liveHttpRequest);
    const recovered = await repository.sync();
    expect(recovered.pushed).toBe(true);
    expect(
      runGit(["--git-dir", remoteDir, "show", "main:offline-change/SKILL.md"])
    ).toContain("The local commit must survive.");
  });

  it("merges remote-only files changed since the local cache was loaded", async () => {
    httpRequest.mockImplementation(async (options) => {
      if (
        (options.method === "POST" || options.method === "PATCH") &&
        options.url.startsWith("https://api.github.com/repos/test/skills/")
      ) {
        throw new Error("Network request failed");
      }
      return liveHttpRequest(options);
    });
    const queued = await repository.saveSkill({
      name: "refresh-recovery",
      description: "committed while cache refresh later fails",
      tags: [],
      content: "# Refresh recovery",
    });
    expect(queued.pushed).toBe(false);

    commitFileToBare(
      remoteDir,
      "main",
      "remote-only.txt",
      "must not be deleted\n",
      "remote-only change"
    );

    httpRequest.mockImplementation(liveHttpRequest);
    const committed = await repository.sync();
    expect(committed.pushed).toBe(true);
    expect(committed.notice).toBeNull();

    const recovered = await repository.sync();
    expect(recovered.pushed).toBe(true);
    expect(
      runGit(["--git-dir", remoteDir, "show", "main:remote-only.txt"])
    ).toContain("must not be deleted");
    expect(
      runGit(["--git-dir", remoteDir, "show", "main:refresh-recovery/SKILL.md"])
    ).toContain("Refresh recovery");
  });

  it("does not overwrite a path created remotely after the local baseline", async () => {
    httpRequest.mockImplementation(async (options) => {
      if (
        (options.method === "POST" || options.method === "PATCH") &&
        options.url.startsWith("https://api.github.com/repos/test/skills/")
      ) {
        throw new Error("Network request failed");
      }
      return liveHttpRequest(options);
    });
    const queued = await repository.saveSkill({
      name: "collision",
      description: "local version",
      tags: [],
      content: "# Local collision",
    });
    expect(queued.pushed).toBe(false);

    commitFileToBare(
      remoteDir,
      "main",
      "collision/SKILL.md",
      "# Remote collision\n",
      "remote collision"
    );

    httpRequest.mockImplementation(liveHttpRequest);
    const conflicted = await repository.sync();
    expect(conflicted.pushed).toBe(false);
    expect(conflicted.notice).toContain("冲突");
    expect(
      runGit(["--git-dir", remoteDir, "show", "main:collision/SKILL.md"])
    ).toContain("Remote collision");
  });

  it("force sync discards every pending local change and restores the remote worktree", async () => {
    httpRequest.mockImplementation(async (options) => {
      if (
        (options.method === "POST" || options.method === "PATCH") &&
        options.url.startsWith("https://api.github.com/repos/test/skills/")
      ) {
        throw new Error("Network request failed");
      }
      return liveHttpRequest(options);
    });
    const localOnly = await repository.saveSkill({
      name: "force-sync-discard",
      description: "must be discarded",
      tags: [],
      content: "# Local only",
    });
    expect(localOnly.pushed).toBe(false);
    expect(
      localOnly.snapshot.skills.some((skill) => skill.name === "force-sync-discard")
    ).toBe(true);

    httpRequest.mockImplementation(liveHttpRequest);
    const forced = await repository.forceSyncRemote();
    expect(
      forced.snapshot.skills.some((skill) => skill.name === "force-sync-discard")
    ).toBe(false);
    expect(forced.snapshot.sync.localHead).toBe(forced.snapshot.sync.remoteHead);
    expect(() =>
      runGit(["--git-dir", remoteDir, "show", "main:force-sync-discard/SKILL.md"])
    ).toThrow();
  });

  it("rolls back a partially downloaded package install and keeps the preview retryable", async () => {
    const preview = await repository.previewRemoteSkills(
      "https://github.com/test/community.git"
    );
    expect(preview.skills).toHaveLength(1);
    const packagePreview = preview.skills[0];
    const betaBlob = runGit([
      "--git-dir",
      communityRemote,
      "rev-parse",
      "main:skills/remote-beta/SKILL.md",
    ]).trim();
    httpRequest.mockImplementation(async (options) => {
      if (options.url.endsWith(`/git/blobs/${betaBlob}`)) {
        throw new Error("Network request failed");
      }
      return liveHttpRequest(options);
    });

    try {
      await expect(
        repository.installRemoteSkills(
          preview,
          preview.skills.map((skill) => ({ relPath: skill.relPath, name: skill.name }))
        )
      ).rejects.toThrow();
    } finally {
      httpRequest.mockImplementation(liveHttpRequest);
    }

    const afterFailure = await repository.snapshot();
    const namesAfterFailure = afterFailure.skills.map((skill) => skill.name);
    expect(namesAfterFailure).not.toContain("community");

    const retried = await repository.installRemoteSkills(preview, [
      { relPath: packagePreview.relPath, name: packagePreview.name },
    ]);
    const retriedPackage = retried.snapshot.skills.find(
      (skill) => skill.name === "community"
    )!;
    expect(retriedPackage).toBeTruthy();
    await repository.deleteSkill(retriedPackage.id);

    const remoteTree = runGit(["--git-dir", remoteDir, "ls-tree", "-r", "--name-only", "main"]);
    expect(remoteTree).not.toContain("community/");
  });

  it("installs an external repository as one package and updates nested skills together", async () => {
    const preview = await repository.previewRemoteSkills(
      "https://github.com/test/community.git"
    );
    expect(preview.skills.map((skill) => skill.name)).toEqual(["community"]);
    const packagePreview = preview.skills[0];

    const installed = await repository.installRemoteSkills(preview, [
      { relPath: packagePreview.relPath, name: packagePreview.name },
    ]);
    const installedPackage = installed.snapshot.skills.find(
      (skill) => skill.name === "community"
    )!;
    expect(installedPackage.source.type).toBe("git");
    expect(installedPackage.source.ref).toBe("https://github.com/test/community.git");
    expect(installedPackage.source.subpath).toBeNull();
    expect(installedPackage.updateStatus).toBe("up_to_date");
    expect(installedPackage.content).toContain("remote-alpha");
    expect(installedPackage.content).toContain("remote-beta");
    expect(
      installed.snapshot.skills.filter(
        (skill) => skill.source.ref === "https://github.com/test/community.git"
      )
    ).toHaveLength(1);
    const installedTree = runGit(["--git-dir", remoteDir, "ls-tree", "-r", "--name-only", "main"]);
    expect(installedTree).toContain("community/SKILL.md");
    expect(installedTree).toContain("community/skills/remote-alpha/SKILL.md");
    expect(installedTree).toContain("community/skills/remote-beta/SKILL.md");
    const installedLink = runGit([
      "--git-dir",
      remoteDir,
      "ls-tree",
      "-r",
      "main",
      "--",
      "community/skills/remote-alpha/reference-link.md",
    ]);
    expect(installedLink).toContain("120000 blob");
    expect(
      runGit([
        "--git-dir",
        remoteDir,
        "ls-tree",
        "-r",
        "main",
        "--",
        "community/skills/remote-alpha/run.sh",
      ])
    ).toContain("100755 blob");
    expect(installedTree).not.toContain("community/skills/remote-alpha/node_modules/");
    expect(installedTree).not.toContain("community/skills/remote-alpha/.hub/");

    const updateStateKey = `skills-manager.mobile.updates.${repoStorageKey(serverUrl)}`;
    const savedUpdateStates = localStorage.getItem(updateStateKey);
    expect(savedUpdateStates).not.toBeNull();
    localStorage.removeItem(updateStateKey);
    const withoutBaseline = await repository.checkRemoteUpdates();
    expect(
      withoutBaseline.snapshot.skills.find((skill) => skill.id === installedPackage.id)
        ?.updateStatus
    ).toBe("unknown");
    const baseline = await repository.establishRemoteBaseline(installedPackage.id);
    expect(
      baseline.snapshot.skills.find((skill) => skill.id === installedPackage.id)?.updateStatus
    ).toBe("up_to_date");

    await repository.saveSkill({
      id: installedPackage.id,
      name: installedPackage.name,
      description: installedPackage.description ?? "",
      tags: ["keep-me"],
      content: installedPackage.content,
    });

    await writeFile(
      pathJoin(communityWork, "skills", "remote-alpha", "SKILL.md"),
      '---\nname: "remote-alpha"\ndescription: "updated upstream"\n---\n\n# Updated upstream\n'
    );
    runGit(["add", "-A"], communityWork);
    runGit(["commit", "-m", "update remote alpha"], communityWork);
    runGit(["push", "origin", "main"], communityWork);

    const checked = await repository.checkRemoteUpdates();
    const withUpdate = checked.snapshot.skills.find(
      (skill) => skill.id === installedPackage.id
    )!;
    expect(withUpdate.lastCheckError).toBeNull();
    expect(withUpdate.updateStatus).toBe("update_available");
    expect(
      checked.snapshot.skills.find((skill) => skill.id === betaId)?.updateStatus
    ).toBe("local_only");
    expect(checked.notice).toContain("已跳过");

    const rechecked = await repository.checkRemoteUpdates();
    expect(
      rechecked.snapshot.skills.find((skill) => skill.id === installedPackage.id)?.updateStatus
    ).toBe("update_available");

    const updated = await repository.updateRemoteSkills([installedPackage.id]);
    const updatedSkill = updated.snapshot.skills.find(
      (skill) => skill.id === installedPackage.id
    )!;
    expect(updatedSkill.updateStatus).toBe("up_to_date");
    expect(updatedSkill.tags).toEqual(["keep-me"]);
    expect(
      runGit([
        "--git-dir",
        remoteDir,
        "show",
        "main:community/skills/remote-alpha/SKILL.md",
      ])
    ).toContain("Updated upstream");

    const afterUpdate = await repository.checkRemoteUpdates();
    expect(
      afterUpdate.snapshot.skills.find((skill) => skill.id === installedPackage.id)?.updateStatus
    ).toBe("up_to_date");

    await chmod(pathJoin(communityWork, "skills", "remote-alpha", "run.sh"), 0o644);
    runGit(["add", "-A"], communityWork);
    runGit(["commit", "-m", "remove executable mode"], communityWork);
    runGit(["push", "origin", "main"], communityWork);
    const modeCheck = await repository.checkRemoteUpdates();
    expect(
      modeCheck.snapshot.skills.find((skill) => skill.id === installedPackage.id)?.updateStatus
    ).toBe("update_available");
    await repository.updateRemoteSkills([installedPackage.id]);
    expect(
      runGit([
        "--git-dir",
        remoteDir,
        "ls-tree",
        "-r",
        "main",
        "--",
        "community/skills/remote-alpha/run.sh",
      ])
    ).toContain("100644 blob");
  });

  it("rolls back every package when a multi-package update is cancelled", async () => {
    const secondPreview = await repository.previewRemoteSkills(
      "https://github.com/test/community.git"
    );
    const installedSecond = await repository.installRemoteSkills(secondPreview, [
      {
        relPath: secondPreview.skills[0].relPath,
        name: secondPreview.skills[0].name,
      },
    ]);
    const packages = installedSecond.snapshot.skills.filter(
      (skill) => skill.source.ref === "https://github.com/test/community.git"
    );
    expect(packages).toHaveLength(2);
    const [firstPackage, secondPackage] = packages;

    await writeFile(
      pathJoin(communityWork, "skills", "remote-beta", "SKILL.md"),
      '---\nname: "remote-beta"\ndescription: "cancelled beta"\n---\n\n# Cancelled beta\n'
    );
    runGit(["add", "-A"], communityWork);
    runGit(["commit", "-m", "prepare cancelled update"], communityWork);
    runGit(["push", "origin", "main"], communityWork);

    const betaBlob = runGit([
      "--git-dir",
      communityRemote,
      "rev-parse",
      "main:skills/remote-beta/SKILL.md",
    ]).trim();
    httpRequest.mockImplementation(async (options) => {
      if (options.url.endsWith(`/git/blobs/${betaBlob}`)) {
        await repository.cancelNetworkOperations();
      }
      return liveHttpRequest(options);
    });
    try {
      await expect(
        repository.updateRemoteSkills([firstPackage.id, secondPackage.id])
      ).rejects.toThrow();
    } finally {
      httpRequest.mockImplementation(liveHttpRequest);
    }

    const afterCancel = await repository.snapshot();
    const firstAfter = afterCancel.skills.find((skill) => skill.id === firstPackage.id)!;
    const secondAfter = afterCancel.skills.find((skill) => skill.id === secondPackage.id)!;
    expect(firstAfter.source.revision).toBe(firstPackage.source.revision);
    expect(secondAfter.source.revision).toBe(secondPackage.source.revision);
    expect(afterCancel.sync.phase).not.toBe("dirty");
    expect(
      runGit([
        "--git-dir",
        remoteDir,
        "show",
        "main:community/skills/remote-beta/SKILL.md",
      ])
    ).not.toContain("Cancelled beta");
  });

  it("opens the cached repository and queues API commits while offline", async () => {
    httpRequest.mockImplementation(async () => {
      throw new Error("Network request failed");
    });
    const offline = await RepositoryClass.connectConnection(
      {
        owner: "test",
        repo: "skills",
        branch: "main",
        remoteUrl: serverUrl,
      },
      "test-token"
    );
    const snapshot = await offline.snapshot();
    expect(snapshot.skills.some((skill) => skill.name === "offline-change")).toBe(true);

    const saved = await offline.saveSkill({
      name: "offline-edit",
      description: "edited with no network",
      tags: ["offline"],
      content: "# Offline edit\n\nQueue this commit for the next network connection.",
    });
    expect(saved.pushed).toBe(false);
    expect(saved.notice).toContain("保存在手机上");
    expect(saved.snapshot.skills.some((skill) => skill.name === "offline-edit")).toBe(true);
    expect(saved.snapshot.sync.phase).toBe("dirty");
    httpRequest.mockImplementation(liveHttpRequest);
  });

  it("opens the cache when GitHub rate-limits API requests", async () => {
    httpRequest.mockImplementation(async () => ({
      ...apiJson({ message: "API rate limit exceeded" }, 403),
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
      },
    }));
    const limited = await RepositoryClass.connectConnection(
      {
        owner: "test",
        repo: "skills",
        branch: "main",
        remoteUrl: serverUrl,
      },
      "test-token"
    );
    const snapshot = await limited.snapshot();
    expect(snapshot.skills.some((skill) => skill.name === "offline-edit")).toBe(true);
    httpRequest.mockImplementation(liveHttpRequest);
  });
});
