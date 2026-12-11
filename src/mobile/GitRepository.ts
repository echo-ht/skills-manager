import { Buffer } from "buffer";
import { Capacitor, CapacitorHttp, registerPlugin } from "@capacitor/core";
import * as git from "isomorphic-git";
import type { GitHttpRequest, GitHttpResponse, HttpClient } from "isomorphic-git";
import LightningFS from "@isomorphic-git/lightning-fs";
import {
  MOBILE_SCHEMA_VERSION,
  MobileGitError,
  formatJson,
  friendlyGitError,
  newId,
  parseInstallSource,
  parseRemoteUrl,
  parseSkillMarkdown,
  renderSkillMarkdown,
  repoStorageKey,
  skillPathKey,
  slugifySkillName,
  sortTags,
  type GitCommitSummary,
  type MobilePreset,
  type MobileSkill,
  type MutationResult,
  type ParsedInstallSource,
  type PresetDraft,
  type PresetMembership,
  type PresetMembershipMetaFile,
  type PresetMetaFile,
  type RemoteInstallSession,
  type RemoteSkillInstallItem,
  type RemoteSkillPreview,
  type RepoConnection,
  type RepoSnapshot,
  type SkillDraft,
  type SkillMetaFile,
  type SkillUpdateStatus,
  type SyncPhase,
  type SyncSummary,
} from "./model";

type LightningPromiseFs = InstanceType<typeof LightningFS>["promises"];

const FS_NAME = "skills-manager-mobile";
const REPO_ROOT = "/skills-manager";
const CACHE_ROOT = "/skills-manager-cache";
const REMOTE_PREVIEW_PREFIX = "remote-preview-";
const TRANSIENT_CACHE_PREFIXES = [REMOTE_PREVIEW_PREFIX, "hydrate-"];
const APP_AUTHOR = { name: "Skills Manager Android", email: "android@skills-manager.local" };
const META = ".skills-manager";
const IGNORED_REMOTE_SEGMENTS = new Set([".hub", ".git", "node_modules", ".skills-manager"]);

interface StoredUpdateState {
  stateVersion: number;
  status: SkillUpdateStatus;
  lastCheckedAt: number | null;
  error: string | null;
  resolvedUrl: string | null;
  revision: string | null;
  remoteRevision: string | null;
}

interface LegacyRemoteState {
  head?: string;
  localDirty?: boolean;
}

interface GithubContentEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "submodule";
  sha: string;
  size?: number;
  mode?: string;
}

interface GithubTreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  mode?: string;
}

interface GithubTreeResponse {
  tree: GithubTreeEntry[];
  truncated?: boolean;
}

const fs = new LightningFS(FS_NAME);
const rawWriteFile = fs.promises.writeFile.bind(fs.promises);
/** @internal Raw writer used only to reproduce legacy IndexedDB records in tests. */
export const mobileFsRawWriteFile = rawWriteFile;
fs.promises.writeFile = (filepath, data, options) => {
  const exact = typeof data === "string" || (
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
  )
    ? data
    : new Uint8Array(data);
  return rawWriteFile(filepath, exact, options);
};
const pfs: LightningPromiseFs = fs.promises;
/** @internal Shared backing filesystem for integration tests. */
export const mobileFs = fs;

// isomorphic-git's transitive hash dependencies expect Node's Buffer global
// even though Vite otherwise treats "buffer" as a browser-incompatible builtin.
const runtime = globalThis as typeof globalThis & { Buffer?: typeof Buffer };
runtime.Buffer ??= Buffer;

interface NativeGitHttpPlugin {
  request(options: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    data?: string;
    timeoutMs?: number;
  }): Promise<{
    status: number;
    url: string;
    headers: Record<string, string>;
    data: string;
  }>;
  cancel(): Promise<void>;
}

const NativeGitHttp = registerPlugin<NativeGitHttpPlugin>("GitHttp");

function join(...parts: string[]): string {
  return parts
    .filter(Boolean)
    .join("/")
    .replace(/\/+/g, "/")
    .replace(/^([^/])/, "/$1");
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function safeId(value: string, label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new MobileGitError(`仓库包含无效的 ${label}`, "INVALID_REPO");
  }
  return value;
}

function safeRelativePath(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  if (
    !normalized ||
    parts.some((part) => part === "" || part === "." || part === "..") ||
    parts[0] === ".git"
  ) {
    throw new MobileGitError("仓库包含不安全的 Skill 路径", "INVALID_REPO");
  }
  return normalized;
}

async function exists(path: string): Promise<boolean> {
  try {
    await pfs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function mkdirp(path: string): Promise<void> {
  if (!path || path === "/" || (await exists(path))) return;
  await mkdirp(dirname(path));
  try {
    await pfs.mkdir(path);
  } catch (error) {
    if (!/exist/i.test(String(error))) throw error;
  }
}

async function writeText(path: string, value: string): Promise<void> {
  await mkdirp(dirname(path));
  await pfs.writeFile(path, value, "utf8");
}

async function readText(path: string): Promise<string> {
  return pfs.readFile(path, "utf8");
}

async function removeTree(path: string): Promise<void> {
  if (!(await exists(path))) return;
  const stat = await pfs.lstat(path);
  if (!stat.isDirectory()) {
    await pfs.unlink(path);
    return;
  }
  for (const entry of await pfs.readdir(path)) await removeTree(join(path, entry));
  await pfs.rmdir(path);
}

async function walkFiles(root: string, maxDepth = 7): Promise<string[]> {
  if (!(await exists(root))) return [];
  const output: string[] = [];
  async function visit(path: string, depth: number) {
    if (depth > maxDepth) return;
    for (const entry of await pfs.readdir(path)) {
      if (entry === ".git" || entry === META) continue;
      const child = join(path, entry);
      const stat = await pfs.lstat(child);
      if (stat.isDirectory()) await visit(child, depth + 1);
      else if (stat.isFile() || stat.isSymbolicLink()) output.push(child);
    }
  }
  await visit(root, 0);
  return output;
}

async function compactStoredFiles(root: string): Promise<void> {
  if (!(await exists(root))) return;
  for (const entry of await pfs.readdir(root)) {
    if (entry === ".git") continue;
    const path = join(root, entry);
    const stat = await pfs.lstat(path);
    if (stat.isDirectory()) {
      await compactStoredFiles(path);
    } else if (stat.isFile()) {
      // LightningFS persists the complete backing ArrayBuffer of an
      // IndexedDB TypedArray. Copy each old API-era archive view so files no
      // longer retain the full decompressed tarball in every record.
      const bytes = await pfs.readFile(path);
      const compact = new Uint8Array(bytes.byteLength);
      compact.set(bytes);
      await pfs.writeFile(path, compact);
    }
  }
}

async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const payload = new Uint8Array(header.length + bytes.length);
  payload.set(header);
  payload.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", payload);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function worktreeBlobSha(path: string): Promise<string> {
  const stat = await pfs.lstat(path);
  const bytes = stat.isSymbolicLink()
    ? new TextEncoder().encode(await pfs.readlink(path))
    : await pfs.readFile(path);
  return gitBlobSha(bytes);
}

async function cleanupTransientCache(): Promise<void> {
  if (!(await exists(CACHE_ROOT))) return;
  for (const entry of await pfs.readdir(CACHE_ROOT)) {
    if (TRANSIENT_CACHE_PREFIXES.some((prefix) => entry.startsWith(prefix))) {
      await removeTree(join(CACHE_ROOT, entry));
    }
  }
}

function safeRepoRelativePath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (
    !normalized ||
    normalized.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new MobileGitError("上游 Skill 路径不安全", "INVALID_REPO");
  }
  return normalized;
}

function isIgnoredRemotePath(path: string): boolean {
  return path.split("/").some((part) => IGNORED_REMOTE_SEGMENTS.has(part));
}

