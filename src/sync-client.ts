import * as fs from "fs";
import * as path from "path";
import { ChannelControllerImpl } from "./channel-controller";
import { ChangeDetector } from "./change-detector";
import { ContentIdAllocator } from "./content-id-allocator";
import { VersionStore, type VersionSidecar, type ContentVersion } from "./version-store";
import { Logger } from "./logger";
import { RelativePathHelper } from "./relative-path-helper";
import { SerialQueue, hashContent, isNewer, resolveSyncPath, tipOf } from "./sync-common";
import type {
  PublishRequest,
  PublishResponse,
  SyncContentResponse,
  SyncContentItem,
  ContentUpdatedEvent,
  ContentDeletedEvent,
} from "./sync-protocol";

const PUBLISH_TICK_MS = 10_000;
const SSE_RECONNECT_DELAY_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** The server sends a heartbeat every 30s; treat a longer silence as a dead connection. */
const SSE_SILENCE_TIMEOUT_MS = 90_000;

export type SyncClientStatus =
  | { state: "starting" }
  | { state: "connected"; sseConnected: boolean }
  | { state: "reconnecting"; attempt: number; delayMs: number }
  | { state: "error"; message: string; context: "initial-pull" | "sse" | "publish" };

export interface SyncClientSubscription {
  serverUrl: string;
  serverChannelId: string;
  localChannelId: string;
  /** Optional shared secret sent as Authorization: Bearer <secret> header. */
  secret?: string;
  /** When true, deletions propagate both ways (destructive — opt-in). */
  syncDeletions?: boolean;
  /** Called when the client's connection status changes. */
  onStatusChange?: (status: SyncClientStatus) => void;
}

/**
 * Two-way sync between a local channel and a server channel.
 *
 * Each file's sidecar records the last version both sides agreed on
 * (`lastPublishedVersionId`). That tells an unsynced local edit apart from a
 * stale copy:
 *
 * - only the server changed → take the server's copy
 * - only the local file changed → keep it and publish it
 * - both changed → last writer wins, by edit time, on the whole file
 * - one side deleted while the other edited → the edit wins
 */
export class SyncClient {
  private readonly reservoirDir: string;
  private readonly subscription: SyncClientSubscription;
  private readonly channelController: ChannelControllerImpl;
  private readonly idAllocator: ContentIdAllocator;
  private readonly versionStore: VersionStore;
  private readonly changeDetector: ChangeDetector;
  private readonly logger: Logger;
  private readonly relativePathHelper: RelativePathHelper;
  /** Pulls, server events and publishes all touch the same files, so run them one at a time. */
  private readonly queue = new SerialQueue();

  private stopController = new AbortController();
  private publishTimer: ReturnType<typeof setInterval> | undefined;
  private queuedPublish: Promise<void> | undefined;

  constructor(reservoirDir: string, subscription: SyncClientSubscription) {
    this.reservoirDir = path.resolve(reservoirDir);
    this.subscription = subscription;
    this.channelController = new ChannelControllerImpl(this.reservoirDir);
    this.idAllocator = ContentIdAllocator.forReservoir(this.reservoirDir);
    this.versionStore = new VersionStore(this.reservoirDir);
    this.changeDetector = new ChangeDetector(this.reservoirDir);
    this.logger = Logger.fromEnvironment();
    this.relativePathHelper = new RelativePathHelper(this.reservoirDir);
  }

  /** Start syncing. Resolves once the first connection attempt has finished, successful or not. */
  async start(): Promise<void> {
    this.stopController = new AbortController();

    const channels = this.channelController.listChannels();
    if (!channels.some((c) => c.id === this.subscription.localChannelId)) {
      const message = `local channel "${this.subscription.localChannelId}" not found`;
      this.logger.error(`[sync] ${message}, skipping subscription`);
      this.emitStatus({ state: "error", message, context: "initial-pull" });
      return;
    }

    this.logger.info(
      `[sync] starting sync: ${this.subscription.serverUrl}/${this.subscription.serverChannelId}` +
        ` → ${this.subscription.localChannelId}`,
    );
    this.emitStatus({ state: "starting" });

    await new Promise<void>((resolve) => {
      void this.runConnectionLoop(resolve);
    });
    if (this.stopRequested) return;
    this.publishTimer = setInterval(() => void this.publishIfNeeded(), PUBLISH_TICK_MS);
  }

