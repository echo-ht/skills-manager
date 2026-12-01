import { Capacitor, CapacitorHttp, registerPlugin } from "@capacitor/core";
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
  type SyncSummary,
} from "./model";

type LightningPromiseFs = InstanceType<typeof LightningFS>["promises"];

const FS_NAME = "skills-manager-mobile";
const REPO_ROOT = "/skills-manager";
const CACHE_ROOT = "/skills-manager-cache";
const REMOTE_PREVIEW_PREFIX = "remote-preview-";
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

interface RemoteTreeEntry {
  path: string;
  type: "blob" | "commit";
  sha: string;
  mode: string;
}

interface RemoteRepositoryState {
  branch: string;
  head: string;
  treeSha: string;
  entries: RemoteTreeEntry[];
  commits: GitCommitSummary[];
  fetchedAt: number;
  localDirty?: boolean;
}

interface LocalFileState {
  path: string;
  absolutePath: string;
  sha: string;
  mode: string;
}

interface LocalChanges {
  uploads: LocalFileState[];
  deletions: string[];
}

const fs = new LightningFS(FS_NAME);
const pfs: LightningPromiseFs = fs.promises;

interface MobileHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: AsyncIterableIterator<Uint8Array>;
  fetchOptions?: { timeoutMs?: number };
  onProgress?: (event: { phase: string; loaded: number; total: number }) => void;
}

interface MobileHttpResponse {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: AsyncIterableIterator<Uint8Array>;
  statusCode: number;
  statusMessage: string;
}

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

async function walkAllFiles(root: string): Promise<string[]> {
  if (!(await exists(root))) return [];
  const output: string[] = [];
  async function visit(path: string) {
    for (const entry of await pfs.readdir(path)) {
      if (entry === ".git") continue;
      const child = join(path, entry);
      const stat = await pfs.lstat(child);
      if (stat.isDirectory()) await visit(child);
      else if (stat.isFile() || stat.isSymbolicLink()) output.push(child);
    }
  }
  await visit(root);
  return output;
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
  return gitBlobSha(await worktreeFileBytes(path));
}

async function worktreeFileBytes(path: string): Promise<Uint8Array> {
  const stat = await pfs.lstat(path);
  return stat.isSymbolicLink()
    ? new TextEncoder().encode(await pfs.readlink(path))
    : await pfs.readFile(path);
}

