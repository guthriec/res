import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import * as url from "url";
import { ChannelControllerImpl } from "./channel-controller";
import { ContentIdAllocator } from "./content-id-allocator";
import { VersionStore, type ContentVersion } from "./version-store";
import { createDirectoryWatcher } from "./file-watcher";
import { Logger } from "./logger";
import { SerialQueue, hashContent, isNewer, resolveSyncPath, tipOf } from "./sync-common";
import type {
  PublishRequest,
  PublishResponse,
  SyncContentResponse,
  SyncContentItem,
  SseEvent,
} from "./sync-protocol";

const API_PREFIX = "/api/v1";

export interface SyncServerConfig {
  port: number;
  host?: string;
  /** Optional shared secret for Authorization: Bearer <secret> on all requests. */
  secret?: string;
}

export class SyncServer {
  private readonly reservoirDir: string;
  private readonly channelController: ChannelControllerImpl;
  private readonly idAllocator: ContentIdAllocator;
  private readonly versionStore: VersionStore;
  /** Publishes read, compare and write files, so run them one at a time. */
  private readonly publishQueue = new SerialQueue();
  private readonly logger: Logger;
  private httpServer: http.Server | undefined;
  private readonly sseClients: Map<string, Set<http.ServerResponse>>;
  private cleanupWatcher: (() => void) | undefined;
  private secret: string | undefined;

  constructor(reservoirDir: string) {
    this.reservoirDir = path.resolve(reservoirDir);
    this.channelController = new ChannelControllerImpl(this.reservoirDir);
    this.idAllocator = ContentIdAllocator.forReservoir(this.reservoirDir);
    this.versionStore = new VersionStore(this.reservoirDir);
    this.logger = Logger.fromEnvironment();
    this.sseClients = new Map();
  }