  async stop(): Promise<void> {
    this.stopController.abort();
    if (this.publishTimer) {
      clearInterval(this.publishTimer);
      this.publishTimer = undefined;
    }
    // Let in-flight work finish so nothing touches the files after stop() returns.
    await this.queue.run(async () => undefined);
  }

  /**
   * Trigger an immediate publish cycle. Safe to call frequently — calls made
   * while a cycle is waiting to start share that cycle. Designed to be called
   * from Obsidian vault events.
   */
  async triggerPublish(): Promise<void> {
    await this.publishIfNeeded();
  }

  // ─── HTTP helpers ─────────────────────────────────────────────────────────

  private get stopRequested(): boolean {
    return this.stopController.signal.aborted;
  }

  private channelUrl(resource: "content" | "events" | "publish"): string {
    const baseUrl = this.subscription.serverUrl.replace(/\/+$/, "");
    return `${baseUrl}/api/v1/channels/${encodeURIComponent(this.subscription.serverChannelId)}/${resource}`;
  }

  private authHeaders(): Record<string, string> {
    if (!this.subscription.secret) return {};
    return { Authorization: `Bearer ${this.subscription.secret}` };
  }

  /**
   * Run a request that is aborted by stop(), or when `keepAlive` has not been
   * called for `timeoutMs`.
   */
  private async withAbort<T>(
    timeoutMs: number,
    request: (signal: AbortSignal, keepAlive: () => void) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    const stopSignal = this.stopController.signal;
    if (stopSignal.aborted) abort();
    stopSignal.addEventListener("abort", abort);
    let timer = setTimeout(abort, timeoutMs);
    const keepAlive = (): void => {
      clearTimeout(timer);
      timer = setTimeout(abort, timeoutMs);
    };
    try {
      return await request(controller.signal, keepAlive);
    } finally {
      clearTimeout(timer);
      stopSignal.removeEventListener("abort", abort);
    }
  }

  // ─── Connection loop ──────────────────────────────────────────────────────

  private async runConnectionLoop(onFirstAttemptDone: () => void): Promise<void> {
    let reconnectDelay = SSE_RECONNECT_DELAY_MS;
    let attempt = 0;

    while (!this.stopRequested) {
      try {
        await this.withAbort(SSE_SILENCE_TIMEOUT_MS, async (signal, keepAlive) => {
          const response = await fetch(this.channelUrl("events"), {
            headers: this.authHeaders(),
            signal,
          });
          if (!response.ok || !response.body) {
            throw new Error(`SSE connection failed: ${response.status}`);
          }

          // Subscribe first, then pull: anything that changed while we were
          // disconnected is in the pull, and anything newer arrives as an event.
          await this.pull();
          keepAlive();
          this.logger.info("[sync] connected");
          this.emitStatus({ state: "connected", sseConnected: true });
          reconnectDelay = SSE_RECONNECT_DELAY_MS;
          attempt = 0;
          void this.publishIfNeeded();
          onFirstAttemptDone();

          await this.readEvents(response.body, keepAlive);
        });
      } catch (err) {
        if (!this.stopRequested) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`[sync] disconnected: ${message}`);
          this.emitStatus({ state: "error", message, context: "sse" });
        }
      }
      onFirstAttemptDone();
      if (this.stopRequested) break;