async function readJsonDirectory<T>(path: string): Promise<T[]> {
  if (!(await exists(path))) return [];
  const records: T[] = [];
  for (const entry of await pfs.readdir(path)) {
    if (!entry.endsWith(".json")) continue;
    try {
      records.push(JSON.parse(await readText(join(path, entry))) as T);
    } catch {
      // One malformed record should not make every other skill unreachable.
    }
  }
  return records;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function collectBody(body?: AsyncIterableIterator<Uint8Array>): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  // ponytail: the Capacitor bridge buffers each Git request. Move to a
  // streaming native HTTP plugin if repositories regularly exceed ~100 MB.
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    total += chunk.length;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function oneChunk(body?: Uint8Array): AsyncIterableIterator<Uint8Array> {
  return (async function* iterator() {
    if (body && body.length) yield body;
  })();
}

const nativeGitHttp: HttpClient = {
  async request(request: GitHttpRequest): Promise<GitHttpResponse> {
    try {
      const requestBody = await collectBody(request.body);
      if (isNativeAndroid()) {
        const response = await NativeGitHttp.request({
          url: request.url,
          method: request.method ?? "GET",
          headers: {
            ...(request.headers ?? {}),
            "User-Agent": navigator.userAgent,
            "Accept-Encoding": "identity",
          },
          data: requestBody.length ? bytesToBase64(requestBody) : undefined,
          timeoutMs: request.fetchOptions?.timeoutMs as number | undefined,
        });
        const bytes = response.data ? base64ToBytes(response.data) : new Uint8Array();
        request.onProgress?.({ phase: "Receiving", loaded: bytes.length, total: bytes.length });
        return {
          url: response.url ?? request.url,
          method: request.method,
          headers: response.headers,
          body: oneChunk(bytes),
          statusCode: response.status,
          statusMessage: String(response.status),
        };
      }

      const headers: Record<string, string> = {
        ...(request.headers ?? {}),
        "x-cap-user-agent": navigator.userAgent,
      };
      const response = await CapacitorHttp.request({
        url: request.url,
        method: request.method ?? "GET",
        headers,
        data: requestBody.length ? bytesToBase64(requestBody) : undefined,
        dataType: requestBody.length ? "file" : undefined,
        responseType: "arraybuffer",
        connectTimeout: 30_000,
        readTimeout: 180_000,
      });
      const bytes =
        typeof response.data === "string"
          ? base64ToBytes(response.data)
          : response.data instanceof ArrayBuffer
            ? new Uint8Array(response.data)
            : new TextEncoder().encode(
                typeof response.data === "string" ? response.data : JSON.stringify(response.data)
              );
      request.onProgress?.({ phase: "Receiving", loaded: bytes.length, total: bytes.length });
      return {
        url: response.url ?? request.url,
        method: request.method,
        headers: response.headers,
        body: oneChunk(bytes),
        statusCode: response.status,
        statusMessage: String(response.status),
      };
    } catch (error) {
      throw friendlyGitError(error);
    }
  },
};

function remoteRef(branch: string): string {
  return `refs/remotes/origin/${branch}`;
}

function phaseFor(localHead: string | null, remoteHead: string | null): SyncPhase {
  if (!localHead && !remoteHead) return "current";
  if (localHead === remoteHead) return "current";
  return "unknown";
}

export class AndroidGitRepository {
  readonly connection: RepoConnection;
  readonly dir: string;
  readonly repoKey: string;
  private readonly token: string;
  private networkCancelled = false;
  private readonly remotePreviewSessions = new Map<
    string,
    {
      source: ParsedInstallSource;
      branch: string;
      revision: string;
      tree: GithubTreeEntry[];
    }
  >();

  constructor(connection: RepoConnection, token: string) {
    this.connection = connection;
    this.token = token;
    this.repoKey = repoStorageKey(connection.remoteUrl);
    this.dir = join(REPO_ROOT, this.repoKey);
  }

  private beginNetworkOperation(): void {
    this.networkCancelled = false;
  }

  private ensureNetworkOperationActive(): void {
    if (this.networkCancelled) {
      throw new MobileGitError("操作已取消，本地数据没有被覆盖。", "CANCELLED");
    }
  }

  private updateStateKey(): string {
    return `skills-manager.mobile.updates.${this.repoKey}`;
  }

  private loadUpdateStates(): Record<string, StoredUpdateState> {
    try {
      const states = JSON.parse(localStorage.getItem(this.updateStateKey()) || "{}") as Record<
        string,
        StoredUpdateState
      >;
      for (const [id, state] of Object.entries(states)) {
        if (state.stateVersion === 2) continue;
        const trustedRevision = state.status === "up_to_date" ? state.revision : null;
        states[id] = {
          ...state,
          // Before v2, update checks overwrote the installed revision with the
          // remote head, so a pending update could look "up to date" next time.
          revision: trustedRevision,
          status: trustedRevision
            ? state.status
            : state.status === "local_only" ||
                state.status === "no_upstream" ||
                state.status === "error"
              ? state.status
              : "unknown",
          remoteRevision: state.remoteRevision ?? state.revision ?? null,
          stateVersion: 2,
        };
      }
      return states;
    } catch {
      return {};
    }
  }

  private saveUpdateStates(states: Record<string, StoredUpdateState>): void {
    localStorage.setItem(this.updateStateKey(), JSON.stringify(states));
  }

  private setUpdates(
    updates: Array<{
      id: string;
      status: SkillUpdateStatus;
      resolvedUrl?: string | null;
      revision?: string | null;
      remoteRevision?: string | null;
      error?: string | null;
    }>
  ): void {
    const states = this.loadUpdateStates();
    const checkedAt = Date.now();
    for (const update of updates) {
      states[update.id] = {
        stateVersion: 2,
        status: update.status,
        lastCheckedAt: checkedAt,
        error: update.error ?? null,
        resolvedUrl: update.resolvedUrl ?? states[update.id]?.resolvedUrl ?? null,
        revision: update.revision ?? states[update.id]?.revision ?? null,
        remoteRevision:
          update.remoteRevision ??
          update.revision ??
          states[update.id]?.remoteRevision ??
          null,
      };
    }
    this.saveUpdateStates(states);
  }

  static async connect(
    remoteInput: string,
    token: string,
    onProgress?: (message: string) => void
  ): Promise<AndroidGitRepository> {
    return this.connectConnection(parseRemoteUrl(remoteInput), token, onProgress);
  }

  static async connectConnection(
    connection: RepoConnection,
    token: string,
    onProgress?: (message: string) => void
  ): Promise<AndroidGitRepository> {
    if (!token.trim()) throw new MobileGitError("请输入 GitHub Personal Access Token", "AUTH");
    const repo = new AndroidGitRepository(connection, token.trim());
    await mkdirp(REPO_ROOT);
    await cleanupTransientCache();

    if (await exists(join(repo.dir, ".git"))) {
      onProgress?.("正在连接本地仓库…");
      let usable = false;
      try {
        const head = await git.resolveRef({ fs, dir: repo.dir, ref: "HEAD" });
        await git.readCommit({ fs, dir: repo.dir, oid: head });
        usable = true;
      } catch {
        // A process can die while cloning, leaving a .git directory without a
        // readable HEAD commit. Replace that partial clone instead of opening
        // a repository whose reads and writes will fail.
      }
      if (usable) {
        const localBranch = await git.currentBranch({
          fs,
          dir: repo.dir,
          fullname: false,
        }).catch(() => undefined);
        if (localBranch) repo.connection.branch = localBranch;
        try {
          const info = await git.getRemoteInfo({
            http: nativeGitHttp,
            url: connection.remoteUrl,
            onAuth: () => ({ username: "x-access-token", password: repo.token }),
          });
          const branch = info.HEAD?.replace("refs/heads/", "") || connection.branch;
          if (!localBranch) repo.connection.branch = branch;
        } catch {
          // The local clone is complete and usable without a network round-trip.
          // Sync will surface the connection problem while the user can still
          // read and edit the on-device repository.
        }
        await removeTree(repo.migrationFlagPath()).catch(() => undefined);
        return repo;
      }
      if (await exists(repo.migrationFlagPath())) {
        await removeTree(join(repo.dir, ".git"));
        await removeTree(repo.migrationFlagPath()).catch(() => undefined);
      } else {
        await removeTree(repo.dir);
      }
    }

    onProgress?.("正在读取远端仓库…");
    let hasCachedWorktree =
      (await exists(repo.dir)) && (await pfs.readdir(repo.dir)).length > 0;
    const legacyCacheIsClean = hasCachedWorktree && (await repo.legacyCacheIsClean());
    try {
      const info = await git.getRemoteInfo({
        http: nativeGitHttp,
        url: connection.remoteUrl,
        onAuth: () => ({ username: "x-access-token", password: repo.token }),
      });
      const branch = info.HEAD?.replace("refs/heads/", "") || connection.branch;
      repo.connection.branch = branch;
      if (legacyCacheIsClean) {
        onProgress?.("正在清理旧版膨胀缓存…");
        await removeTree(repo.dir);
        await removeTree(repo.legacyRemoteStatePath()).catch(() => undefined);
        hasCachedWorktree = false;
      }
      if (hasCachedWorktree) {
        await repo.adoptCachedWorktree(onProgress);
        return repo;
      }
      onProgress?.("正在克隆到手机本地…");
      await git.clone({
        fs,
        http: nativeGitHttp,
        dir: repo.dir,
        url: connection.remoteUrl,
        ref: branch,
        singleBranch: true,
        onAuth: () => ({ username: "x-access-token", password: repo.token }),
        onProgress: (event) =>
          onProgress?.(
            event.total
              ? `正在克隆 ${Math.min(99, Math.round((event.loaded / event.total) * 100))}%`
              : "正在克隆到手机本地…"
          ),
      });
      return repo;
    } catch (error) {
      if (!hasCachedWorktree) await removeTree(repo.dir).catch(() => undefined);
      throw friendlyGitError(error);
    }
  }

  private auth() {
    return { username: "x-access-token", password: this.token };
  }

  private legacyRemoteStatePath(): string {
    return join(CACHE_ROOT, `remote-state-${this.repoKey}.json`);
  }

  private migrationFlagPath(): string {
    return join(CACHE_ROOT, `migration-${this.repoKey}.flag`);
  }

  private async legacyCacheIsClean(): Promise<boolean> {
    const state = await this.loadLegacyRemoteState();
    return state?.localDirty === false;
  }

  private async loadLegacyRemoteState(): Promise<LegacyRemoteState | null> {
    try {
      return JSON.parse(
        await readText(this.legacyRemoteStatePath())
      ) as LegacyRemoteState;
    } catch {
      return null;
    }
  }

  private async adoptCachedWorktree(onProgress?: (message: string) => void): Promise<void> {
    onProgress?.("正在把本地缓存接入 Git…");
    const gitDir = join(this.dir, ".git");
    try {
      await writeText(this.migrationFlagPath(), "pending\n");
      onProgress?.("正在整理旧版缓存占用…");
      await compactStoredFiles(this.dir);
      await git.init({ fs, dir: this.dir, defaultBranch: this.connection.branch });
      await git.addRemote({
        fs,
        dir: this.dir,
        remote: "origin",
        url: this.connection.remoteUrl,
      });
      await git.fetch({
        fs,
        http: nativeGitHttp,
        dir: this.dir,
        remote: "origin",
        ref: this.connection.branch,
        singleBranch: true,
        onAuth: () => this.auth(),
      });
      const remoteHead = await this.remoteHead();
      if (!remoteHead) {
        throw new MobileGitError("远端分支没有可迁移的提交", "INVALID_REPO");
      }
      const legacyState = await this.loadLegacyRemoteState();
      // ponytail: without replaying the old API tree this is the only safe
      // baseline check. Add a three-way merge if advanced dirty caches matter.
      if (!legacyState?.head || legacyState.head !== remoteHead) {
        throw new MobileGitError(
          "旧版缓存与远端基线的状态不一致。为避免覆盖任一方，已停止迁移并保留手机上的全部文件；请先备份本地修改或清除应用数据后重新拉取。",
          "CONFLICT"
        );
      }
      await git.writeRef({
        fs,
        dir: this.dir,
        ref: `refs/heads/${this.connection.branch}`,
        value: remoteHead,
        force: true,
      });

      // Keep the cached worktree untouched, but build an index from it. Files
      // that match the remote become clean immediately; local edits and files
      // the API version never pushed remain visible as pending changes.
      const matrix = await this.statusMatrix();
      for (const [filepath, , workdir] of matrix) {
        if (workdir !== 0) {
          await git.add({ fs, dir: this.dir, filepath });
        }
      }
      onProgress?.("本地缓存已接入 Git");
      await removeTree(this.migrationFlagPath()).catch(() => undefined);
    } catch (error) {
      await removeTree(gitDir).catch(() => undefined);
      await removeTree(this.migrationFlagPath()).catch(() => undefined);
      throw friendlyGitError(error);
    }
  }

  private async remoteHead(): Promise<string | null> {
    try {
      return await git.resolveRef({
        fs,
        dir: this.dir,
        ref: remoteRef(this.connection.branch),
      });
    } catch {
      return null;
    }
  }

  private async localHead(): Promise<string | null> {
    try {
      return await git.resolveRef({
        fs,
        dir: this.dir,
        ref: this.connection.branch,
      });
    } catch {
      return null;
    }
  }

  private async statusMatrix() {
    return git.statusMatrix({ fs, dir: this.dir });
  }

  private async syncSummary(): Promise<SyncSummary> {
    const [localHead, remoteHead, matrix] = await Promise.all([
      this.localHead(),
      this.remoteHead(),
      this.statusMatrix(),
    ]);
    const pendingChanges = matrix.filter(
      ([, head, workdir, stage]) => head !== workdir || head !== stage
    ).length;
    let phase = phaseFor(localHead, remoteHead);
    if (pendingChanges > 0) phase = "dirty";
    else if (phase === "unknown" && localHead && remoteHead) {
      try {
        const localIsAncestor = await git.isDescendent({
          fs,
          dir: this.dir,
          oid: remoteHead,
          ancestor: localHead,
        });
        const remoteIsAncestor = await git.isDescendent({
          fs,
          dir: this.dir,
          oid: localHead,
          ancestor: remoteHead,
        });
        phase = localIsAncestor ? "behind" : remoteIsAncestor ? "ahead" : "diverged";
      } catch {
        phase = "diverged";
      }
    }
    const lastSynced = Number(localStorage.getItem(`skills-manager.mobile.sync.${this.repoKey}`)) || null;
    return {
      phase,
      localHead,
      remoteHead,
      pendingChanges,
      lastSyncedAt: lastSynced,
      message:
        phase === "diverged"
          ? "本地提交与远端提交已分叉"
          : phase === "dirty"
            ? "存在尚未提交的本地改动"
            : null,
    };
  }

  private markSynced(): void {
    localStorage.setItem(`skills-manager.mobile.sync.${this.repoKey}`, String(Date.now()));
  }

  private async loadSkills(): Promise<MobileSkill[]> {
    const metaDir = join(this.dir, META, "skills");
    const memberships = await this.loadMemberships();
    const updateStates = this.loadUpdateStates();
    const presetMap = new Map<string, string[]>();
    for (const membership of memberships) {
      const ids = presetMap.get(membership.skillId) ?? [];
      ids.push(membership.scenarioId);
      presetMap.set(membership.skillId, ids);
    }
    const metas = await readJsonDirectory<SkillMetaFile>(metaDir);
    const skills: MobileSkill[] = [];

    for (const meta of metas) {
      let id: string;
      let relativePath: string;
      try {
        id = safeId(meta.skill_id, "Skill ID");
        relativePath = safeRelativePath(meta.path);
      } catch {
        continue;
      }
      const skillDir = join(this.dir, relativePath);
      const documentPath = join(skillDir, "SKILL.md");
      if (!(await exists(documentPath))) continue;
      const markdown = await readText(documentPath);
      const parsed = parseSkillMarkdown(markdown);
      const fallbackName = meta.path.split("/").filter(Boolean).pop() || meta.skill_id;
      const sourceType = meta.source?.type || "local";
      const hasUpstream = sourceType === "git" && Boolean(meta.source?.ref);
      const persisted = hasUpstream ? updateStates[id] : null;
      const defaultUpdateStatus: SkillUpdateStatus =
        sourceType === "local" || sourceType === "import"
          ? "local_only"
          : hasUpstream
            ? "unknown"
            : "no_upstream";
      skills.push({
        id,
        name: parsed.name || fallbackName,
        description: parsed.description,
        path: relativePath,
        pathKey: meta.path_key || skillPathKey(relativePath),
        enabled: meta.enabled !== false,
        tags: sortTags(meta.tags ?? []),
        source: {
          type: sourceType,
          ref: meta.source?.ref ?? null,
          resolved: persisted?.resolvedUrl ?? meta.source?.ref ?? null,
          subpath: meta.source?.subpath ?? null,
          branch: meta.source?.branch ?? null,
          revision: persisted?.revision ?? null,
        },
        content: parsed.body,
        frontmatter: parsed.frontmatter,
        presetIds: [...new Set(presetMap.get(id) ?? [])],
        updateStatus: persisted?.status ?? defaultUpdateStatus,
        lastCheckedAt: persisted?.lastCheckedAt ?? null,
        lastCheckError: persisted?.error ?? null,
      });
    }

    if (skills.length > 0) return skills.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));

    // The metadata directory is the source of truth for desktop backups.
    // This fallback keeps an arbitrary skills repository editable before its
    // first mobile write creates metadata.
    const files = await walkFiles(this.dir);
    for (const file of files) {
      if (!/\/(?:SKILL|skill)\.md$/i.test(file)) continue;
      const relativePath = file.slice(this.dir.length + 1);
      const skillPath = dirname(relativePath);
      if (!skillPath || skillPath.startsWith(".skills-manager/")) continue;
      const markdown = await readText(file);
      const parsed = parseSkillMarkdown(markdown);
      const fallbackName = skillPath.split("/").filter(Boolean).pop() || skillPath;
      const id = `mobile-${repoStorageKey(skillPath)}`;
      skills.push({
        id,
        name: parsed.name || fallbackName,
        description: parsed.description,
        path: skillPath,
        pathKey: skillPathKey(skillPath),
        enabled: true,
        tags: [],
        source: {
          type: "local",
          ref: null,
          resolved: null,
          subpath: null,
          branch: null,
          revision: null,
        },
        content: parsed.body,
        frontmatter: parsed.frontmatter,
        presetIds: presetMap.get(id) ?? [],
        updateStatus: "local_only",
        lastCheckedAt: null,
        lastCheckError: null,
      });
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  }

  private async loadMemberships(): Promise<PresetMembership[]> {
    const root = join(this.dir, META, "scenario-skills");
    if (!(await exists(root))) return [];
    const records: PresetMembership[] = [];
    for (const presetDir of await pfs.readdir(root)) {
      const presetPath = join(root, presetDir);
      const stat = await pfs.stat(presetPath);
      if (!stat.isDirectory()) continue;
      for (const record of await readJsonDirectory<PresetMembershipMetaFile>(presetPath)) {
        let scenarioId: string;
        let skillId: string;
        try {
          scenarioId = safeId(record.scenario_id || presetDir, "Preset ID");
          skillId = safeId(record.skill_id, "Skill ID");
        } catch {
          continue;
        }
        records.push({
          scenarioId,
          skillId,
          sortOrder: record.sort_order ?? 0,
          tools: record.tools ?? {},
        });
      }
    }
    return records;
  }

  private async loadPresets(skills: MobileSkill[]): Promise<MobilePreset[]> {
    const presets = await readJsonDirectory<PresetMetaFile>(join(this.dir, META, "scenarios"));
    const skillIds = new Set(skills.map((skill) => skill.id));
    const membershipOrders = new Map<string, Map<string, number>>();
    for (const membership of await this.loadMemberships()) {
      if (!skillIds.has(membership.skillId)) continue;
      const presetOrders = membershipOrders.get(membership.scenarioId) ?? new Map<string, number>();
      const existingOrder = presetOrders.get(membership.skillId);
      if (existingOrder === undefined || membership.sortOrder < existingOrder) {
        presetOrders.set(membership.skillId, membership.sortOrder);
      }
      membershipOrders.set(membership.scenarioId, presetOrders);
    }
    return presets
      .flatMap((preset) => {
        try {
          const id = safeId(preset.scenario_id, "Preset ID");
          const skillIds = [...(membershipOrders.get(id) ?? [])]
            .sort(
              ([aId, aOrder], [bId, bOrder]) =>
                aOrder - bOrder || aId.localeCompare(bId)
            )
            .map(([skillId]) => skillId);
          return [{
            id,
            name: preset.name,
            description: preset.description,
            icon: preset.icon,
            sortOrder: preset.sort_order ?? 0,
            skillIds,
          }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "zh-CN"));
  }

  private async loadCommits(): Promise<GitCommitSummary[]> {
    try {
      const commits = await git.log({ fs, dir: this.dir, depth: 6 });
      return commits.map(({ oid, commit }) => ({
        oid,
        shortOid: oid.slice(0, 7),
        message: commit.message.trim() || "未命名提交",
        author: commit.author.name,
        timestamp: commit.author.timestamp * 1000,
      }));
    } catch {
      return [];
    }
  }

  async snapshot(): Promise<RepoSnapshot> {
    try {
      const [skills, sync, commits] = await Promise.all([
        this.loadSkills(),
        this.syncSummary(),
        this.loadCommits(),
      ]);
      const presets = await this.loadPresets(skills);
      return {
        ...this.connection,
        skills,
        presets,
        commits,
        sync,
      };
    } catch (error) {
      throw friendlyGitError(error);
    }
  }

  private async fetchRemote(): Promise<string | null> {
    try {
      this.ensureNetworkOperationActive();
      await git.fetch({
        fs,
        http: nativeGitHttp,
        dir: this.dir,
        remote: "origin",
        ref: this.connection.branch,
        singleBranch: true,
        onAuth: () => this.auth(),
      });
      this.ensureNetworkOperationActive();
      return await this.remoteHead();
    } catch (error) {
      throw friendlyGitError(error);
    }
  }

  private async fastForwardIfPossible(): Promise<
    "up-to-date" | "updated" | "ahead" | "diverged" | "dirty"
  > {
    const [localHead, matrix] = await Promise.all([
      this.localHead(),
      this.statusMatrix(),
    ]);
    if (matrix.some(([, head, workdir, stage]) => head !== workdir || head !== stage)) {
      return "dirty";
    }
    await this.fetchRemote();
    this.ensureNetworkOperationActive();
    const remoteHead = await this.remoteHead();
    if (!localHead || !remoteHead || localHead === remoteHead) return "up-to-date";
    const remoteContainsLocal = await git.isDescendent({
      fs,
      dir: this.dir,
      oid: remoteHead,
      ancestor: localHead,
    });
    if (remoteContainsLocal) {
      this.ensureNetworkOperationActive();
      await git.pull({
        fs,
        http: nativeGitHttp,
        dir: this.dir,
        ref: this.connection.branch,
        singleBranch: true,
        fastForwardOnly: true,
        author: APP_AUTHOR,
        onAuth: () => this.auth(),
      });
      this.ensureNetworkOperationActive();
      return "updated";
    }
    const localContainsRemote = await git.isDescendent({
      fs,
      dir: this.dir,
      oid: localHead,
      ancestor: remoteHead,
    });
    return localContainsRemote ? "ahead" : "diverged";
  }

  private async stageAll(): Promise<number> {
    const matrix = await this.statusMatrix();
    let changed = 0;
    for (const [filepath, head, workdir, stage] of matrix) {
      if (head === workdir && head === stage) continue;
      if (workdir === 0) await git.remove({ fs, dir: this.dir, filepath });
      else await git.add({ fs, dir: this.dir, filepath });
      changed++;
    }
    return changed;
  }

  async checkpoint(message = "mobile: checkpoint local changes"): Promise<MutationResult> {
    await this.commitWorktree(message);
    return this.pushLocalCommit();
  }

  private async commitWorktree(message: string): Promise<boolean> {
    const changed = await this.stageAll();
    if (changed === 0) return false;
    await git.commit({
      fs,
      dir: this.dir,
      message,
      author: APP_AUTHOR,
    });
    return true;
  }

  private async mergeRemoteSafely(): Promise<void> {
    const [localHead, remoteHead, matrix] = await Promise.all([
      this.localHead(),
      this.remoteHead(),
      this.statusMatrix(),
    ]);
    if (!localHead || !remoteHead || localHead === remoteHead) return;
    if (matrix.some(([, head, workdir, stage]) => head !== workdir || head !== stage)) {
      throw new MobileGitError("本地还有未提交改动，已停止自动合并", "CONFLICT");
    }
    try {
      await git.merge({
        fs,
        dir: this.dir,
        ours: this.connection.branch,
        theirs: remoteRef(this.connection.branch),
        fastForward: true,
        abortOnConflict: true,
        message: "mobile: merge remote changes",
        author: APP_AUTHOR,
      });
    } catch (error) {
      throw friendlyGitError(error);
    }
  }

  private async pushLocalCommit(onProgress?: (message: string) => void): Promise<MutationResult> {
    let pushed = true;
    let notice: string | null = null;
    try {
      onProgress?.("正在检查主仓库远端…");
      const remoteAfterFetch = await this.fetchRemote();
      this.ensureNetworkOperationActive();
      const localHead = await this.localHead();
      if (remoteAfterFetch && localHead !== remoteAfterFetch) {
        await this.mergeRemoteSafely();
      }
      this.ensureNetworkOperationActive();
      onProgress?.("正在推送主仓库…");
      await git.push({
        fs,
        http: nativeGitHttp,
        dir: this.dir,
        remote: "origin",
        ref: this.connection.branch,
        remoteRef: this.connection.branch,
        onAuth: () => this.auth(),
      });
      this.markSynced();
    } catch (error) {
      const friendly = friendlyGitError(error);
      if (friendly.code === "CONFLICT") {
        notice = "已保存到本地 Git，但远端有新提交且无法安全自动合并。改动没有丢失。";
      } else if (friendly.code === "CANCELLED") {
        notice = "已提交到本地 Git；推送已取消，稍后点击“立即同步”即可继续推送。";
      } else if (friendly.code === "NETWORK") {
        notice = "已提交到本地 Git；当前无法连接 GitHub，恢复网络后点“立即同步”即可推送。";
      } else {
        notice = `已提交到本地 Git；推送失败：${friendly.message}`;
      }
      pushed = false;
    }
    return { snapshot: await this.snapshot(), pushed, notice };
  }

  async sync(): Promise<MutationResult> {
    this.beginNetworkOperation();
    const result = await this.fastForwardIfPossible();
    this.ensureNetworkOperationActive();
    if (result === "dirty") return this.checkpoint("mobile: commit interrupted local changes");
    if (result === "diverged") {
      throw new MobileGitError(
        "本地与远端已有分叉改动。为避免覆盖任何一方，应用没有自动改写；请先在有冲突处理能力的桌面端合并。",
        "CONFLICT"
      );
    }
    const sync = await this.syncSummary();
    if (sync.phase === "ahead") {
      return this.pushLocalCommit();
    }
    this.markSynced();
    return { snapshot: await this.snapshot(), pushed: true, notice: null };
  }

  async forceSyncRemote(): Promise<MutationResult> {
    this.beginNetworkOperation();
    const remoteHead = await this.fetchRemote();
    if (!remoteHead) {
      throw new MobileGitError("远端分支没有可同步的提交", "INVALID_REPO");
    }
    this.ensureNetworkOperationActive();
    await git.writeRef({
      fs,
      dir: this.dir,
      ref: `refs/heads/${this.connection.branch}`,
      value: remoteHead,
      force: true,
    });
    for (const entry of await pfs.readdir(this.dir)) {
      if (entry !== ".git") await removeTree(join(this.dir, entry));
    }
    await git.checkout({
      fs,
      dir: this.dir,
      ref: this.connection.branch,
      force: true,
    });
    localStorage.removeItem(this.updateStateKey());
    this.markSynced();
    return {
      snapshot: await this.snapshot(),
      pushed: true,
      notice: "已放弃全部本地改动，并强制与远端仓库保持一致。",
    };
  }

  async mutate(
    action: () => Promise<void>,
    message: string,
    onProgress?: (message: string) => void
  ): Promise<MutationResult> {
    this.beginNetworkOperation();
    const checkpointed = await this.commitWorktree(
      "mobile: checkpoint interrupted local changes"
    );
    await action();
    onProgress?.("正在写入本地 Git…");
    const changed = await this.commitWorktree(message);
    if (!changed && !checkpointed) {
      return { snapshot: await this.snapshot(), pushed: true, notice: null };
    }
    return this.pushLocalCommit(onProgress);
  }

  private async remoteBranchHead(source: ParsedInstallSource): Promise<{
    branch: string;
    revision: string;
  }> {
    try {
      const refs = await git.listServerRefs({
        http: nativeGitHttp,
        url: source.remoteUrl,
        protocolVersion: 2,
        symrefs: true,
        onAuth: () => this.auth(),
      });
      this.ensureNetworkOperationActive();
      const headRef = refs.find((ref) => ref.ref === "HEAD");
      const branch =
        source.branch ||
        headRef?.target?.replace("refs/heads/", "") ||
        "main";
      const fullRef = `refs/heads/${branch}`;
      const revision = refs.find((ref) => ref.ref === fullRef)?.oid;
      if (!revision) {
        throw new MobileGitError(`上游分支 ${branch} 不存在`, "INVALID_REPO");
      }
      return { branch, revision };
    } catch (error) {
      throw friendlyGitError(error);
    }
  }

  private async githubApi<T>(path: string): Promise<T> {
    this.ensureNetworkOperationActive();
    const response = await nativeGitHttp.request({
      url: `https://api.github.com${path}`,
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": navigator.userAgent,
      },
      fetchOptions: { timeoutMs: 30_000 },
    });
    const bytes = await collectBody(response.body);
    this.ensureNetworkOperationActive();
    const text = new TextDecoder().decode(bytes);
    if (response.statusCode >= 400) {
      let message = `GitHub API ${response.statusCode}`;
      try {
        const error = JSON.parse(text) as { message?: string };
        if (error.message) message = error.message;
      } catch {
        // Keep the HTTP status when GitHub did not return JSON.
      }
      const code =
        response.statusCode === 401 || response.statusCode === 403
          ? "AUTH"
          : response.statusCode === 404
            ? "INVALID_REPO"
            : "NETWORK";
      throw new MobileGitError(message, code);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new MobileGitError("GitHub 返回了无法解析的数据", "NETWORK");
    }
  }

  private async githubContents(
    source: ParsedInstallSource,
    revision: string,
    repositoryPath: string | null
  ): Promise<GithubContentEntry[]> {
    const path = repositoryPath
      ? repositoryPath.split("/").map(encodeURIComponent).join("/")
      : "";
    const response = await this.githubApi<GithubContentEntry | GithubContentEntry[]>(
      `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/contents/${path}?ref=${encodeURIComponent(revision)}`
    );
    if (Array.isArray(response) && response.length >= 1000) {
      throw new MobileGitError("上游单个目录超过 GitHub API 的 1000 条限制", "INVALID_REPO");
    }
    return Array.isArray(response) ? response : [response];
  }

  private async githubTree(
    source: ParsedInstallSource,
    revision: string
  ): Promise<GithubTreeEntry[]> {
    const response = await this.githubApi<GithubTreeResponse>(
      `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/git/trees/${revision}?recursive=1`
    );
    if (response.truncated) {
      throw new MobileGitError("上游仓库过大，GitHub 无法完整列出目录", "INVALID_REPO");
    }
    return response.tree;
  }

  private async collectGithubFiles(
    source: ParsedInstallSource,
    revision: string,
    repositoryPath: string | null
  ): Promise<Array<{ path: string; sha: string; mode?: string }>> {
    const rootPath = repositoryPath ? safeRepoRelativePath(repositoryPath) : "";
    const files: Array<{ path: string; sha: string; mode?: string }> = [];
    const collect = async (remotePath: string | null) => {
      this.ensureNetworkOperationActive();
      const entries = await this.githubContents(source, revision, remotePath);
      for (const entry of entries) {
        if (isIgnoredRemotePath(entry.path)) continue;
        if (entry.type === "dir") await collect(entry.path);
        else if (entry.type === "file" || entry.type === "symlink") {
          files.push({
            path: entry.path,
            sha: entry.sha,
            mode: entry.type === "symlink" ? "120000" : entry.mode,
          });
        }
      }
    };
    await collect(rootPath || null);
    return files;
  }

  private async downloadGithubSkill(
    source: ParsedInstallSource,
    revision: string,
    repositoryPath: string | null,
    destination: string,
    knownTree?: GithubTreeEntry[]
  ): Promise<void> {
    const rootPath = repositoryPath ? safeRepoRelativePath(repositoryPath) : "";
    const files = knownTree
      ? knownTree
          .filter(
            (entry) =>
              entry.type === "blob" &&
              !isIgnoredRemotePath(entry.path) &&
              (rootPath
                ? entry.path.startsWith(`${rootPath}/`)
                : true)
          )
          .map((entry) => ({ path: entry.path, sha: entry.sha, mode: entry.mode }))
      : await this.collectGithubFiles(source, revision, repositoryPath);

    if (!files.some((entry) => /(?:^|\/)skill\.md$/i.test(entry.path))) {
      throw new MobileGitError("上游已不存在这个 Skill 目录", "INVALID_REPO");
    }
    if (
      files.some(
        (entry) =>
          entry.mode === "120000" && /(?:^|\/)skill\.md$/i.test(entry.path)
      )
    ) {
      throw new MobileGitError("上游 SKILL.md 不能是符号链接", "INVALID_REPO");
    }
    await removeTree(destination);
    await mkdirp(destination);
    for (let index = 0; index < files.length; index += 4) {
      this.ensureNetworkOperationActive();
      const batch = files.slice(index, index + 4);
      const downloaded = await Promise.all(
        batch.map(async (entry) => {
          const blob = await this.githubApi<{ content: string; encoding: string }>(
            `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/git/blobs/${entry.sha}`
          );
          if (blob.encoding !== "base64") {
            throw new MobileGitError("GitHub 返回了不支持的二进制编码", "NETWORK");
          }
          return { entry, bytes: base64ToBytes(blob.content) };
        })
      );
      this.ensureNetworkOperationActive();
      for (const { entry, bytes } of downloaded) {
        const relative = rootPath && entry.path.startsWith(`${rootPath}/`)
          ? entry.path.slice(rootPath.length + 1)
          : entry.path;
        if (!relative) continue;
        const outputPath = join(destination, relative);
        await mkdirp(dirname(outputPath));
        if (entry.mode === "120000") {
          await pfs.symlink(new TextDecoder().decode(bytes), outputPath);
        } else {
          await pfs.writeFile(outputPath, bytes);
        }
      }
    }
  }

  async previewRemoteSkills(repoUrl: string): Promise<RemoteInstallSession> {
    this.beginNetworkOperation();
    const source = parseInstallSource(repoUrl);
    const head = await this.remoteBranchHead(source);
    const tree = await this.githubTree(source, head.revision);
    const rootPrefix = source.subpath
      ? `${safeRepoRelativePath(source.subpath)}/`
      : "";
    const documents = tree
      .filter(
        (entry) =>
          entry.type === "blob" &&
          entry.mode !== "120000" &&
          /(?:^|\/)skill\.md$/i.test(entry.path) &&
          (!rootPrefix || entry.path.startsWith(rootPrefix)) &&
          !isIgnoredRemotePath(entry.path)
      )
      .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
    const directories: string[] = [];
    for (const document of documents) {
      const slash = document.path.lastIndexOf("/");
      const dir = slash < 0 ? "" : document.path.slice(0, slash);
      if (
        directories.some(
          (parent) => parent === "" || dir === parent || dir.startsWith(`${parent}/`)
        )
      ) {
        continue;
      }
      directories.push(dir);
    }
    if (directories.length === 0) {
      throw new MobileGitError("这个仓库中没有找到含 SKILL.md 的 Skill", "INVALID_REPO");
    }
    const skills = await Promise.all(
      directories.map(async (dir) => {
        const document = documents.find(
          (entry) =>
            entry.path === (dir ? `${dir}/SKILL.md` : "SKILL.md") ||
            entry.path === (dir ? `${dir}/skill.md` : "skill.md")
        ) ??
        documents.find((entry) =>
          dir ? entry.path.startsWith(`${dir}/`) : !entry.path.includes("/")
        );
        if (!document) throw new MobileGitError("Skill 缺少 SKILL.md", "INVALID_REPO");
        const blob = await this.githubApi<{ content: string; encoding: string }>(
          `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/git/blobs/${document.sha}`
        );
        if (blob.encoding !== "base64") {
          throw new MobileGitError("GitHub 返回了不支持的文本编码", "NETWORK");
        }
        const markdown = new TextDecoder().decode(base64ToBytes(blob.content));
        const parsed = parseSkillMarkdown(markdown);
        const fallback = dir ? dir.split("/").pop() || dir : source.repo;
        return {
          relPath: dir || ".",
          name: parsed.name || fallback,
          description: parsed.description,
        } satisfies RemoteSkillPreview;
      })
    );
    const cacheKey = `github:${newId()}`;
    this.remotePreviewSessions.set(cacheKey, {
      source,
      branch: head.branch,
      revision: head.revision,
      tree,
    });
    return {
      originalUrl: source.originalUrl,
      cloneUrl: source.remoteUrl,
      owner: source.owner,
      repo: source.repo,
      branch: head.branch,
      subpath: source.subpath,
      revision: head.revision,
      tempDir: cacheKey,
      skills: skills.sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
    };
  }

  async cancelRemotePreview(tempDir: string): Promise<void> {
    if (tempDir.startsWith("github:")) {
      this.remotePreviewSessions.delete(tempDir);
      return;
    }
    const expectedPrefix = `${CACHE_ROOT}/${REMOTE_PREVIEW_PREFIX}`;
    if (!tempDir.startsWith(expectedPrefix) || tempDir.includes("..")) return;
    await removeTree(tempDir);
  }

  async installRemoteSkills(
    session: RemoteInstallSession,
    items: RemoteSkillInstallItem[]
  ): Promise<MutationResult> {
    const cached = this.remotePreviewSessions.get(session.tempDir);
    if (!cached) {
      throw new MobileGitError("上游预览已失效，请重新预览", "INVALID_REPO");
    }
    const installedIds: string[] = [];
    const result = await this.mutate(async () => {
      const originalUpdateStates = this.loadUpdateStates();
      const currentSkills = await this.loadSkills();
      const usedPaths = new Set(currentSkills.map((skill) => skill.pathKey));
      const uniqueItems = [...new Map(items.map((item) => [item.relPath, item])).values()];
      const installed: Array<{ id: string; path: string }> = [];
      try {
        for (const item of uniqueItems) {
          this.ensureNetworkOperationActive();
          const preview = session.skills.find((skill) => skill.relPath === item.relPath);
          if (!preview) continue;
          const preferredName = item.name.trim() || preview?.name || "skill";
          const base = slugifySkillName(preferredName);
          let destination = base;
          let suffix = 2;
          while (
            usedPaths.has(skillPathKey(destination)) ||
            (await exists(join(this.dir, destination)))
          ) {
            destination = `${base}-${suffix++}`;
          }
          usedPaths.add(skillPathKey(destination));
          const stage = join(CACHE_ROOT, `stage-${newId()}`);
          try {
            await this.downloadGithubSkill(
              cached.source,
              cached.revision,
              item.relPath === "." ? null : item.relPath,
              stage,
              cached.tree
            );
            await pfs.rename(stage, join(this.dir, destination));
          } catch (error) {
            await removeTree(stage).catch(() => undefined);
            throw error;
          }
          const id = newId();
          installed.push({ id, path: destination });
          const meta: SkillMetaFile = {
            schema_version: MOBILE_SCHEMA_VERSION,
            skill_id: id,
            path: destination,
            path_key: skillPathKey(destination),
            enabled: true,
            tags: [],
            source: {
              type: "git",
              ref: session.originalUrl,
              subpath: item.relPath === "." ? null : item.relPath,
              branch: session.branch,
            },
          };
          await writeText(join(this.dir, META, "skills", `${id}.json`), formatJson(meta));
          installedIds.push(id);
        }
        await writeText(join(this.dir, META, "schema.json"), formatJson({
          schema_version: MOBILE_SCHEMA_VERSION,
          app_min_version: "2.0.0",
          created_by: "skills-manager",
        }));
        this.setUpdates(
          installedIds.map((id) => ({
            id,
            status: "up_to_date",
            resolvedUrl: session.cloneUrl,
            revision: session.revision,
          }))
        );
        this.ensureNetworkOperationActive();
      } catch (error) {
        for (const installedSkill of installed.reverse()) {
          await removeTree(join(this.dir, installedSkill.path)).catch(() => undefined);
          await removeTree(
            join(this.dir, META, "skills", `${installedSkill.id}.json`)
          ).catch(() => undefined);
        }
        this.saveUpdateStates(originalUpdateStates);
        throw error;
      }
    }, `mobile: install ${items.length} upstream skill${items.length === 1 ? "" : "s"}`);
    if (installedIds.length === 0) {
      throw new MobileGitError("没有可安装的 Skill", "INVALID_REPO");
    }
    this.remotePreviewSessions.delete(session.tempDir);
    return result;
  }

  async checkRemoteUpdates(): Promise<MutationResult> {
    this.beginNetworkOperation();
    const allSkills = await this.loadSkills();
    const skipped = allSkills.filter(
      (skill) => skill.source.type !== "git" || !skill.source.ref
    );
    if (skipped.length > 0) {
      this.setUpdates(
        skipped.map((skill) => ({
          id: skill.id,
          status:
            skill.source.type === "local" || skill.source.type === "import"
              ? ("local_only" as const)
              : ("no_upstream" as const),
        }))
      );
    }
    const skills = allSkills.filter(
      (skill) => skill.source.type === "git" && skill.source.ref
    );
    if (skills.length === 0) {
      return {
        snapshot: await this.snapshot(),
        pushed: true,
        notice:
          skipped.length > 0
            ? `没有可检查的 GitHub 上游，已跳过 ${skipped.length} 个 Skill。`
            : "当前没有可检查更新的 Skill。",
      };
    }

    const groups = new Map<string, { source: ParsedInstallSource; skills: MobileSkill[] }>();
    const failures: string[] = [];
    let skippedCount = skipped.length;
    for (const skill of skills) {
      try {
        const source = parseInstallSource(skill.source.ref!);
        source.branch = skill.source.branch || source.branch;
        source.subpath = null;
        const key = `${source.remoteUrl}|${source.branch}`;
        const group = groups.get(key) ?? { source, skills: [] };
        group.skills.push(skill);
        groups.set(key, group);
      } catch {
        this.setUpdates([{ id: skill.id, status: "no_upstream", error: null }]);
        skippedCount++;
      }
    }

    let updateCount = 0;
    let unknownCount = 0;
    const storedUpdates = this.loadUpdateStates();
    for (const group of groups.values()) {
      this.ensureNetworkOperationActive();
      try {
        const head = await this.remoteBranchHead(group.source);
        for (const skill of group.skills) {
          this.ensureNetworkOperationActive();
          try {
            const installedRevision =
              storedUpdates[skill.id]?.revision ?? skill.source.revision;
            let status: SkillUpdateStatus;
            if (installedRevision === null || installedRevision === undefined) {
              status = "unknown";
            } else if (installedRevision === head.revision) {
              status = "up_to_date";
            } else {
              const unchanged = await this.skillMatchesRemote(
                skill,
                group.source,
                head.revision
              );
              status = unchanged ? "up_to_date" : "update_available";
            }
            if (status === "update_available") updateCount++;
            else if (status === "unknown") unknownCount++;
            this.setUpdates([
              status === "up_to_date" && installedRevision !== head.revision
                ? {
                    id: skill.id,
                    status,
                    resolvedUrl: group.source.remoteUrl,
                    revision: head.revision,
                  }
                : {
                    id: skill.id,
                    status,
                    resolvedUrl: group.source.remoteUrl,
                    remoteRevision: head.revision,
                  },
            ]);
          } catch (error) {
            const friendly = friendlyGitError(error);
            if (friendly.code === "CANCELLED") throw friendly;
            this.setUpdates([{ id: skill.id, status: "error", error: friendly.message }]);
            failures.push(`${skill.name}: ${friendly.message}`);
          }
        }
      } catch (error) {
        const friendly = friendlyGitError(error);
        if (friendly.code === "CANCELLED") throw friendly;
        const message = friendly.message;
        this.setUpdates(
          group.skills.map((skill) => ({
            id: skill.id,
            status: "error",
            error: message,
          }))
        );
        failures.push(...group.skills.map((skill) => `${skill.name}: ${message}`));
      }
    }

    const parts: string[] = [];
    if (updateCount > 0) parts.push(`发现 ${updateCount} 个可更新的 Skill`);
    else if (unknownCount === 0) parts.push("所有可检查的 GitHub Skill 都是最新版本");
    if (failures.length > 0) parts.push(`${failures.length} 个检查失败`);
    if (unknownCount > 0) parts.push(`${unknownCount} 个缺少本地上游基线，无法比较`);
    if (skippedCount > 0) parts.push(`已跳过 ${skippedCount} 个无上游 Skill`);
    const notice = `${parts.join("，")}。`;
    return { snapshot: await this.snapshot(), pushed: failures.length === 0, notice };
  }

  async updateRemoteSkills(
    skillIds: string[],
    onProgress?: (message: string) => void
  ): Promise<MutationResult> {
    const requested = new Set(skillIds);
    const allSkills = await this.loadSkills();
    const selected = allSkills.filter(
      (skill) => requested.has(skill.id) && skill.source.type === "git" && skill.source.ref
    );
    if (selected.length === 0) {
      return {
        snapshot: await this.snapshot(),
        pushed: true,
        notice: "没有选择可更新的 GitHub Skill。",
      };
    }

    const groups = new Map<string, { source: ParsedInstallSource; skills: MobileSkill[] }>();
    for (const skill of selected) {
      const source = parseInstallSource(skill.source.ref!);
      source.branch = skill.source.branch || source.branch;
      const key = `${source.remoteUrl}|${source.branch}`;
      const group = groups.get(key) ?? { source, skills: [] };
      group.skills.push(skill);
      groups.set(key, group);
    }

    const failures: string[] = [];
    let updatedCount = 0;
    const result = await this.mutate(async () => {
      const originalUpdateStates = this.loadUpdateStates();
      const installed: Array<{
        localDir: string;
        backupDir: string;
        metaPath: string;
        originalMeta: string;
      }> = [];
      try {
        for (const group of groups.values()) {
          this.ensureNetworkOperationActive();
          try {
            onProgress?.("正在检查上游提交…");
            const head = await this.remoteBranchHead(group.source);
            for (const skill of group.skills) {
              this.ensureNetworkOperationActive();
              const installedRevision = this.loadUpdateStates()[skill.id]?.revision;
              if (installedRevision === head.revision) {
                this.setUpdates([
                  {
                    id: skill.id,
                    status: "up_to_date",
                    resolvedUrl: group.source.remoteUrl,
                    revision: head.revision,
                  },
                ]);
                continue;
              }
              const stage = join(CACHE_ROOT, `stage-${newId()}`);
              const localDir = join(this.dir, skill.path);
              const backupDir = join(CACHE_ROOT, `backup-${newId()}`);
              const metaPath = join(this.dir, META, "skills", `${skill.id}.json`);
              let originalMeta: string | null = null;
              let backedUp = false;
              let replaced = false;
              try {
                onProgress?.(`正在下载 ${skill.name}…`);
                await this.downloadGithubSkill(
                  group.source,
                  head.revision,
                  skill.source.subpath,
                  stage
                );
                originalMeta = await readText(metaPath);
                onProgress?.(`正在写入 ${skill.name}…`);
                await pfs.rename(localDir, backupDir);
                backedUp = true;
                await pfs.rename(stage, localDir);
                replaced = true;
                await writeText(metaPath, formatJson({
                  schema_version: MOBILE_SCHEMA_VERSION,
                  skill_id: skill.id,
                  path: skill.path,
                  path_key: skill.pathKey,
                  enabled: skill.enabled,
                  tags: skill.tags,
                  source: {
                    type: "git",
                    ref: skill.source.ref,
                    subpath: skill.source.subpath,
                    branch: head.branch,
                  },
                } satisfies SkillMetaFile));
                installed.push({ localDir, backupDir, metaPath, originalMeta });
                this.setUpdates([
                  {
                    id: skill.id,
                    status: "up_to_date",
                    resolvedUrl: group.source.remoteUrl,
                    revision: head.revision,
                  },
                ]);
                updatedCount++;
              } catch (error) {
                await removeTree(stage).catch(() => undefined);
                if (replaced) await removeTree(localDir).catch(() => undefined);
                if (backedUp && (await exists(backupDir))) {
                  await pfs.rename(backupDir, localDir).catch(() => undefined);
                }
                if (originalMeta !== null) {
                  await writeText(metaPath, originalMeta).catch(() => undefined);
                }
                const friendly = friendlyGitError(error);
                if (friendly.code === "CANCELLED") throw friendly;
                const message = friendly.message;
                this.setUpdates([{ id: skill.id, status: "error", error: message }]);
                failures.push(`${skill.name}: ${message}`);
              }
            }
          } catch (error) {
            const friendly = friendlyGitError(error);
            if (friendly.code === "CANCELLED") throw friendly;
            const message = friendly.message;
            this.setUpdates(
              group.skills.map((skill) => ({
                id: skill.id,
                status: "error",
                error: message,
              }))
            );
            failures.push(...group.skills.map((skill) => `${skill.name}: ${message}`));
          }
        }
      } catch (error) {
        for (const installedSkill of installed.reverse()) {
          await removeTree(installedSkill.localDir).catch(() => undefined);
          await pfs.rename(installedSkill.backupDir, installedSkill.localDir).catch(() => undefined);
          await writeText(installedSkill.metaPath, installedSkill.originalMeta).catch(() => undefined);
        }
        this.saveUpdateStates(originalUpdateStates);
        throw error;
      }
      this.ensureNetworkOperationActive();
      for (const installedSkill of installed) {
        await removeTree(installedSkill.backupDir).catch(() => undefined);
      }
    }, `mobile: update ${selected.length} upstream skill${selected.length === 1 ? "" : "s"}`, onProgress);

    return {
      ...result,
      notice:
        failures.length > 0
          ? [`已更新 ${updatedCount} 个 Skill，${failures.length} 个失败。`, result.notice]
              .filter(Boolean)
              .join(" ")
          : result.notice,
    };
  }

  private async skillMatchesRemote(
    skill: MobileSkill,
    source: ParsedInstallSource,
    revision: string
  ): Promise<boolean> {
    const remoteFiles = await this.collectGithubFiles(
      source,
      revision,
      skill.source.subpath
    );
    if (!remoteFiles.some((file) => /(?:^|\/)skill\.md$/i.test(file.path))) {
      throw new MobileGitError("上游已不存在这个 Skill 目录", "INVALID_REPO");
    }
    const rootPath = skill.source.subpath
      ? safeRepoRelativePath(skill.source.subpath)
      : "";
    const remoteMap = new Map(
      remoteFiles.map((file) => [
        rootPath && file.path.startsWith(`${rootPath}/`)
          ? file.path.slice(rootPath.length + 1)
          : file.path,
        file.sha,
      ])
    );
    const localDir = join(this.dir, skill.path);
    const localFiles = await walkFiles(localDir);
    const localEntries = await Promise.all(
      localFiles.map(async (file) => {
        const relative = file.slice(localDir.length + 1);
        return [relative, await worktreeBlobSha(file)] as const;
      })
    );
    const localMap = new Map(localEntries);
    return (
      localMap.size === remoteMap.size &&
      [...localMap].every(([path, sha]) => remoteMap.get(path) === sha)
    );
  }

  async establishRemoteBaseline(skillId: string): Promise<MutationResult> {
    this.beginNetworkOperation();
    const skill = (await this.loadSkills()).find((candidate) => candidate.id === skillId);
    if (!skill || skill.source.type !== "git" || !skill.source.ref) {
      throw new MobileGitError("这个 Skill 没有可比较的 GitHub 上游", "INVALID_REPO");
    }
    const source = parseInstallSource(skill.source.ref);
    source.branch = skill.source.branch || source.branch;
    const head = await this.remoteBranchHead(source);
    const same = await this.skillMatchesRemote(skill, source, head.revision);
    this.ensureNetworkOperationActive();
    this.setUpdates([
      same
        ? {
            id: skill.id,
            status: "up_to_date",
            resolvedUrl: source.remoteUrl,
            revision: head.revision,
          }
        : {
            id: skill.id,
            status: "update_available",
            resolvedUrl: source.remoteUrl,
            remoteRevision: head.revision,
          },
    ]);
    return {
      snapshot: await this.snapshot(),
      pushed: true,
      notice: same
        ? "本地内容与上游一致，已建立更新基线。"
        : "上游当前版本与本地内容不同，已标记为可更新。",
    };
  }

  async establishAllRemoteBaselines(
    onProgress?: (message: string) => void
  ): Promise<MutationResult> {
    this.beginNetworkOperation();
    const candidates = (await this.loadSkills()).filter(
      (skill) =>
        skill.updateStatus === "unknown" &&
        skill.source.type === "git" &&
        skill.source.ref &&
        !skill.source.revision
    );
    if (candidates.length === 0) {
      return {
        snapshot: await this.snapshot(),
        pushed: true,
        notice: "没有需要建立基线的 Skill。",
      };
    }

    const groups = new Map<
      string,
      { source: ParsedInstallSource; skills: MobileSkill[] }
    >();
    let skipped = 0;
    for (const skill of candidates) {
      try {
        const source = parseInstallSource(skill.source.ref!);
        source.branch = skill.source.branch || source.branch;
        source.subpath = null;
        const key = `${source.remoteUrl}|${source.branch}`;
        const group = groups.get(key) ?? { source, skills: [] };
        group.skills.push(skill);
        groups.set(key, group);
      } catch {
        skipped++;
        this.setUpdates([{ id: skill.id, status: "no_upstream", error: null }]);
      }
    }

    let matched = 0;
    let available = 0;
    const failures: string[] = [];
    for (const group of groups.values()) {
      this.ensureNetworkOperationActive();
      try {
        onProgress?.("正在读取上游提交…");
        const head = await this.remoteBranchHead(group.source);
        for (const skill of group.skills) {
          this.ensureNetworkOperationActive();
          try {
            onProgress?.(`正在比较 ${skill.name}…`);
            const same = await this.skillMatchesRemote(skill, group.source, head.revision);
            this.ensureNetworkOperationActive();
            if (same) matched++;
            else available++;
            this.setUpdates([
              same
                ? {
                    id: skill.id,
                    status: "up_to_date",
                    resolvedUrl: group.source.remoteUrl,
                    revision: head.revision,
                  }
                : {
                    id: skill.id,
                    status: "update_available",
                    resolvedUrl: group.source.remoteUrl,
                    remoteRevision: head.revision,
                  },
            ]);
          } catch (error) {
            const friendly = friendlyGitError(error);
            if (friendly.code === "CANCELLED") throw friendly;
            const message = friendly.message;
            this.setUpdates([{ id: skill.id, status: "error", error: message }]);
            failures.push(`${skill.name}: ${message}`);
          }
        }
      } catch (error) {
        const friendly = friendlyGitError(error);
        if (friendly.code === "CANCELLED") throw friendly;
        const message = friendly.message;
        this.setUpdates(
          group.skills.map((skill) => ({
            id: skill.id,
            status: "error",
            error: message,
          }))
        );
        failures.push(...group.skills.map((skill) => `${skill.name}: ${message}`));
      }
    }

    const parts = [`${matched} 个已建立基线`];
    if (available > 0) parts.push(`${available} 个与上游不同，已标记可更新`);
    if (failures.length > 0) parts.push(`${failures.length} 个检查失败`);
    if (skipped > 0) parts.push(`${skipped} 个无可用上游`);
    return {
      snapshot: await this.snapshot(),
      pushed: failures.length === 0,
      notice: `${parts.join("，")}。`,
    };
  }

  async cancelNetworkOperations(): Promise<void> {
    this.networkCancelled = true;
    if (isNativeAndroid()) await NativeGitHttp.cancel();
  }

  async saveSkill(draft: SkillDraft): Promise<MutationResult> {
    if (!draft.name.trim()) throw new MobileGitError("Skill 名称不能为空", "INVALID_REPO");
    return this.mutate(async () => {
      const currentSkills = await this.loadSkills();
      const existing = draft.id ? currentSkills.find((skill) => skill.id === draft.id) : null;
      let path = existing?.path;
      if (!path) {
        const base = slugifySkillName(draft.name);
        path = base;
        let suffix = 2;
        while (
          currentSkills.some((skill) => skill.pathKey === skillPathKey(path!)) ||
          (await exists(join(this.dir, path!)))
        ) {
          path = `${base}-${suffix++}`;
        }
      }
      const id = existing?.id || draft.id || newId();
      safeId(id, "Skill ID");
      path = safeRelativePath(path);
      await writeText(
        join(this.dir, path, "SKILL.md"),
        renderSkillMarkdown(
          draft.name,
          draft.description,
          draft.content,
          existing?.frontmatter ?? null
        )
      );
      await writeText(join(this.dir, META, "schema.json"), formatJson({
        schema_version: MOBILE_SCHEMA_VERSION,
        app_min_version: "2.0.0",
        created_by: "skills-manager",
      }));
      const source = existing?.source ?? {
        type: "local",
        ref: null,
        resolved: null,
        subpath: null,
        branch: null,
        revision: null,
      };
      const meta: SkillMetaFile = {
        schema_version: MOBILE_SCHEMA_VERSION,
        skill_id: id,
        path,
        path_key: skillPathKey(path),
        enabled: existing?.enabled ?? true,
        tags: sortTags(draft.tags),
        source: {
          type: source.type,
          ref: source.ref,
          subpath: source.subpath,
          branch: source.branch,
        },
      };
      await writeText(join(this.dir, META, "skills", `${id}.json`), formatJson(meta));
      if (source.type === "git") {
        this.setUpdates([{ id, status: "unknown" }]);
      }
    }, draft.id ? `mobile: update skill ${draft.name}` : `mobile: create skill ${draft.name}`);
  }

  async deleteSkill(skillId: string): Promise<MutationResult> {
    return this.mutate(async () => {
      const skill = (await this.loadSkills()).find((candidate) => candidate.id === skillId);
      if (!skill) throw new MobileGitError("找不到要删除的 skill", "INVALID_REPO");
      safeId(skill.id, "Skill ID");
      const memberships = await this.loadMemberships();
      const presetIds = [...new Set(memberships.map((item) => item.scenarioId))];
      await removeTree(join(this.dir, skill.path));
      await removeTree(join(this.dir, META, "skills", `${skill.id}.json`));
      const surviving = memberships.filter((item) => item.skillId !== skill.id);
      for (const presetId of presetIds) {
        await this.rewriteMembershipOrders(
          presetId,
          surviving.filter((item) => item.scenarioId === presetId)
        );
      }
      const updateStates = this.loadUpdateStates();
      delete updateStates[skill.id];
      this.saveUpdateStates(updateStates);
    }, `mobile: delete skill ${skillId}`);
  }

  private async rewriteMembershipOrders(
    presetId: string,
    memberships: PresetMembership[]
  ): Promise<void> {
    const dir = join(this.dir, META, "scenario-skills", presetId);
    await mkdirp(dir);
    const expected = new Set(memberships.map((item) => `${item.skillId}.json`));
    for (const entry of await pfs.readdir(dir)) {
      if (entry.endsWith(".json") && !expected.has(entry)) await pfs.unlink(join(dir, entry));
    }
    const ordered = [...memberships].sort(
      (a, b) =>
        a.sortOrder - b.sortOrder || a.skillId.localeCompare(b.skillId)
    );
    for (let index = 0; index < ordered.length; index++) {
      const member = ordered[index];
      await writeText(
        join(dir, `${member.skillId}.json`),
        formatJson({
          schema_version: MOBILE_SCHEMA_VERSION,
          scenario_id: presetId,
          skill_id: member.skillId,
          sort_order: index,
          tools: member.tools,
        } satisfies PresetMembershipMetaFile)
      );
    }
  }

  async savePreset(draft: PresetDraft): Promise<MutationResult> {
    if (!draft.name.trim()) throw new MobileGitError("Preset 名称不能为空", "INVALID_REPO");
    return this.mutate(async () => {
      const presets = await this.loadPresets(await this.loadSkills());
      const existing = draft.id ? presets.find((preset) => preset.id === draft.id) : null;
      const id = existing?.id || newId();
      safeId(id, "Preset ID");
      const meta: PresetMetaFile = {
        schema_version: MOBILE_SCHEMA_VERSION,
        scenario_id: id,
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        icon: draft.icon || null,
        sort_order: existing?.sortOrder ?? (presets.reduce((max, preset) => Math.max(max, preset.sortOrder), -1) + 1),
      };
      await writeText(join(this.dir, META, "scenarios", `${id}.json`), formatJson(meta));
      await writeText(join(this.dir, META, "schema.json"), formatJson({
        schema_version: MOBILE_SCHEMA_VERSION,
        app_min_version: "2.0.0",
        created_by: "skills-manager",
      }));
    }, draft.id ? `mobile: update preset ${draft.name}` : `mobile: create preset ${draft.name}`);
  }

  async deletePreset(presetId: string): Promise<MutationResult> {
    safeId(presetId, "Preset ID");
    return this.mutate(async () => {
      await removeTree(join(this.dir, META, "scenarios", `${presetId}.json`));
      await removeTree(join(this.dir, META, "scenario-skills", presetId));
    }, `mobile: delete preset ${presetId}`);
  }

  async setPresetSkill(presetId: string, skillId: string, included: boolean): Promise<MutationResult> {
    safeId(presetId, "Preset ID");
    safeId(skillId, "Skill ID");
    return this.mutate(async () => {
      const memberships = await this.loadMemberships();
      const current = memberships
        .filter((member) => member.scenarioId === presetId)
        .sort(
          (a, b) =>
            a.sortOrder - b.sortOrder || a.skillId.localeCompare(b.skillId)
        );
      const existing = current.find((member) => member.skillId === skillId);
      const next = included
        ? existing
          ? current
          : [
              ...current,
              {
                scenarioId: presetId,
                skillId,
                sortOrder: current.length,
                tools: {},
              },
            ]
        : current.filter((member) => member.skillId !== skillId);
      const reordered = next.map((membership, sortOrder) => ({
        ...membership,
        sortOrder,
      }));
      await this.rewriteMembershipOrders(presetId, reordered);
    }, included
      ? `mobile: add skill ${skillId} to preset ${presetId}`
      : `mobile: remove skill ${skillId} from preset ${presetId}`);
  }

  async reorderPreset(presetId: string, direction: -1 | 1): Promise<MutationResult> {
    safeId(presetId, "Preset ID");
    return this.mutate(async () => {
      const presets = await this.loadPresets(await this.loadSkills());
      const index = presets.findIndex((preset) => preset.id === presetId);
      const destination = index + direction;
      if (index < 0 || destination < 0 || destination >= presets.length) return;
      [presets[index], presets[destination]] = [presets[destination], presets[index]];
      for (let order = 0; order < presets.length; order++) {
        const preset = presets[order];
        const meta: PresetMetaFile = {
          schema_version: MOBILE_SCHEMA_VERSION,
          scenario_id: preset.id,
          name: preset.name,
          description: preset.description,
          icon: preset.icon,
          sort_order: order,
        };
        await writeText(
          join(this.dir, META, "scenarios", `${preset.id}.json`),
          formatJson(meta)
        );
      }
    }, `mobile: reorder preset ${presetId}`);
  }

  async reorderPresetSkill(
    presetId: string,
    skillId: string,
    direction: -1 | 1
  ): Promise<MutationResult> {
    safeId(presetId, "Preset ID");
    safeId(skillId, "Skill ID");
    return this.mutate(async () => {
      const memberships = (await this.loadMemberships())
        .filter((member) => member.scenarioId === presetId)
        .sort(
          (a, b) =>
            a.sortOrder - b.sortOrder || a.skillId.localeCompare(b.skillId)
        );
      const index = memberships.findIndex((member) => member.skillId === skillId);
      const destination = index + direction;
      if (index < 0 || destination < 0 || destination >= memberships.length) return;
      [memberships[index], memberships[destination]] = [memberships[destination], memberships[index]];
      const reordered = memberships.map((membership, sortOrder) => ({
        ...membership,
        sortOrder,
      }));
      await this.rewriteMembershipOrders(presetId, reordered);
    }, `mobile: reorder skill ${skillId} in preset ${presetId}`);
  }
}

export async function removeLocalClone(connection: RepoConnection): Promise<void> {
  await removeTree(join(REPO_ROOT, repoStorageKey(connection.remoteUrl)));
}

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
}