  async start(config: SyncServerConfig): Promise<void> {
    const host = config.host ?? "127.0.0.1";
    this.secret = config.secret;

    this.httpServer = http.createServer((req, res) => this.handleRequest(req, res));

    return new Promise((resolve) => {
      this.httpServer!.listen(config.port, host, () => {
        this.logger.info(`[sync-server] listening on ${host}:${config.port}`);

        // Start watching shared channel directories for local edits
        this.startWatchingSharedChannels();

        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    // Close all SSE connections
    for (const clients of this.sseClients.values()) {
      for (const client of clients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
    }
    this.sseClients.clear();

    if (this.cleanupWatcher) {
      this.cleanupWatcher();
      this.cleanupWatcher = undefined;
    }

    return new Promise((resolve) => {
      if (this.httpServer) {
        this.httpServer.close(() => resolve());
        this.httpServer = undefined;
      } else {
        resolve();
      }
    });
  }

  // ─── Request routing ──────────────────────────────────────────────────────

  private addCorsHeaders(res: http.ServerResponse): void {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Max-Age", "86400");
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.addCorsHeaders(res);

    const parsed = url.parse(req.url ?? "", true);
    const method = req.method ?? "GET";
    const pathname = parsed.pathname ?? "";

    // Handle CORS preflight
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Auth check
    if (this.secret && !this.isAuthorized(req)) {
      this.writeJson(res, 401, { error: "unauthorized" });
      return;
    }


    try {
      if (!pathname.startsWith(API_PREFIX)) {
        this.writeJson(res, 404, { error: "not found" });
        return;
      }

      const route = pathname.slice(API_PREFIX.length);

      // GET /channels
      if (route === "/channels" && method === "GET") {
        this.handleListChannels(res);
        return;
      }

      // Extract channelId from routes
      const contentMatch = route.match(/^\/channels\/([^/]+)\/content$/);
      const eventsMatch = route.match(/^\/channels\/([^/]+)\/events$/);
      const publishMatch = route.match(/^\/channels\/([^/]+)\/publish$/);

      if (contentMatch && method === "GET") {
        this.handleGetChannelContent(contentMatch[1], res);
        return;
      }

      if (eventsMatch && method === "GET") {
        this.handleSseSubscribe(eventsMatch[1], res);
        return;
      }

      if (publishMatch && method === "POST") {
        const body = (await readJsonBody(req)) as PublishRequest;
        await this.publishQueue.run(() => this.handlePublish(publishMatch[1], body, res));
        return;
      }

      // Log unmatched routes for debugging
      this.logger.debug(`[sync-server] unmatched route: ${method} ${pathname}`);
      this.writeJson(res, 404, { error: "not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[sync-server] request error: ${message}`);
      this.writeJson(res, 500, { error: message });
    }
  }

  /**
   * Log all shared channels for debugging.
   */
  private logChannelState(resource: string, channelId: string): void {
    try {
      const channel = this.channelController.viewChannel(channelId);
      this.logger.info(
        `[sync-server] ${resource}: channel "${channelId}" shared=${channel.shared === true}`,
      );
    } catch {
      this.logger.info(`[sync-server] ${resource}: channel "${channelId}" NOT FOUND`);
    }
  }

  // ─── Route handlers ───────────────────────────────────────────────────────

  private handleListChannels(res: http.ServerResponse): void {
    const channels = this.channelController
      .listChannels()
      .filter((c) => c.shared === true)
      .map((c) => ({ id: c.id, name: c.name }));
    this.writeJson(res, 200, channels);
  }

  private collectMdFiles(dir: string, baseDir: string): SyncContentItem[] {
    const items: SyncContentItem[] = [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return items;
    }
    for (const entry of entries) {
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        items.push(...this.collectMdFiles(absPath, baseDir));
      } else if (entry.name.endsWith(".md") && !entry.name.endsWith(".res-version.json")) {
        const content = fs.readFileSync(absPath, "utf-8");
        const filename = path.relative(baseDir, absPath);
        items.push({ filename, content, versionChain: this.currentChain(absPath) });
      }
    }
    return items;
  }

  private handleGetChannelContent(channelId: string, res: http.ServerResponse): void {
    if (!this.isChannelShared(channelId)) {
      this.logChannelState("get-content", channelId);
      this.writeJson(res, 404, { error: "channel not found" });
      return;
    }

    const contentRoot = this.channelController.resolveChannelContentRoot(channelId);

    if (!fs.existsSync(contentRoot)) {
      this.writeJson(res, 200, { items: [] });
      return;
    }

    const items = this.collectMdFiles(contentRoot, contentRoot);
    this.writeJson(res, 200, { items });
  }

  private handleSseSubscribe(channelId: string, res: http.ServerResponse): void {
    if (!this.isChannelShared(channelId)) {
      this.logChannelState("sse-subscribe", channelId);
      this.writeJson(res, 404, { error: "channel not found" });
      return;
    }
    this.logger.info(`[sync-server] sse-subscribe: channel "${channelId}"`);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    // Track this client
    if (!this.sseClients.has(channelId)) {
      this.sseClients.set(channelId, new Set());
    }
    this.sseClients.get(channelId)!.add(res);

    // Send initial heartbeat
    this.sendSseMessage(res, "heartbeat", { timestamp: new Date().toISOString() });

    // Keep-alive heartbeat every 30s
    const heartbeat = setInterval(() => {
      try {
        this.sendSseMessage(res, "heartbeat", { timestamp: new Date().toISOString() });
      } catch {
        clearInterval(heartbeat);
      }
    }, 30000);

    // Cleanup on disconnect
    reqOnClose(res, () => {
      clearInterval(heartbeat);
      this.sseClients.get(channelId)?.delete(res);
      if (this.sseClients.get(channelId)?.size === 0) {
        this.sseClients.delete(channelId);
      }
    });
  }

  /**
   * Accept a client's edit or deletion.
   *
   * A change made on top of the server's current content is accepted. Otherwise
   * both sides changed, and the response carries the server's copy so that the
   * client, which has the last synced text, can merge and publish again. Older
   * clients can't merge, so for them the last writer wins by edit time.
   */
  private async handlePublish(
    channelId: string,
    publishReq: PublishRequest,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!this.isChannelShared(channelId)) {
      this.writeJson(res, 404, { error: "channel not found" });
      return;
    }

    if (!publishReq.filename || typeof publishReq.content !== "string") {
      this.writeJson(res, 400, { error: "filename and content are required" });
      return;
    }

    const { filename, content } = publishReq;
    const clientChain = publishReq.localVersionChain ?? [];
    let mdPath: string;
    try {
      mdPath = resolveSyncPath(this.channelController.resolveChannelContentRoot(channelId), filename);
    } catch {
      this.writeJson(res, 400, { error: "invalid filename" });
      return;
    }

    const respond = (merged: boolean, current: string, chain: ContentVersion[]): void => {
      const response: PublishResponse = {
        filename,
        merged,
        content: current,
        serverVersionChain: chain,
      };
      this.writeJson(res, 200, response);
    };

    const currentHash = VersionStore.hashFile(mdPath);
    const serverChain = currentHash === null ? [] : this.currentChain(mdPath);
    // Older clients don't send baseHash; assume they saw our copy if it is in their history.
    const basedOnCurrent =
      publishReq.baseHash !== undefined
        ? publishReq.baseHash === currentHash
        : clientChain.some((v) => v.hash === currentHash);

    if (publishReq.deleted) {
      if (currentHash !== null && !basedOnCurrent) {
        this.logger.info(`[sync-server] keeping ${filename}: deleted by a client but edited since`);
        respond(true, fs.readFileSync(mdPath, "utf-8"), serverChain);
        return;
      }
      fs.rmSync(mdPath, { force: true });
      fs.rmSync(VersionStore.sidecarPath(mdPath), { force: true });
      this.pushSseEvent(channelId, { type: "content-deleted", data: { channelId, filename } });
      respond(true, "", []);
      return;
    }

    const hash = hashContent(content);
    if (hash === currentHash) {
      respond(false, content, serverChain);
      return;
    }

    const clientTip = tipOf(clientChain);
    const clientMerges = publishReq.baseHash !== undefined;
    if (
      currentHash !== null &&
      !basedOnCurrent &&
      (clientMerges || !isNewer(clientTip, tipOf(serverChain)))
    ) {
      this.logger.info(`[sync-server] conflict on ${filename}: returning the server's copy`);
      respond(true, fs.readFileSync(mdPath, "utf-8"), serverChain);
      return;
    }

    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    fs.writeFileSync(mdPath, content);

    let chain: ContentVersion[];
    if (currentHash === null && clientTip?.hash === hash) {
      chain = clientChain;
    } else {
      // Keep the edit time (not the time it reached us) for later comparisons.
      const editedAt = Math.min((clientTip && Date.parse(clientTip.timestamp)) || Date.now(), Date.now());
      const serverTip = tipOf(serverChain);
      chain = [
        ...serverChain,
        {
          id: `v${serverChain.length + 1}`,
          parentIds: serverTip ? [serverTip.id] : [],
          hash,
          timestamp: new Date(editedAt).toISOString(),
        },
      ];
    }
    const relPath = path.relative(this.reservoirDir, mdPath);
    const contentId =
      this.versionStore.read(mdPath)?.contentId ??
      this.idAllocator.findIdByFile(relPath) ??
      (await this.idAllocator.assignIdToFile(relPath));
    await this.versionStore.write(mdPath, { contentId, chain });

    this.pushSseEvent(channelId, {
      type: "content-updated",
      data: { channelId, filename, content, versionChain: chain },
    });
    respond(true, content, chain);
  }

  /**
   * A file's version chain, ending with a version for what is on disk now even
   * if the file was edited directly on the server.
   */
  private currentChain(mdPath: string): ContentVersion[] {
    const chain = this.versionStore.read(mdPath)?.chain ?? [];
    const tip = tipOf(chain);
    const hash = VersionStore.hashFile(mdPath);
    if (hash === null || tip?.hash === hash) return chain;
    return [
      ...chain,
      {
        id: `v${chain.length + 1}`,
        parentIds: tip ? [tip.id] : [],
        hash,
        timestamp: new Date(Math.min(fs.statSync(mdPath).mtimeMs, Date.now())).toISOString(),
      },
    ];
  }

  // ─── SSE helpers ──────────────────────────────────────────────────────────

  private pushSseEvent(channelId: string, event: SseEvent): void {
    const clients = this.sseClients.get(channelId);
    if (!clients) return;

    const eventName = event.type;
    const payload = JSON.stringify(event.data);
    const message = `event: ${eventName}\ndata: ${payload}\n\n`;

    for (const client of clients) {
      try {
        client.write(message);
      } catch {
        clients.delete(client);
      }
    }
  }

  private sendSseMessage(res: http.ServerResponse, event: string, data: unknown): void {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private isChannelShared(channelId: string): boolean {
    try {
      const channel = this.channelController.viewChannel(channelId);
      return channel.shared === true;
    } catch {
      return false;
    }
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (!auth) return false;
    const parts = auth.split(" ");
    if (parts.length !== 2 || parts[0] !== "Bearer") return false;
    return parts[1] === this.secret;
  }


  private writeJson(res: http.ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }

  private scanDirForChanges(channelId: string, dir: string, baseDir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absPath = path.join(dir, entry.name);
      const relPath = path.relative(baseDir, absPath);

      if (entry.isDirectory()) {
        this.scanDirForChanges(channelId, absPath, baseDir);
        continue;
      }

      if (!entry.name.endsWith(".md") || entry.name.endsWith(".res-version.json")) continue;

      const sidecar = this.versionStore.read(absPath);
      if (!sidecar) continue;

      const tip = sidecar.chain[sidecar.chain.length - 1];
      const currentHash = VersionStore.hashFile(absPath);
      if (currentHash === null) {
        this.pushSseEvent(channelId, {
          type: "content-deleted",
          data: { channelId, filename: relPath },
        });
      } else if (tip && tip.hash !== currentHash) {
        const content = fs.readFileSync(absPath, "utf-8");
        this.pushSseEvent(channelId, {
          type: "content-updated",
          data: { channelId, filename: relPath, content, versionChain: this.currentChain(absPath) },
        });
      }
    }
  }

  private startWatchingSharedChannels(): void {
    const sharedChannels = this.channelController
      .listChannels()
      .filter((c) => c.shared === true);

    if (sharedChannels.length === 0) return;

    // Watch the reservoir content root for changes in shared channels.
    // This picks up local file edits and pushes SSE events.
    this.cleanupWatcher = createDirectoryWatcher(this.reservoirDir, () => {
      for (const channel of sharedChannels) {
        const contentRoot = this.channelController.resolveChannelContentRoot(channel.id);
        if (!fs.existsSync(contentRoot)) continue;

        this.scanDirForChanges(channel.id, contentRoot, contentRoot);
      }
    });
  }
}

// ─── Utilities ──────────────────────────────────────────────────────────────

function reqOnClose(res: http.ServerResponse, cb: () => void): void {
  res.on("close", cb);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const body = Buffer.concat(chunks).toString("utf-8");
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}