      attempt++;
      this.emitStatus({ state: "reconnecting", attempt, delayMs: reconnectDelay });
      this.logger.debug(`[sync] reconnecting in ${reconnectDelay}ms`);
      await this.sleep(reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
    }
  }

  private async readEvents(
    body: ReadableStream<Uint8Array>,
    keepAlive: () => void,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (!this.stopRequested) {
      const { done, value } = await reader.read();
      if (done) return;
      keepAlive();

      // Events end with a blank line and may be split across any number of chunks.
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        let event = "";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7).trim();
          else if (line.startsWith("data: ")) data = line.slice(6);
        }
        if (event && data) {
          // Not awaited: a slow publish ahead in the queue must not look like a dead connection.
          void this.queue.run(() => this.handleServerEvent(event, data));
        }
      }
    }
  }

  private async handleServerEvent(event: string, data: string): Promise<void> {
    if (event === "heartbeat" || this.stopRequested) return;
    try {
      if (event === "content-updated") {
        const update = JSON.parse(data) as ContentUpdatedEvent;
        await this.applyServerContent(update);
      } else if (event === "content-deleted") {
        const { filename } = JSON.parse(data) as ContentDeletedEvent;
        await this.applyServerDeletion(filename);
      } else {
        this.logger.debug(`[sync] unknown event: ${event}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[sync] ${event} error: ${message}`);
    }
  }

  // ─── Applying server state ────────────────────────────────────────────────

  private contentRoot(): string {
    return this.channelController.resolveChannelContentRoot(this.subscription.localChannelId);
  }

  private async pull(): Promise<void> {
    await this.queue.run(async () => {
      const start = Date.now();
      const { items } = await this.withAbort(REQUEST_TIMEOUT_MS, async (signal) => {
        const response = await fetch(this.channelUrl("content"), {
          headers: this.authHeaders(),
          signal,
        });
        if (!response.ok) throw new Error(`pull failed: ${response.status}`);
        return (await response.json()) as SyncContentResponse;
      });

      // Record offline edits before looking at the server's copies.
      await this.changeDetector.scanAll();
      for (const item of items) {
        try {
          await this.applyServerContent(item);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`[sync] failed to apply ${item.filename}: ${message}`);
        }
      }
      await this.applyMissingFiles(new Set(items.map((item) => item.filename)));
      this.logger.info(`[sync] pulled ${items.length} items in ${Date.now() - start}ms`);
    });
  }

  /** Delete local files that were synced before but no longer exist on the server. */
  private async applyMissingFiles(serverFilenames: Set<string>): Promise<void> {
    if (!this.subscription.syncDeletions) return;
    const missing: string[] = [];
    for (const mdPath of this.listTrackedFiles()) {
      const filename = path.relative(this.contentRoot(), mdPath);
      if (serverFilenames.has(filename) || !fs.existsSync(mdPath)) continue;
      const sidecar = this.versionStore.read(mdPath);
      if (sidecar && this.syncedVersion(sidecar)) missing.push(filename);
    }
    if (missing.length > 0 && serverFilenames.size === 0) {
      this.logger.error(
        `[sync] server channel is empty; not deleting ${missing.length} previously synced local files`,
      );
      return;
    }
    for (const filename of missing) await this.applyServerDeletion(filename);
  }

  private async applyServerDeletion(filename: string): Promise<void> {
    if (!this.subscription.syncDeletions) {
      this.logger.debug(`[sync] ignoring deletion of ${filename} (syncDeletions disabled)`);
      return;
    }
    const mdPath = resolveSyncPath(this.contentRoot(), filename);
    await this.changeDetector.scanFile(mdPath);
    const sidecar = this.versionStore.read(mdPath);
    if (!sidecar) return;
    const tip = tipOf(sidecar.chain);
    if (tip && tip.hash !== null && this.syncedVersion(sidecar)?.id !== tip.id) {
      this.logger.info(`[sync] keeping ${filename}: deleted on the server but edited locally`);
      return;
    }
    fs.rmSync(mdPath, { force: true });
    fs.rmSync(VersionStore.sidecarPath(mdPath), { force: true });
    this.logger.info(`[sync] deleted ${filename}`);
  }

  /**
   * Bring a local file in line with the server's copy, unless there is a local
   * edit that should be published instead.
   *
   * @param rejectedVersionId a local version the server has already compared
   *   with its own and turned down.
   */
  private async applyServerContent(
    item: SyncContentItem,
    rejectedVersionId?: string,
  ): Promise<void> {
    const mdPath = resolveSyncPath(this.contentRoot(), item.filename);
    await this.changeDetector.scanFile(mdPath);

    const serverHash = hashContent(item.content);
    const serverTip = tipOf(item.versionChain);
    const sidecar = this.versionStore.read(mdPath);
    const localTip = tipOf(sidecar?.chain);

    if (sidecar && localTip) {
      const synced = this.syncedVersion(sidecar);
      const locallyChanged = synced?.id !== localTip.id;

      if (localTip.hash === serverHash) {
        if (locallyChanged) await this.markSynced(mdPath, sidecar, item.versionChain, serverHash);
        return;
      }

      if (!locallyChanged) {
        // A delayed event can describe a version we have already moved past.
        const index = item.versionChain.length - 1;
        const seen = index < sidecar.chain.length - 1 ? sidecar.chain[index] : undefined;
        if (seen && serverTip && seen.hash === serverTip.hash && seen.timestamp === serverTip.timestamp) {
          return;
        }
      } else if (localTip.id !== rejectedVersionId) {
        const deletedLocally = localTip.hash === null;
        if (!deletedLocally || this.subscription.syncDeletions) {
          if (synced?.hash === serverHash) return; // only we changed it; publish will send it
          if (!deletedLocally && isNewer(localTip, serverTip)) {
            this.logger.info(`[sync] conflict on ${item.filename}: local edit is newer, keeping it`);
            return;
          }
        }
      }
      if (locallyChanged && localTip.hash !== null) {
        this.logger.info(`[sync] conflict on ${item.filename}: server edit is newer, replacing local copy`);
      }
    }

    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    fs.writeFileSync(mdPath, item.content);
    await this.markSynced(mdPath, sidecar, item.versionChain, serverHash);
    this.logger.info(`[sync] updated ${item.filename}`);
  }

  /**
   * The last version this file and the server agreed on, if any. Ignores state
   * left behind by a subscription to a different server or channel.
   */
  private syncedVersion(sidecar: VersionSidecar): ContentVersion | undefined {
    const { source } = sidecar;
    if (
      source &&
      (source.serverUrl.replace(/\/+$/, "") !== this.subscription.serverUrl.replace(/\/+$/, "") ||
        source.serverChannelId !== this.subscription.serverChannelId)
    ) {
      return undefined;
    }
    return sidecar.chain.find((v) => v.id === sidecar.lastPublishedVersionId);
  }

  /** Adopt the server's history for a file whose agreed content has the given hash. */
  private async markSynced(
    mdPath: string,
    sidecar: VersionSidecar | null,
    serverChain: ContentVersion[],
    hash: string | null,
  ): Promise<void> {
    const chain = [...serverChain];
    const tip = tipOf(chain);
    if (!tip || tip.hash !== hash) {
      chain.push({
        id: `v${chain.length + 1}`,
        parentIds: tip ? [tip.id] : [],
        hash,
        timestamp: tip?.timestamp ?? new Date().toISOString(),
      });
    }

    const relPath = this.relativePathHelper.toRelativePath(mdPath);
    const contentId =
      sidecar?.contentId ??
      this.idAllocator.findIdByFile(relPath) ??
      (await this.idAllocator.assignIdToFile(relPath));

    await this.versionStore.write(mdPath, {
      contentId,
      chain,
      source: {
        serverUrl: this.subscription.serverUrl,
        serverChannelId: this.subscription.serverChannelId,
      },
      lastPublishedVersionId: chain[chain.length - 1].id,
    });
  }

  // ─── Publishing local changes ─────────────────────────────────────────────

  private publishIfNeeded(): Promise<void> {
    if (this.stopRequested) return Promise.resolve();
    this.queuedPublish ??= this.queue.run(async () => {
      this.queuedPublish = undefined;
      try {
        await this.changeDetector.scanAll();
        for (const mdPath of this.listTrackedFiles()) {
          if (this.stopRequested) return;
          await this.publishFile(mdPath);
        }
      } catch (err) {
        if (this.stopRequested) return;
        // Usually the server is unreachable; the next cycle retries everything.
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`[sync] publish error: ${message}`);
        this.emitStatus({ state: "error", message, context: "publish" });
      }
    });
    return this.queuedPublish;
  }

  /** Paths of all .md files with a sidecar, including files that have been deleted. */
  private listTrackedFiles(): string[] {
    const results: string[] = [];
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const absPath = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(absPath);
        else if (entry.name.endsWith(".md.res-version.json") && !entry.name.startsWith(".")) {
          results.push(absPath.replace(/\.res-version\.json$/, ""));
        }
      }
    };
    walk(this.contentRoot());
    return results;
  }

  private async publishFile(mdPath: string): Promise<void> {
    const sidecar = this.versionStore.read(mdPath);
    const tip = tipOf(sidecar?.chain);
    if (!sidecar || !tip) return;
    const synced = this.syncedVersion(sidecar);
    if (synced?.id === tip.id) return;

    const deleted = tip.hash === null;
    if (deleted && (!this.subscription.syncDeletions || !synced)) return;

    let content = "";
    if (!deleted) {
      try {
        content = fs.readFileSync(mdPath, "utf-8");
      } catch {
        return; // removed since the scan; the next cycle handles it
      }
      if (VersionStore.hashFile(mdPath) !== tip.hash) return; // still being edited
    }

    const filename = path.relative(this.contentRoot(), mdPath);
    const publishReq: PublishRequest = {
      filename,
      content,
      localVersionChain: sidecar.chain,
      baseHash: synced?.hash ?? null,
      deleted: deleted || undefined,
    };
    const result = await this.withAbort(REQUEST_TIMEOUT_MS, async (signal) => {
      const response = await fetch(this.channelUrl("publish"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify(publishReq),
        signal,
      });
      if (!response.ok) {
        this.logger.error(`[sync] publish failed: ${response.status} for ${filename}`);
        this.emitStatus({
          state: "error",
          message: `${filename}: ${response.status}`,
          context: "publish",
        });
        return undefined;
      }
      return (await response.json()) as PublishResponse;
    });
    if (!result) return;

    if (deleted && result.serverVersionChain.length === 0) {
      await this.markSynced(mdPath, sidecar, sidecar.chain, null);
      this.logger.info(`[sync] published deletion of ${filename}`);
    } else if (!deleted && result.content === content) {
      await this.markSynced(mdPath, sidecar, result.serverVersionChain, tip.hash);
      this.logger.info(`[sync] published ${filename}`);
    } else {
      await this.applyServerContent(
        { filename, content: result.content, versionChain: result.serverVersionChain },
        tip.id,
      );
    }
  }

  // ─── Utility ──────────────────────────────────────────────────────────────

  private emitStatus(status: SyncClientStatus): void {
    this.subscription.onStatusChange?.(status);
  }

  /** Wait, or return early when stop() is called. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const signal = this.stopController.signal;
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done);
    });
  }
}

// ─── Sync daemon (multiple subscriptions) ───────────────────────────────────

const SYNC_PID_FILE = ".res-sync.pid";
const SYNC_STATUS_FILE = ".res-sync-status.json";

export interface SyncDaemonStatus {
  pid: number;
  startedAt: string;
  lastHeartbeatAt: string;
  subscriptions: Array<{
    serverUrl: string;
    serverChannelId: string;
    localChannelId: string;
    status: "connecting" | "connected" | "error";
    lastError?: string;
  }>;
}

export function getSyncDaemonPidPath(reservoirDir: string): string {
  return path.join(path.resolve(reservoirDir), SYNC_PID_FILE);
}

export function getSyncDaemonStatusPath(reservoirDir: string): string {
  return path.join(path.resolve(reservoirDir), SYNC_STATUS_FILE);
}

export function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readPidFile(pidPath: string): number | null {
  if (!fs.existsSync(pidPath)) return null;
  const parsed = parseInt(fs.readFileSync(pidPath, "utf-8").trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function getSyncDaemonStatus(reservoirDir: string): { running: boolean; pid?: number } {
  const pidPath = getSyncDaemonPidPath(reservoirDir);
  const pid = readPidFile(pidPath);
  if (!pid || !isProcessRunning(pid)) {
    return { running: false };
  }
  return { running: true, pid };
}

export async function startSyncDaemon(reservoirDir: string): Promise<void> {
  const absDir = path.resolve(reservoirDir);
  const existing = getSyncDaemonStatus(absDir);
  // A leftover PID file can name our own PID, notably after a container restart.
  if (existing.running && existing.pid && existing.pid !== process.pid) {
    throw new Error(`Sync daemon already running (pid ${existing.pid})`);
  }

  // Write PID file
  const pidPath = getSyncDaemonPidPath(absDir);
  fs.writeFileSync(pidPath, `${process.pid}\n`, "utf-8");

  const { readSyncConfig } = await import("./sync-config");

  const config = readSyncConfig(absDir);
  const clients: SyncClient[] = [];

  try {
    for (const sub of config.subscriptions) {
      const client = new SyncClient(absDir, {
        serverUrl: sub.serverUrl,
        serverChannelId: sub.serverChannelId,
        localChannelId: sub.localChannelId,
        secret: sub.secret,
        syncDeletions: sub.syncDeletions,
      });
      clients.push(client);
      await client.start();
    }

    // Write status
    writeSyncStatus(absDir, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      lastHeartbeatAt: new Date().toISOString(),
    });

    // Keep alive until SIGINT/SIGTERM
    await waitForSignal(() => {
      clearPidFile(pidPath);
    });
  } finally {
    for (const client of clients) {
      await client.stop();
    }
  }
}

export function stopSyncDaemon(reservoirDir: string): { stopped: boolean; message: string; pid?: number } {
  const absDir = path.resolve(reservoirDir);
  const pidPath = getSyncDaemonPidPath(absDir);
  const pid = readPidFile(pidPath);

  if (!pid) {
    return { stopped: false, message: "Sync daemon is not running" };
  }

  if (!isProcessRunning(pid)) {
    clearPidFile(pidPath);
    return { stopped: false, message: "Sync daemon is not running" };
  }

  if (pid === process.pid) {
    const statusPath = getSyncDaemonStatusPath(absDir);
    if (fs.existsSync(statusPath)) {
      const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
      if (status.pid === process.pid) {
        process.emit("SIGTERM");
      }
    }
  } else {
    process.kill(pid, "SIGTERM");
  }

  clearPidFile(pidPath);
  return { stopped: true, pid, message: `Stopped sync daemon (pid ${pid})` };
}

// ─── Internal helpers ───────────────────────────────────────────────────────

interface SyncDaemonStatusFile {
  pid: number;
  startedAt: string;
  lastHeartbeatAt: string;
}

function writeSyncStatus(reservoirDir: string, status: SyncDaemonStatusFile): void {
  const statusPath = getSyncDaemonStatusPath(reservoirDir);
  fs.writeFileSync(statusPath, JSON.stringify(status, null, 2), "utf-8");
}

function clearPidFile(pidPath: string): void {
  try {
    if (fs.existsSync(pidPath)) {
      fs.unlinkSync(pidPath);
    }
  } catch {
    // ignore
  }
}

function waitForSignal(onShutdown: () => void): Promise<void> {
  return new Promise((resolve) => {
    const shutdown = (): void => {
      onShutdown();
      resolve();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  });
}