async function cleanupRemotePreviews(): Promise<void> {
  if (!(await exists(CACHE_ROOT))) return;
  for (const entry of await pfs.readdir(CACHE_ROOT)) {
    if (entry.startsWith(REMOTE_PREVIEW_PREFIX)) await removeTree(join(CACHE_ROOT, entry));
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

async function ensurePackageEntry(
  root: string,
  name: string,
  source: ParsedInstallSource
): Promise<void> {
  if (
    (await exists(join(root, "SKILL.md"))) ||
    (await exists(join(root, "skill.md")))
  ) {
    return;
  }

  const childSkills: Array<{ name: string; path: string }> = [];
  for (const file of await walkAllFiles(root)) {
    if (!/(?:^|\/)(?:SKILL|skill)\.md$/i.test(file)) continue;
    const relative = file.slice(root.length + 1);
    const childDir = dirname(relative);
    if (!childDir || childDir === ".") continue;
    const stat = await pfs.lstat(file);
    const parsed = stat.isSymbolicLink()
      ? { name: null, description: null }
      : parseSkillMarkdown(await readText(file));
    childSkills.push({
      name: parsed.name || childDir.split("/").filter(Boolean).pop() || childDir,
      path: childDir,
    });
  }
  if (childSkills.length === 0) {
    throw new MobileGitError("这个 GitHub 仓库中没有找到可安装的 Skill", "INVALID_REPO");
  }

  const body = [
    `# ${name}`,
    "",
    `这个技能包来自 GitHub：\`${source.owner}/${source.repo}\`。`,
    "",
    "## 包含的 Skills",
    "",
    ...childSkills.map((skill) => `- [${skill.name}](${skill.path}/SKILL.md)`),
  ].join("\n");
  await writeText(
    join(root, "SKILL.md"),
    renderSkillMarkdown(
      name,
      `GitHub 技能包 ${source.owner}/${source.repo}`,
      body
    )
  );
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

interface TarEntry {
  path: string;
  mode: string;
  bytes?: Uint8Array;
  linkTarget?: string;
}

function tarString(bytes: Uint8Array, offset: number, length: number): string {
  const field = bytes.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return new TextDecoder().decode(end < 0 ? field : field.subarray(0, end)).trim();
}

function parseTarNumber(bytes: Uint8Array, offset: number, length: number): number {
  const value = tarString(bytes, offset, length).replace(/\0/g, "").trim();
  return value ? Number.parseInt(value, 8) || 0 : 0;
}

function parsePaxHeaders(bytes: Uint8Array): Record<string, string> {
  const text = new TextDecoder().decode(bytes);
  const headers: Record<string, string> = {};
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space < 0) break;
    const length = Number.parseInt(text.slice(offset, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, offset + length).replace(/\n$/, "");
    const equals = record.indexOf("=");
    if (equals > 0) headers[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return headers;
}

function parseTarArchive(bytes: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let nextPath: string | null = null;
  let nextLink: string | null = null;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseTarNumber(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) break;
    const payload = bytes.subarray(dataStart, dataEnd);
    if (type === "x") {
      const pax = parsePaxHeaders(payload);
      if (pax.path) nextPath = pax.path;
      if (pax.linkpath) nextLink = pax.linkpath;
    } else if (type === "L") {
      nextPath = new TextDecoder().decode(payload).replace(/\0.*$/, "").trim();
    } else if (type === "K") {
      nextLink = new TextDecoder().decode(payload).replace(/\0.*$/, "").trim();
    } else {
      const name = tarString(header, 0, 100);
      const prefix = tarString(header, 345, 155);
      const rawPath = nextPath || (prefix ? `${prefix}/${name}` : name);
      const linkTarget = nextLink || tarString(header, 157, 100);
      nextPath = null;
      nextLink = null;
      const slash = rawPath.indexOf("/");
      const path = slash >= 0 ? rawPath.slice(slash + 1) : "";
      if (path) {
        const modeBits = parseTarNumber(header, 100, 8);
        if (type === "2") {
          entries.push({
            path,
            mode: "120000",
            linkTarget,
          });
        } else if (type === "0" || type === "\0" || type === "7") {
          entries.push({
            path,
            mode: modeBits & 0o111 ? "100755" : "100644",
            bytes: payload,
          });
        }
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

async function extractTarGzip(bytes: Uint8Array): Promise<TarEntry[]> {
  const Decompression = globalThis.DecompressionStream;
  if (!Decompression) {
    throw new MobileGitError("当前 Android WebView 不支持归档解压", "UNKNOWN");
  }
  const stream = new Blob([bytes as unknown as BlobPart])
    .stream()
    .pipeThrough(new Decompression("gzip"));
  const uncompressed = new Uint8Array(await new Response(stream).arrayBuffer());
  return parseTarArchive(uncompressed);
}

async function collectBody(body?: AsyncIterableIterator<Uint8Array>): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  // ponytail: the Capacitor bridge buffers each HTTP request. Move to a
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

const nativeGitHttp = {
  async request(request: MobileHttpRequest): Promise<MobileHttpResponse> {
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

export class AndroidGitRepository {
  readonly connection: RepoConnection;
  readonly dir: string;
  readonly repoKey: string;
  private readonly token: string;
  private networkCancelled = false;
  private remoteState: RemoteRepositoryState | null = null;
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
    await mkdirp(CACHE_ROOT);
    await cleanupRemotePreviews();
    repo.remoteState = await repo.loadPersistedRemoteState();
    const savedState = repo.remoteState;
    if (savedState && (await exists(repo.dir))) {
      return repo;
    }
    onProgress?.("正在读取 GitHub 仓库…");
    try {
      const info = await repo.githubApi<{ default_branch?: string }>(
        `/repos/${encodeURIComponent(repo.connection.owner)}/${encodeURIComponent(repo.connection.repo)}`
      );
      let current: RemoteRepositoryState;
      try {
        current = await repo.fetchRemoteState();
      } catch (error) {
        if (
          repo.connection.branch === "main" &&
          info.default_branch &&
          info.default_branch !== "main"
        ) {
          repo.connection.branch = info.default_branch;
          current = await repo.fetchRemoteState();
        } else {
          throw error;
        }
      }

      if (!savedState || !(await exists(repo.dir))) {
        await repo.hydrateRemoteState(current, onProgress);
      } else {
        const changes = await repo.collectLocalChanges(savedState.entries);
        if (changes.uploads.length === 0 && changes.deletions.length === 0) {
          if (current.head !== savedState.head || current.treeSha !== savedState.treeSha) {
            if (savedState.branch === current.branch) {
              await repo.applyRemoteMerge(savedState, current, new Set());
              await repo.saveRemoteState(current);
            } else {
              await repo.hydrateRemoteState(current, onProgress);
            }
          } else {
            await repo.saveRemoteState(current);
          }
        }
      }
      return repo;
    } catch (error) {
      const friendly = friendlyGitError(error);
      if (savedState && friendly.code !== "AUTH" && (await exists(repo.dir))) {
        repo.remoteState = savedState;
        return repo;
      }
      throw friendly;
    }
  }

  private remoteStatePath(): string {
    return join(CACHE_ROOT, `remote-state-${this.repoKey}.json`);
  }

  private async loadPersistedRemoteState(): Promise<RemoteRepositoryState | null> {
    try {
      const path = this.remoteStatePath();
      if (!(await exists(path))) return null;
      return JSON.parse(await readText(path)) as RemoteRepositoryState;
    } catch {
      return null;
    }
  }

  private async saveRemoteState(state: RemoteRepositoryState): Promise<void> {
    this.remoteState = state;
    await writeText(this.remoteStatePath(), formatJson(state));
  }

  private repositoryApiBase(): string {
    return `/repos/${encodeURIComponent(this.connection.owner)}/${encodeURIComponent(this.connection.repo)}`;
  }

  private async fetchRemoteState(): Promise<RemoteRepositoryState> {
    this.ensureNetworkOperationActive();
    const base = this.repositoryApiBase();
    const ref = await this.githubApi<{ object: { sha: string } }>(
      `${base}/git/ref/${encodeURIComponent(`heads/${this.connection.branch}`)}`
    );
    const commit = await this.githubApi<{ tree: { sha: string } }>(
      `${base}/git/commits/${ref.object.sha}`
    );
    const tree = await this.githubApi<GithubTreeResponse>(
      `${base}/git/trees/${commit.tree.sha}?recursive=1`
    );
    if (tree.truncated) {
      throw new MobileGitError("仓库文件超过 GitHub Tree API 的完整列表上限", "INVALID_REPO");
    }
    const commits = await this.githubApi<
      Array<{
        sha: string;
        commit: { message: string; author: { name: string; date: string } };
      }>
    >(`${base}/commits?sha=${encodeURIComponent(this.connection.branch)}&per_page=6`);
    return {
      branch: this.connection.branch,
      head: ref.object.sha,
      treeSha: commit.tree.sha,
      entries: tree.tree
        .filter(
          (
            entry
          ): entry is GithubTreeEntry & {
            type: "blob" | "commit";
            mode: string;
          } =>
            (entry.type === "blob" || entry.type === "commit") && Boolean(entry.mode)
        )
        .map((entry) => ({
          path: entry.path,
          type: entry.type,
          sha: entry.sha,
          mode: entry.mode,
        })),
      commits: commits.map((entry) => ({
        oid: entry.sha,
        shortOid: entry.sha.slice(0, 7),
        message: entry.commit.message.trim() || "未命名提交",
        author: entry.commit.author.name,
        timestamp: Date.parse(entry.commit.author.date),
      })),
      fetchedAt: Date.now(),
      localDirty: false,
    };
  }

  private async hydrateRemoteState(
    state: RemoteRepositoryState,
    onProgress?: (message: string) => void
  ): Promise<void> {
    const stage = join(CACHE_ROOT, `hydrate-${newId()}`);
    await removeTree(stage);
    await mkdirp(stage);
    const blobs = state.entries.filter((entry) => entry.type === "blob");
    try {
      try {
        onProgress?.("正在下载仓库归档…");
        const archive = await this.githubBinary(
          `${this.repositoryApiBase()}/tarball/${encodeURIComponent(state.head)}`
        );
        this.ensureNetworkOperationActive();
        onProgress?.("正在解压仓库归档…");
        const archiveEntries = await extractTarGzip(archive);
        const expected = new Map(blobs.map((entry) => [entry.path, entry]));
        const found = new Set<string>();
        for (const entry of archiveEntries) {
          const expectedEntry = expected.get(entry.path);
          if (!expectedEntry) continue;
          const output = join(stage, safeRepoRelativePath(entry.path));
          await mkdirp(dirname(output));
          if (expectedEntry.mode === "120000") {
            if (!entry.linkTarget) continue;
            await pfs.symlink(entry.linkTarget, output);
          } else {
            if (!entry.bytes) continue;
            await pfs.writeFile(output, entry.bytes);
            await pfs.chmod(
              output,
              expectedEntry.mode === "100755" ? 0o755 : 0o644
            );
          }
          found.add(entry.path);
        }
        if (found.size !== expected.size) {
          throw new MobileGitError(
            `仓库归档缺少 ${expected.size - found.size} 个文件`,
            "UNKNOWN"
          );
        }
      } catch (error) {
        const friendly = friendlyGitError(error);
        if (friendly.code === "AUTH" || friendly.code === "CANCELLED") throw friendly;
        await removeTree(stage);
        await mkdirp(stage);
        for (let index = 0; index < blobs.length; index += 2) {
          this.ensureNetworkOperationActive();
          const batch = blobs.slice(index, index + 2);
          const downloaded = await this.withNetworkRetry(() =>
            Promise.all(
              batch.map(async (entry) => ({
                entry,
                bytes: await this.readGithubBlob(entry.sha),
              }))
            )
          );
          for (const { entry, bytes } of downloaded) {
            const output = join(stage, safeRepoRelativePath(entry.path));
            await mkdirp(dirname(output));
            if (entry.mode === "120000") {
              await pfs.symlink(new TextDecoder().decode(bytes), output);
            } else {
              await pfs.writeFile(output, bytes);
              await pfs.chmod(output, entry.mode === "100755" ? 0o755 : 0o644);
            }
          }
          onProgress?.(
            `归档不可用，正在同步文件 ${Math.min(blobs.length, index + batch.length)}/${blobs.length}`
          );
        }
      }
      await removeTree(this.dir);
      await pfs.rename(stage, this.dir);
      await this.saveRemoteState(state);
    } catch (error) {
      await removeTree(stage).catch(() => undefined);
      throw error;
    }
  }

  private async withNetworkRetry<T>(
    operation: () => Promise<T>,
    attempts = 5
  ): Promise<T> {
    let lastError: MobileGitError | null = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      this.ensureNetworkOperationActive();
      try {
        return await operation();
      } catch (error) {
        const friendly = friendlyGitError(error);
        lastError = friendly;
        if (friendly.code !== "NETWORK" || attempt + 1 >= attempts) throw friendly;
        const delay = Math.min(8_000, 750 * 2 ** attempt) + Math.floor(Math.random() * 400);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError ?? new MobileGitError("GitHub 请求失败", "NETWORK");
  }

  private async readGithubBlob(sha: string): Promise<Uint8Array> {
    const blob = await this.githubApi<{ content: string; encoding: string }>(
      `${this.repositoryApiBase()}/git/blobs/${sha}`
    );
    if (blob.encoding !== "base64") {
      throw new MobileGitError("GitHub 返回了不支持的 Blob 编码", "NETWORK");
    }
    return base64ToBytes(blob.content);
  }

  private async localFileStates(): Promise<LocalFileState[]> {
    const files = await walkAllFiles(this.dir);
    return Promise.all(
      files.map(async (file) => {
        const stat = await pfs.lstat(file);
        return {
          path: file.slice(this.dir.length + 1),
          absolutePath: file,
          sha: await worktreeBlobSha(file),
          mode: stat.isSymbolicLink()
            ? "120000"
            : stat.mode & 0o111
              ? "100755"
              : "100644",
        };
      })
    );
  }

  private async collectLocalChanges(
    baseEntries: RemoteTreeEntry[]
  ): Promise<LocalChanges> {
    const local = new Map((await this.localFileStates()).map((entry) => [entry.path, entry]));
    const base = new Map(
      baseEntries
        .filter((entry) => entry.type === "blob")
        .map((entry) => [entry.path, entry])
    );
    const uploads: LocalFileState[] = [];
    for (const [path, entry] of local) {
      const remote = base.get(path);
      if (!remote || remote.sha !== entry.sha || remote.mode !== entry.mode) {
        uploads.push(entry);
      }
    }
    const deletions = [...base.keys()].filter((path) => !local.has(path));
    return { uploads, deletions };
  }

  private async syncSummary(): Promise<SyncSummary> {
    const state = this.remoteState;
    let pendingChanges = 0;
    if (state?.localDirty === true && (await exists(this.dir))) {
      const changes = await this.collectLocalChanges(state.entries);
      pendingChanges = changes.uploads.length + changes.deletions.length;
    }
    const head = state?.head ?? null;
    const lastSynced =
      Number(localStorage.getItem(`skills-manager.mobile.sync.${this.repoKey}`)) || null;
    return {
      phase: pendingChanges > 0 ? "dirty" : head ? "current" : "unknown",
      localHead: head,
      remoteHead: head,
      pendingChanges,
      lastSyncedAt: lastSynced,
      message:
        pendingChanges > 0
          ? "存在等待通过 GitHub API 提交的本地改动"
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
    for (const entry of await pfs.readdir(this.dir)) {
      if (entry.startsWith(".")) continue;
      const skillDir = join(this.dir, entry);
      const stat = await pfs.lstat(skillDir);
      if (!stat.isDirectory()) continue;
      const files = await walkAllFiles(skillDir);
      const rootDocument = files.find(
        (file) => dirname(file) === skillDir && /(?:SKILL|skill)\.md$/i.test(file)
      );
      const document =
        rootDocument ??
        files.find((file) => /(?:^|\/)(?:SKILL|skill)\.md$/i.test(file));
      if (!document) continue;
      const skillPath = entry;
      const markdown = await readText(document);
      const parsed = parseSkillMarkdown(markdown);
      const fallbackName = rootDocument
        ? parsed.name || skillPath
        : skillPath;
      const id = `mobile-${repoStorageKey(skillPath)}`;
      skills.push({
        id,
        name: fallbackName,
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
    return presets
      .flatMap((preset) => {
        try {
          const id = safeId(preset.scenario_id, "Preset ID");
          return [{
            id,
            name: preset.name,
            description: preset.description,
            icon: preset.icon,
            sortOrder: preset.sort_order ?? 0,
            skillIds: skills.filter((skill) => skill.presetIds.includes(id)).map((skill) => skill.id),
          }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "zh-CN"));
  }

  private async loadCommits(): Promise<GitCommitSummary[]> {
    return this.remoteState?.commits ?? [];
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

  async checkpoint(message = "mobile: checkpoint local changes"): Promise<MutationResult> {
    this.beginNetworkOperation();
    return this.commitLocalChanges(message);
  }

  async sync(): Promise<MutationResult> {
    this.beginNetworkOperation();
    return this.commitLocalChanges("mobile: sync local changes");
  }

  async forceSyncRemote(): Promise<MutationResult> {
    this.beginNetworkOperation();
    const current = await this.fetchRemoteState();
    await this.hydrateRemoteState(current);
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
    if (this.remoteState && this.remoteState.localDirty !== true) {
      await this.saveRemoteState({ ...this.remoteState, localDirty: true });
    }
    try {
      await action();
    } catch (error) {
      if (this.remoteState) {
        const changes = await this.collectLocalChanges(this.remoteState.entries).catch(
          () => null
        );
        if (changes && changes.uploads.length === 0 && changes.deletions.length === 0) {
          await this.saveRemoteState({ ...this.remoteState, localDirty: false });
        }
      }
      throw error;
    }
    onProgress?.("正在通过 GitHub API 提交…");
    return this.commitLocalChanges(message, onProgress);
  }

  private async commitLocalChanges(
    message: string,
    onProgress?: (message: string) => void
  ): Promise<MutationResult> {
    const baseState = this.remoteState;
    if (!baseState) {
      throw new MobileGitError("GitHub 仓库状态尚未加载，请重新连接", "INVALID_REPO");
    }

    try {
      const current = await this.fetchRemoteState();
      const localChanges =
        baseState.localDirty === false
          ? { uploads: [], deletions: [] }
          : await this.collectLocalChanges(baseState.entries);
      const baseMap = new Map(baseState.entries.map((entry) => [entry.path, entry]));
      const currentMap = new Map(current.entries.map((entry) => [entry.path, entry]));
      const uploads: LocalFileState[] = [];
      const deletions: string[] = [];

      for (const upload of localChanges.uploads) {
        const base = baseMap.get(upload.path);
        const remote = currentMap.get(upload.path);
        if (remote?.sha === upload.sha && remote.mode === upload.mode) continue;
        if (
          base &&
          !remote &&
          (base.sha !== upload.sha || base.mode !== upload.mode)
        ) {
          throw new MobileGitError(
            `远端删除了本地已修改文件 ${upload.path}，为避免覆盖已停止提交`,
            "CONFLICT"
          );
        }
        if (
          remote &&
          (base?.sha !== remote.sha || base?.mode !== remote.mode) &&
          (remote.sha !== upload.sha || remote.mode !== upload.mode)
        ) {
          throw new MobileGitError(
            `远端也修改了 ${upload.path}，为避免覆盖已停止提交`,
            "CONFLICT"
          );
        }
        uploads.push(upload);
      }

      for (const path of localChanges.deletions) {
        const base = baseMap.get(path);
        const remote = currentMap.get(path);
        if (!remote) continue;
        if (
          base &&
          (base.sha !== remote.sha || base.mode !== remote.mode)
        ) {
          throw new MobileGitError(
            `远端修改了待删除文件 ${path}，为避免覆盖已停止提交`,
            "CONFLICT"
          );
        }
        deletions.push(path);
      }

      if (uploads.length === 0 && deletions.length === 0) {
        if (current.head !== baseState.head || current.treeSha !== baseState.treeSha) {
          if (baseState.branch === current.branch) {
            await this.applyRemoteMerge(baseState, current, new Set());
            await this.saveRemoteState(current);
          } else {
            await this.hydrateRemoteState(current);
          }
        } else {
          await this.saveRemoteState(current);
        }
        this.markSynced();
        return { snapshot: await this.snapshot(), pushed: true, notice: null };
      }

      onProgress?.(`正在上传 ${uploads.length} 个变更文件…`);
      const blobs = [];
      for (let index = 0; index < uploads.length; index += 4) {
        this.ensureNetworkOperationActive();
        const batch = uploads.slice(index, index + 4);
        const created = await Promise.all(
          batch.map(async (entry) => ({
            entry,
            sha: await this.createGithubBlob(
              await worktreeFileBytes(entry.absolutePath)
            ),
          }))
        );
        blobs.push(...created);
      }

      onProgress?.("正在创建远程 Tree…");
      const tree = await this.githubApi<{ sha: string }>(
        `${this.repositoryApiBase()}/git/trees`,
        {
          method: "POST",
          body: {
            base_tree: current.treeSha,
            tree: [
              ...blobs.map(({ entry, sha }) => ({
                path: entry.path,
                mode: entry.mode,
                type: "blob",
                sha,
              })),
              ...deletions.map((path) => ({
                path,
                mode: currentMap.get(path)?.mode || "100644",
                type: "blob",
                sha: null,
              })),
            ],
          },
        }
      );
      const commit = await this.githubApi<{ sha: string }>(
        `${this.repositoryApiBase()}/git/commits`,
        {
          method: "POST",
          body: {
            message,
            tree: tree.sha,
            parents: [current.head],
          },
        }
      );
      await this.githubApi(
        `${this.repositoryApiBase()}/git/refs/${encodeURIComponent(`heads/${this.connection.branch}`)}`,
        {
          method: "PATCH",
          body: { sha: commit.sha, force: false },
        }
      );

      try {
        await this.applyRemoteMerge(
          baseState,
          current,
          new Set([
            ...localChanges.uploads.map((entry) => entry.path),
            ...localChanges.deletions,
          ])
        );
        const nextEntries = new Map(currentMap);
        for (const { entry } of blobs) {
          nextEntries.set(entry.path, {
            path: entry.path,
            type: "blob",
            sha: entry.sha,
            mode: entry.mode,
          });
        }
        for (const path of deletions) nextEntries.delete(path);
        await this.saveRemoteState({
          ...current,
          head: commit.sha,
          treeSha: tree.sha,
          entries: [...nextEntries.values()],
          commits: [
            {
              oid: commit.sha,
              shortOid: commit.sha.slice(0, 7),
              message,
              author: APP_AUTHOR.name,
              timestamp: Date.now(),
            },
            ...current.commits,
          ].slice(0, 6),
          fetchedAt: Date.now(),
          localDirty: false,
        });
        this.markSynced();
        return { snapshot: await this.snapshot(), pushed: true, notice: null };
      } catch {
        return {
          snapshot: await this.snapshot(),
          pushed: true,
          notice: "已通过 GitHub API 提交；本地缓存刷新失败，下次同步时会自动补齐。",
        };
      }
    } catch (error) {
      const friendly = friendlyGitError(error);
      if (
        friendly.code === "NETWORK" ||
        friendly.code === "AUTH" ||
        friendly.code === "CONFLICT" ||
        friendly.code === "CANCELLED"
      ) {
        const snapshot = await this.snapshot();
        return {
          snapshot,
          pushed: false,
          notice:
            snapshot.sync.pendingChanges === 0
              ? "无法连接 GitHub，当前显示设备上的仓库缓存。"
              : friendly.code === "CONFLICT"
                ? "远端已有冲突修改，改动已保留在手机上；请先同步或强制覆盖。"
                : friendly.code === "CANCELLED"
                  ? "提交已取消，改动仍保留在手机上。"
                  : "改动已保存在手机上；恢复 GitHub 连接后点“立即同步”即可提交。",
        };
      }
      throw friendly;
    }
  }

  private async applyRemoteMerge(
    base: RemoteRepositoryState,
    current: RemoteRepositoryState,
    locallyChanged: Set<string>
  ): Promise<void> {
    const baseMap = new Map(
      base.entries
        .filter((entry) => entry.type === "blob")
        .map((entry) => [entry.path, entry])
    );
    const currentMap = new Map(
      current.entries
        .filter((entry) => entry.type === "blob")
        .map((entry) => [entry.path, entry])
    );
    const paths = new Set([...baseMap.keys(), ...currentMap.keys()]);
    const incoming: RemoteTreeEntry[] = [];
    for (const path of paths) {
      if (locallyChanged.has(path)) continue;
      const before = baseMap.get(path);
      const after = currentMap.get(path);
      if (before?.sha === after?.sha && before?.mode === after?.mode) continue;
      if (after) incoming.push(after);
      else await removeTree(join(this.dir, safeRepoRelativePath(path)));
    }

    for (let index = 0; index < incoming.length; index += 4) {
      this.ensureNetworkOperationActive();
      const batch = incoming.slice(index, index + 4);
      const downloaded = await Promise.all(
        batch.map(async (entry) => ({
          entry,
          bytes: await this.readGithubBlob(entry.sha),
        }))
      );
      for (const { entry, bytes } of downloaded) {
        const output = join(this.dir, safeRepoRelativePath(entry.path));
        await removeTree(output);
        await mkdirp(dirname(output));
        if (entry.mode === "120000") {
          await pfs.symlink(new TextDecoder().decode(bytes), output);
        } else {
          await pfs.writeFile(output, bytes);
          await pfs.chmod(output, entry.mode === "100755" ? 0o755 : 0o644);
        }
      }
    }
  }

  private async createGithubBlob(bytes: Uint8Array): Promise<string> {
    const blob = await this.githubApi<{ sha: string }>(
      `${this.repositoryApiBase()}/git/blobs`,
      {
        method: "POST",
        body: { content: bytesToBase64(bytes), encoding: "base64" },
      }
    );
    return blob.sha;
  }

  private async remoteBranchHead(source: ParsedInstallSource): Promise<{
    branch: string;
    revision: string;
  }> {
    try {
      const base = `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}`;
      let branch = source.branch;
      if (!branch) {
        const info = await this.githubApi<{ default_branch?: string }>(base);
        branch = info.default_branch || "main";
      }
      const ref = await this.githubApi<{ object: { sha: string } }>(
        `${base}/git/ref/${encodeURIComponent(`heads/${branch}`)}`
      );
      return { branch, revision: ref.object.sha };
    } catch (error) {
      throw friendlyGitError(error);
    }
  }

  private async githubApi<T>(
    path: string,
    options: { method?: string; body?: unknown } = {}
  ): Promise<T> {
    this.ensureNetworkOperationActive();
    const body =
      options.body === undefined
        ? undefined
        : new TextEncoder().encode(JSON.stringify(options.body));
    const response = await nativeGitHttp.request({
      url: `https://api.github.com${path}`,
      method: options.method ?? "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": navigator.userAgent,
      },
      body: body ? oneChunk(body) : undefined,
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
      throw this.githubHttpError(response.statusCode, message, response.headers);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new MobileGitError("GitHub 返回了无法解析的数据", "NETWORK");
    }
  }

  private githubHttpError(
    statusCode: number,
    message: string,
    headers: Record<string, string>
  ): MobileGitError {
    const remainingHeader = Object.entries(headers).find(
      ([name]) => name.toLowerCase() === "x-ratelimit-remaining"
    )?.[1];
    const rateLimited =
      statusCode === 429 ||
      (statusCode === 403 &&
        (String(remainingHeader) === "0" || /rate limit/i.test(message)));
    const code =
      rateLimited
        ? "NETWORK"
        : statusCode === 401 || statusCode === 403
          ? "AUTH"
          : statusCode === 404
            ? "INVALID_REPO"
            : statusCode === 409 || statusCode === 422
              ? "CONFLICT"
              : "NETWORK";
    return new MobileGitError(message, code);
  }

  private async githubBinary(
    path: string,
    timeoutMs = 180_000
  ): Promise<Uint8Array> {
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
      fetchOptions: { timeoutMs },
    });
    const bytes = await collectBody(response.body);
    this.ensureNetworkOperationActive();
    if (response.statusCode >= 400) {
      const text = new TextDecoder().decode(bytes);
      let message = `GitHub API ${response.statusCode}`;
      try {
        const error = JSON.parse(text) as { message?: string };
        if (error.message) message = error.message;
      } catch {
        // Keep the HTTP status when GitHub did not return JSON.
      }
      throw this.githubHttpError(response.statusCode, message, response.headers);
    }
    return bytes;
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
    const tree = await this.githubTree(source, revision);
    return tree
      .filter(
        (entry) =>
          entry.type === "blob" &&
          !isIgnoredRemotePath(entry.path) &&
          (!rootPath ||
            entry.path === rootPath ||
            entry.path.startsWith(`${rootPath}/`))
      )
      .map((entry) => ({
        path: entry.path,
        sha: entry.sha,
        mode: entry.mode,
      }));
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
    const rootSkillPaths = rootPath
      ? [`${rootPath}/SKILL.md`, `${rootPath}/skill.md`]
      : ["SKILL.md", "skill.md"];
    if (
      files.some(
        (entry) => entry.mode === "120000" && rootSkillPaths.includes(entry.path)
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
          await pfs.chmod(outputPath, entry.mode === "100755" ? 0o755 : 0o644);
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
    const packageFiles = tree.filter(
      (entry) =>
        entry.type === "blob" &&
        !isIgnoredRemotePath(entry.path) &&
        (!rootPrefix || entry.path.startsWith(rootPrefix))
    );
    const documents = packageFiles.filter((entry) =>
      /(?:^|\/)(?:SKILL|skill)\.md$/i.test(entry.path)
    );
    if (documents.length === 0) {
      throw new MobileGitError("这个仓库中没有找到含 SKILL.md 的 Skill", "INVALID_REPO");
    }
    const packageRoot = rootPrefix.replace(/\/$/, "");
    if (
      packageFiles.some(
        (entry) =>
          entry.mode === "120000" &&
          (entry.path ===
            (packageRoot ? `${packageRoot}/SKILL.md` : "SKILL.md") ||
            entry.path ===
              (packageRoot ? `${packageRoot}/skill.md` : "skill.md"))
      )
    ) {
      throw new MobileGitError("上游总入口 SKILL.md 不能是符号链接", "INVALID_REPO");
    }
    const rootDocument = documents.find(
      (entry) =>
        entry.path === (packageRoot ? `${packageRoot}/SKILL.md` : "SKILL.md") ||
        entry.path === (packageRoot ? `${packageRoot}/skill.md` : "skill.md")
    );
    const blob = rootDocument
      ? await this.githubApi<{ content: string; encoding: string }>(
          `/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/git/blobs/${rootDocument.sha}`
        )
      : null;
    if (blob && blob.encoding !== "base64") {
      throw new MobileGitError("GitHub 返回了不支持的文本编码", "NETWORK");
    }
    const markdown = blob
      ? new TextDecoder().decode(base64ToBytes(blob.content))
      : "";
    const parsed = blob
      ? parseSkillMarkdown(markdown)
      : { name: null, description: null };
    const fallbackName =
      (packageRoot ? packageRoot.split("/").filter(Boolean).pop() : source.repo) ||
      source.repo;
    const preview: RemoteSkillPreview = {
      relPath: packageRoot || ".",
      name: parsed.name || fallbackName,
      description:
        parsed.description ||
        `GitHub 技能包 · ${source.owner}/${source.repo}`,
    };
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
      skills: [preview],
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
            await ensurePackageEntry(stage, preview.name, cached.source);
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
                await ensurePackageEntry(stage, skill.name, group.source);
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
        `${file.mode || "100644"}:${file.sha}`,
      ])
    );
    const localDir = join(this.dir, skill.path);
    const localFiles = await walkAllFiles(localDir);
    const localEntries = await Promise.all(
      localFiles.map(async (file) => {
        const relative = file.slice(localDir.length + 1);
        const stat = await pfs.lstat(file);
        const mode = stat.isSymbolicLink()
          ? "120000"
          : stat.mode & 0o111
            ? "100755"
            : "100644";
        return [relative, `${mode}:${await worktreeBlobSha(file)}`] as const;
      })
    );
    const localMap = new Map(localEntries);
    if (!remoteMap.has("SKILL.md") && !remoteMap.has("skill.md")) {
      localMap.delete("SKILL.md");
      localMap.delete("skill.md");
    }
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
    const ordered = [...memberships].sort((a, b) => a.sortOrder - b.sortOrder);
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
      const current = memberships.filter((member) => member.scenarioId === presetId);
      const next = current.filter((member) => member.skillId !== skillId);
      if (included) {
        next.push({
          scenarioId: presetId,
          skillId,
          sortOrder: next.length,
          tools: current.find((member) => member.skillId === skillId)?.tools ?? {},
        });
      }
      await this.rewriteMembershipOrders(presetId, next);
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
        .sort((a, b) => a.sortOrder - b.sortOrder);
      const index = memberships.findIndex((member) => member.skillId === skillId);
      const destination = index + direction;
      if (index < 0 || destination < 0 || destination >= memberships.length) return;
      [memberships[index], memberships[destination]] = [memberships[destination], memberships[index]];
      await this.rewriteMembershipOrders(presetId, memberships);
    }, `mobile: reorder skill ${skillId} in preset ${presetId}`);
  }
}

export async function removeLocalClone(connection: RepoConnection): Promise<void> {
  const key = repoStorageKey(connection.remoteUrl);
  await removeTree(join(REPO_ROOT, key));
  await removeTree(join(CACHE_ROOT, `remote-state-${key}.json`));
}

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
}
