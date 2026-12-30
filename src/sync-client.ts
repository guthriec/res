import * as fs from "fs";
import * as path from "path";
import { ChannelControllerImpl } from "./channel-controller";
import { ChangeDetector } from "./change-detector";
import { ContentIdAllocator } from "./content-id-allocator";
import { VersionStore, type VersionSidecar, type ContentVersion, type SyncSource } from "./version-store";
import { UnsafeAutoMerge, type MergeStrategy } from "./merge-strategy";
import { Logger } from "./logger";
import { RelativePathHelper } from "./relative-path-helper";
import { SerialQueue, hashContent, resolveSyncPath, tipOf } from "./sync-common";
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
/** Last synced text of each file, named by content ID. Needed to merge line by line. */
const SYNC_BASE_DIR = ".res/sync-base";
/** How often to merge and resend a file in one cycle if others keep changing it. */
const MAX_PUBLISH_ATTEMPTS = 3;

/** Whether nothing exists at a path. False if we can't tell, such as in an unreadable folder. */
function isMissing(target: string): boolean {
  try {
    fs.lstatSync(target);
    return false;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/** A path as a case-insensitive disk would compare it. */
function foldPath(target: string): string {
  return target.normalize().toLowerCase();
}

function isSameFile(a: string, b: string): boolean {
  try {
    const [statA, statB] = [fs.statSync(a), fs.statSync(b)];
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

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
 * - both changed → merge line by line against the last synced text, and publish
 *   the result; where the same lines changed, the last writer wins by edit time
 * - one side deleted while the other edited → the edit wins
 */
export class SyncClient {
  private readonly reservoirDir: string;
  private readonly subscription: SyncClientSubscription;
  private readonly channelController: ChannelControllerImpl;
  private readonly idAllocator: ContentIdAllocator;
  private readonly versionStore: VersionStore;
  private readonly changeDetector: ChangeDetector;
  private readonly mergeStrategy: MergeStrategy = new UnsafeAutoMerge();
  private readonly logger: Logger;
  private readonly relativePathHelper: RelativePathHelper;
  /** Pulls, server events and publishes all touch the same files, so run them one at a time. */
  private readonly queue = new SerialQueue();

  /**
   * Files in sync with the server when last seen, by filename. Deleting or moving a folder takes the
   * sidecars with it, so this is the only trace of the files that were there. An entry stays until
   * the server has answered its deletion. Use through `known`.
   */
  private knownFiles = new Map<string, VersionSidecar>();
  /** The content root that the filenames in `knownFiles` are relative to. */
  private knownRoot: string | undefined;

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
        if (this.isUnpublishedMove(update.filename)) await this.reconcileRemovedPaths();
        if (this.isUnpublishedMove(update.filename)) return;
        if (this.isGone(update.filename)) {
          const unchanged = this.isKnownVersion(update);
          await this.reconcileRemovedPaths();
          if (unchanged && this.subscription.syncDeletions) return; // a late event for what we deleted
        }
        await this.applyServerContent(update);
      } else if (event === "content-deleted") {
        const { filename } = JSON.parse(data) as ContentDeletedEvent;
        if (this.isUnpublishedMove(filename)) return;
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
      // Before looking at the server, which still has moved files under their old names.
      await this.reconcileRemovedPaths();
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
      const mappings = this.idAllocator.loadMappings();
      for (const item of items) {
        // Deleted here, but the server has not accepted that yet; the next cycle tries again.
        if (this.isGone(item.filename) && this.isKnownVersion(item)) continue;
        try {
          if (this.isUnpublishedMove(item.filename, mappings)) continue;
          await this.applyServerContent(item);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`[sync] failed to apply ${item.filename}: ${message}`);
        }
      }
      await this.applyMissingFiles(new Set(items.map((item) => item.filename)));
      this.rememberSyncedFiles();
      this.logger.info(`[sync] pulled ${items.length} items in ${Date.now() - start}ms`);
    });
  }

  /** Delete local files that were synced before but no longer exist on the server. */
  private async applyMissingFiles(serverFilenames: Set<string>): Promise<void> {
    if (!this.subscription.syncDeletions) return;
    const missing: string[] = [];
    const mappings = this.idAllocator.loadMappings();
    const spellings = new Map([...serverFilenames].map((name) => [foldPath(name), name]));
    for (const mdPath of this.listTrackedFiles()) {
      const filename = path.relative(this.contentRoot(), mdPath);
      if (serverFilenames.has(filename) || !fs.existsSync(mdPath)) continue;
      const spelling = spellings.get(foldPath(filename));
      if (spelling && isSameFile(path.join(this.contentRoot(), spelling), mdPath)) continue;
      const sidecar = this.versionStore.read(mdPath);
      if (!sidecar || !this.syncedVersion(sidecar)) continue;
      if (this.movedFrom(mdPath, sidecar, mappings)) continue; // not published under this name yet
      missing.push(filename);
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
    fs.rmSync(this.basePath(sidecar.contentId), { force: true });
    this.known.delete(filename);
    this.logger.info(`[sync] deleted ${filename}`);
  }

  /**
   * Bring a local file in line with the server's copy, keeping any local edit.
   * If both changed, the file ends up with the merged text, recorded as a local
   * edit on top of the server's version so that it gets published.
   */
  private async applyServerContent(item: SyncContentItem): Promise<void> {
    const mdPath = resolveSyncPath(this.contentRoot(), item.filename);
    await this.changeDetector.scanFile(mdPath);

    const serverHash = hashContent(item.content);
    const serverTip = tipOf(item.versionChain);
    const sidecar = this.versionStore.read(mdPath);
    const localTip = tipOf(sidecar?.chain);

    if (sidecar && localTip) {
      const synced = this.syncedVersion(sidecar);
      const locallyChanged = synced?.id !== localTip.id;

      // A delayed event can describe a version we have already moved past.
      const syncedIndex = synced ? sidecar.chain.indexOf(synced) : -1;
      const itemIndex = item.versionChain.length - 1;
      const seen = itemIndex < syncedIndex ? sidecar.chain[itemIndex] : undefined;
      if (seen && serverTip && seen.hash === serverTip.hash && seen.timestamp === serverTip.timestamp) {
        return;
      }

      if (localTip.hash === serverHash) {
        if (locallyChanged || this.readBase(sidecar) === null) {
          await this.markSynced(mdPath, sidecar, item.versionChain, serverHash, item.content);
        }
        return;
      }

      if (locallyChanged && localTip.hash !== null) {
        if (synced?.hash === serverHash) return; // only we changed it; publish will send it
        await this.mergeServerContent(mdPath, item, sidecar, localTip);
        return;
      }
      if (locallyChanged && this.subscription.syncDeletions && synced?.hash === serverHash) {
        return; // we deleted it and the server has not changed; publish will send the deletion
      }
    }

    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    fs.writeFileSync(mdPath, item.content);
    await this.markSynced(mdPath, sidecar, item.versionChain, serverHash, item.content);
    this.logger.info(`[sync] updated ${item.filename}`);
  }

  /** Combine a local edit with a different edit from the server. */
  private async mergeServerContent(
    mdPath: string,
    item: SyncContentItem,
    sidecar: VersionSidecar,
    localTip: ContentVersion,
  ): Promise<void> {
    const localContent = fs.readFileSync(mdPath, "utf-8");
    const serverHash = hashContent(item.content);
    const serverTip = tipOf(item.versionChain) ?? {
      id: "v0",
      parentIds: [],
      hash: serverHash,
      timestamp: new Date(0).toISOString(),
    };
    const base = this.readBase(sidecar);
    // Without the last synced text, this keeps the newer file whole.
    const merged = this.mergeStrategy.merge({
      ancestor: this.syncedVersion(sidecar) ?? null,
      ours: serverTip,
      theirs: localTip,
      ancestorContent: base,
      oursContent: item.content,
      theirsContent: localContent,
    });

    if (merged !== localContent) fs.writeFileSync(mdPath, merged);
    const mergedHash = hashContent(merged);
    const mergedTime = Math.max(Date.parse(localTip.timestamp), Date.parse(serverTip.timestamp) + 1);
    await this.markSynced(
      mdPath,
      sidecar,
      item.versionChain,
      serverHash,
      item.content,
      mergedHash === serverHash
        ? undefined
        : { hash: mergedHash, timestamp: new Date(mergedTime).toISOString() },
    );
    this.logger.info(
      base === null
        ? `[sync] conflict on ${item.filename}: no common version to merge from, kept the newer file`
        : `[sync] merged local and server edits to ${item.filename}`,
    );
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

  private source(): SyncSource {
    const { serverUrl, serverChannelId } = this.subscription;
    return { serverUrl, serverChannelId };
  }

  private basePath(contentId: string): string {
    return path.join(this.reservoirDir, SYNC_BASE_DIR, contentId);
  }

  /** The last synced text, or null if it is missing or not what was last synced. */
  private readBase(sidecar: VersionSidecar): string | null {
    const synced = this.syncedVersion(sidecar);
    try {
      const base = fs.readFileSync(this.basePath(sidecar.contentId), "utf-8");
      return synced && hashContent(base) === synced.hash ? base : null;
    } catch {
      return null;
    }
  }

  /**
   * Adopt the server's history for a file whose agreed content has the given
   * hash and text (both null for an agreed deletion). `localEdit` records an
   * unpublished local version on top.
   */
  private async markSynced(
    mdPath: string,
    sidecar: VersionSidecar | null,
    serverChain: ContentVersion[],
    hash: string | null,
    content: string | null,
    localEdit?: { hash: string; timestamp: string },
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
    const synced = chain[chain.length - 1];
    if (localEdit) {
      chain.push({ id: `v${chain.length + 1}`, parentIds: [synced.id], ...localEdit });
    }

    const relPath = this.relativePathHelper.toRelativePath(mdPath);
    const contentId =
      sidecar?.contentId ??
      this.idAllocator.findIdByFile(relPath) ??
      (await this.idAllocator.assignIdToFile(relPath));

    const basePath = this.basePath(contentId);
    if (content === null) {
      fs.rmSync(basePath, { force: true });
    } else {
      fs.mkdirSync(path.dirname(basePath), { recursive: true });
      fs.writeFileSync(basePath, content);
    }

    const updated: VersionSidecar = {
      contentId,
      chain,
      source: { ...this.source(), path: relPath },
      lastPublishedVersionId: synced.id,
    };
    await this.versionStore.write(mdPath, updated);
    const filename = path.relative(this.contentRoot(), mdPath);
    if (hash === null) this.known.delete(filename);
    else this.known.set(filename, updated);
  }

  // ─── Publishing local changes ─────────────────────────────────────────────

  private publishIfNeeded(): Promise<void> {
    if (this.stopRequested) return Promise.resolve();
    this.queuedPublish ??= this.queue.run(async () => {
      this.queuedPublish = undefined;
      try {
        await this.reconcileRemovedPaths();
        await this.changeDetector.scanAll();
        for (const mdPath of this.listTrackedFiles()) {
          if (this.stopRequested) return;
          for (let i = 0; i < MAX_PUBLISH_ATTEMPTS && (await this.publishFile(mdPath)); i++);
        }
        this.rememberSyncedFiles();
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

  // ─── Moved and deleted folders ────────────────────────────────────────────

  /** Files last seen in sync. Starts over if the channel's content root changes. */
  private get known(): Map<string, VersionSidecar> {
    const root = this.contentRoot();
    if (root !== this.knownRoot) {
      this.knownRoot = root;
      this.knownFiles = new Map();
    }
    return this.knownFiles;
  }

  /** Add the files that were already in sync. Files that have vanished stay, to be reconciled. */
  private rememberSyncedFiles(): void {
    for (const mdPath of this.listTrackedFiles()) {
      const sidecar = this.versionStore.read(mdPath);
      if (!sidecar || !fs.existsSync(mdPath) || !this.syncedVersion(sidecar)) continue;
      this.known.set(path.relative(this.contentRoot(), mdPath), sidecar);
    }
  }

  /** Whether a file we had in sync has disappeared together with its sidecar. */
  private isGone(filename: string): boolean {
    if (!this.known.has(filename)) return false;
    const mdPath = path.join(this.contentRoot(), filename);
    return isMissing(mdPath) && isMissing(VersionStore.sidecarPath(mdPath));
  }

  /** Whether the server's copy is the one we last had in sync. */
  private isKnownVersion(item: SyncContentItem): boolean {
    const sidecar = this.known.get(item.filename);
    return !!sidecar && this.syncedVersion(sidecar)?.hash === hashContent(item.content);
  }

  /** Where a file was before it was moved or copied here with its sidecar, relative to the reservoir. */
  private movedFrom(
    mdPath: string,
    sidecar: VersionSidecar,
    mappings: Record<string, string>,
  ): string | undefined {
    const relPath = this.relativePathHelper.toRelativePath(mdPath);
    const recorded = sidecar.source?.path;
    if (recorded !== undefined) {
      return recorded.normalize() === relPath.normalize() ? undefined : recorded;
    }
    // Sidecars from older versions have no path. The ID map does, without surrounding spaces.
    const mapped = mappings[sidecar.contentId];
    return mapped?.normalize() === relPath.trim().normalize() ? undefined : mapped;
  }

  /**
   * Whether the file at this name was moved here and not published yet. Its sidecar describes the
   * old name, so the server's copy of this name must not be applied to it.
   */
  private isUnpublishedMove(
    filename: string,
    mappings: Record<string, string> = this.idAllocator.loadMappings(),
  ): boolean {
    const mdPath = resolveSyncPath(this.contentRoot(), filename);
    const sidecar = this.versionStore.read(mdPath);
    if (!sidecar || !fs.existsSync(mdPath)) return false;
    const relPath = this.relativePathHelper.toRelativePath(mdPath);
    const from = this.movedFrom(mdPath, sidecar, mappings);
    // The same file under another spelling, on a case-insensitive disk, was not moved.
    return from !== undefined && !(
      foldPath(from) === foldPath(relPath) && isSameFile(path.join(this.reservoirDir, from), mdPath)
    );
  }

  /**
   * Handle files that were moved or deleted together with their sidecars, which is what happens to
   * everything inside a folder.
   *
   * A sidecar that arrived with a moved file says it is in sync, but the server has never heard of
   * the new name. Left alone, the file would never be published and would look deleted by the server.
   *
   * Anything the server refuses is left as it was, to try again next time. If the server can't be
   * reached this throws.
   */
  private async reconcileRemovedPaths(): Promise<void> {
    const root = this.contentRoot();
    const knownBefore = this.known.size;
    const mappings = this.idAllocator.loadMappings();
    const waiting = new Set<string>();
    for (const mdPath of this.listTrackedFiles()) {
      const sidecar = this.versionStore.read(mdPath);
      if (!sidecar || !fs.existsSync(mdPath)) continue;
      const originalPath = this.movedFrom(mdPath, sidecar, mappings);
      if (!originalPath) continue;

      const original = path.join(this.reservoirDir, originalPath);
      const filename = path.relative(root, original);
      const inChannel = !filename.startsWith("..") && !path.isAbsolute(filename);
      // If the original is still there, this is a copy.
      const oldName = inChannel && isMissing(original) ? filename : undefined;
      const done = await this.publishMoved(mdPath, sidecar, oldName);
      if (!done && oldName) waiting.add(oldName);
    }

    const gone = [...this.known].filter(([filename]) => !waiting.has(filename) && this.isGone(filename));
    if (gone.length > 0 && gone.length === knownBefore) {
      this.logger.error(`[sync] all ${gone.length} synced files disappeared; not deleting them on the server`);
      // Forget them, or they would be deleted as soon as one new file appears.
      for (const [filename] of gone) this.known.delete(filename);
      return;
    }
    for (const [filename, sidecar] of gone) await this.publishRemoval(filename, sidecar);
  }

  /**
   * Publish a moved or copied file under its new name and, if it was moved, delete the old name.
   * The old name is only deleted once the server has the text under the new one. Returns false if
   * the server refused.
   */
  private async publishMoved(
    mdPath: string,
    moved: VersionSidecar,
    oldName: string | undefined,
  ): Promise<boolean> {
    let content: string;
    try {
      content = fs.readFileSync(mdPath, "utf-8");
    } catch {
      return false;
    }
    const filename = path.relative(this.contentRoot(), mdPath);
    // On a case-insensitive server both names are one file, so deleting last would delete the new one.
    const removeFirst = oldName !== undefined && foldPath(oldName) === foldPath(filename);
    if (removeFirst && !(await this.publishRemoval(oldName, moved))) return false;

    const sidecar = await this.startHistory(mdPath, content, moved);
    const result = await this.sendPublish({
      filename,
      content,
      localVersionChain: sidecar.chain,
      baseHash: this.syncedVersion(sidecar)?.hash ?? null,
    });
    if (!result) return false;

    const accepted = result.content === content;
    if (oldName !== undefined && !removeFirst) {
      if (accepted) {
        if (!(await this.publishRemoval(oldName, moved))) return false;
      } else {
        // Someone else changed the file at the new name, and merging may drop some of our text.
        this.logger.info(`[sync] keeping ${oldName}: ${filename} was also changed on the server`);
        this.known.delete(oldName);
      }
    }

    await this.versionStore.write(mdPath, sidecar);
    if (accepted) {
      await this.markSynced(mdPath, sidecar, result.serverVersionChain, hashContent(content), content);
      this.logger.info(`[sync] published ${filename}`);
    } else {
      await this.applyServerContent({
        filename,
        content: result.content,
        versionChain: result.serverVersionChain,
      });
    }
    return true;
  }

  /**
   * A new history for a file that was moved to this path. If another file was synced here before, the
   * moved file is an edit of that one.
   */
  private async startHistory(
    mdPath: string,
    content: string,
    moved: VersionSidecar,
  ): Promise<VersionSidecar> {
    const contentId = await this.idAllocator.assignIdToFile(this.relativePathHelper.toRelativePath(mdPath));
    const hash = hashContent(content);
    const timestamp = new Date(Math.min(fs.statSync(mdPath).mtimeMs, Date.now())).toISOString();

    let replaced: string | undefined;
    if (contentId !== moved.contentId) {
      try {
        replaced = fs.readFileSync(this.basePath(contentId), "utf-8");
      } catch {
        // Nothing was synced here before.
      }
    }
    if (replaced === undefined) {
      return { contentId, chain: [{ id: "v1", parentIds: [], hash, timestamp }] };
    }
    return {
      contentId,
      chain: [
        { id: "v1", parentIds: [], hash: hashContent(replaced), timestamp: new Date(0).toISOString() },
        { id: "v2", parentIds: ["v1"], hash, timestamp },
      ],
      source: this.source(),
      lastPublishedVersionId: "v1",
    };
  }

  /**
   * Delete a file on the server, unless it has been edited there since. Returns false if the server
   * refused.
   */
  private async publishRemoval(filename: string, sidecar: VersionSidecar): Promise<boolean> {
    const synced = this.syncedVersion(sidecar);
    if (this.subscription.syncDeletions && synced) {
      const result = await this.sendPublish({
        filename,
        content: "",
        localVersionChain: sidecar.chain,
        baseHash: synced.hash,
        deleted: true,
      });
      if (!result) return false;
      if (result.serverVersionChain.length === 0) {
        fs.rmSync(this.basePath(sidecar.contentId), { force: true });
        this.logger.info(`[sync] published deletion of ${filename}`);
      } else {
        this.logger.info(`[sync] keeping ${filename}: deleted here but edited on the server`);
      }
    }
    this.known.delete(filename);
    return true;
  }

  /**
   * Paths of all .md files with a sidecar, including files that have been deleted.
   *
   * On a case-insensitive disk, renaming `recipes` to `Recipes` leaves the same files under both
   * names. Keep using the name they were synced under, so the server doesn't get a second copy.
   */
  private listTrackedFiles(): string[] {
    const results: string[] = [];
    const mapped = Object.values(this.idAllocator.loadMappings());
    const exact = new Set(mapped);
    const spellings = new Map(mapped.map((relPath) => [foldPath(relPath), relPath]));
    const syncedSpelling = (mdPath: string): string => {
      const relPath = this.relativePathHelper.toRelativePath(mdPath).trim();
      const spelling = spellings.get(foldPath(relPath));
      if (!spelling || exact.has(relPath)) return mdPath;
      const candidate = path.join(this.reservoirDir, spelling);
      return isSameFile(candidate, mdPath) ? candidate : mdPath;
    };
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
          results.push(syncedSpelling(absPath.replace(/\.res-version\.json$/, "")));
        }
      }
    };
    walk(this.contentRoot());
    return results;
  }

  /**
   * Publish one file if it has unsynced changes. Returns true when the server
   * had a newer copy that was merged in, so the result still needs publishing.
   */
  private async publishFile(mdPath: string): Promise<boolean> {
    const sidecar = this.versionStore.read(mdPath);
    const tip = tipOf(sidecar?.chain);
    if (!sidecar || !tip) return false;
    const synced = this.syncedVersion(sidecar);
    if (synced?.id === tip.id) return false;

    const deleted = tip.hash === null;
    if (deleted && (!this.subscription.syncDeletions || !synced)) return false;

    let content = "";
    if (!deleted) {
      try {
        content = fs.readFileSync(mdPath, "utf-8");
      } catch {
        return false; // removed since the scan; the next cycle handles it
      }
      if (VersionStore.hashFile(mdPath) !== tip.hash) return false; // still being edited
    }

    const filename = path.relative(this.contentRoot(), mdPath);
    const publishReq: PublishRequest = {
      filename,
      content,
      localVersionChain: sidecar.chain,
      baseHash: synced?.hash ?? null,
      deleted: deleted || undefined,
    };
    const result = await this.sendPublish(publishReq);
    if (!result) return false;

    if (deleted && result.serverVersionChain.length === 0) {
      await this.markSynced(mdPath, sidecar, sidecar.chain, null, null);
      this.logger.info(`[sync] published deletion of ${filename}`);
    } else if (!deleted && result.content === content) {
      await this.markSynced(mdPath, sidecar, result.serverVersionChain, tip.hash, content);
      this.logger.info(`[sync] published ${filename}`);
    } else {
      await this.applyServerContent({
        filename,
        content: result.content,
        versionChain: result.serverVersionChain,
      });
      return true;
    }
    return false;
  }

  /** Returns undefined, and reports the error, if the server refuses the request. */
  private async sendPublish(publishReq: PublishRequest): Promise<PublishResponse | undefined> {
    return this.withAbort(REQUEST_TIMEOUT_MS, async (signal) => {
      const response = await fetch(this.channelUrl("publish"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify(publishReq),
        signal,
      });
      if (!response.ok) {
        const { filename } = publishReq;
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
