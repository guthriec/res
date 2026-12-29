#!/usr/bin/env node
import { Command } from "commander";
import * as path from "path";
import { ReservoirImpl } from "./reservoir";
import { FetchMethod } from "./types";
import {
  getBackgroundFetchWorkerStatus,
  startBackgroundFetchWorker,
  stopBackgroundFetchWorker,
} from "./background-fetch-worker";
import {
  buildChannelAddConfig,
  buildChannelEditUpdates,
  ChannelAddCliOptions,
  ChannelEditCliOptions,
} from "./cli-channel-options";

const program = new Command();

program
  .name("res")
  .description("Reservoir – collect web content into local markdown directories")
  .version("0.1.0")
  .option("--dir <path>", "global reservoir directory override");

function getGlobalDir(): string | undefined {
  const opts = program.opts<{ dir?: string }>();
  if (opts.dir && opts.dir.trim().length > 0) {
    return opts.dir;
  }
  return undefined;
}

function loadReservoir(dir?: string): ReservoirImpl {
  if (dir && dir.trim().length > 0) {
    return new ReservoirImpl(path.resolve(dir)).load();
  }
  return ReservoirImpl.loadNearest(process.cwd());
}

function parseOptionalBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error(`Invalid boolean value '${value}'. Expected 'true' or 'false'.`);
}

function parseNonNegativeInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid ${name} value '${value}'. Expected a non-negative integer.`);
  }
  return parsed;
}

function parsePositiveNumber(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name} value '${value}'. Expected a positive number.`);
  }
  return parsed;
}

function parseRetainedByList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const values = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (values.length === 0) {
    return ["[global]"];
  }
  return values;
}

function parseFrontmatterUpdates(value: string): Record<string, string | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Invalid --updates value. Expected valid JSON object.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid --updates value. Expected JSON object.");
  }

  const updates: Record<string, string | null> = {};
  for (const [key, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new Error("Invalid --updates key. Keys must not be empty.");
    }

    if (rawValue === null) {
      updates[normalizedKey] = null;
      continue;
    }

    if (
      typeof rawValue === "string" ||
      typeof rawValue === "number" ||
      typeof rawValue === "boolean"
    ) {
      updates[normalizedKey] = String(rawValue);
      continue;
    }

    throw new Error(
      `Invalid --updates value for key '${normalizedKey}'. Expected string, number, boolean, or null.`,
    );
  }

  return updates;
}

function parseFrontmatterKeys(options: { key?: string[]; keys?: string }): string[] {
  const keys = new Set<string>();

  for (const key of options.key ?? []) {
    const normalized = key.trim();
    if (!normalized) {
      throw new Error("Invalid --key value. Keys must not be empty.");
    }
    keys.add(normalized);
  }

  if (options.keys !== undefined) {
    for (const key of options.keys.split(",")) {
      const normalized = key.trim();
      if (!normalized) {
        throw new Error("Invalid --keys value. Keys must not be empty.");
      }
      keys.add(normalized);
    }
  }

  return Array.from(keys);
}

// ─── init ────────────────────────────────────────────────────────────────────

program
  .command("init")
  .description("Initialize a reservoir directory")
  .option("--max-size <mb>", "maximum total content size in MB")
  .action((opts: { maxSize?: string }) => {
    const dir = getGlobalDir() ?? process.cwd();
    const maxSizeMB = parsePositiveNumber(opts.maxSize, "max-size");
    new ReservoirImpl(dir).initialize({ maxSizeMB });
    console.log(`Initialized reservoir at ${path.resolve(dir)}`);
  });

// ─── config ─────────────────────────────────────────────────────────────────

const configCmd = program.command("config").description("Manage reservoir configuration");

configCmd
  .command("set-max-size <mb>")
  .description("Update max content size in MB (decreasing this value triggers an eviction pass)")
  .action(async (mb: string) => {
    const reservoir = loadReservoir(getGlobalDir());
    const maxSizeMB = parsePositiveNumber(mb, "max-size");
    if (maxSizeMB === undefined) {
      throw new Error("Invalid max-size value.");
    }
    await reservoir.setMaxSizeMB(maxSizeMB);
    console.log(`Set max reservoir size to ${maxSizeMB} MB`);
  });

program
  .command("add-fetcher <executable>")
  .description("Register a custom fetcher executable in the user config directory")
  .action((executable: string) => {
    const registered = loadReservoir(getGlobalDir()).addFetcher(executable);
    console.log(JSON.stringify(registered, null, 2));
  });

// ─── channel ─────────────────────────────────────────────────────────────────

const channelCmd = program.command("channel").description("Manage channels");

channelCmd
  .command("add <name>")
  .description("Add a new channel")
  .option("--type <type>", "type: rss | web_page | none | <registered-fetcher-name> (default none)")
  .option("--fetch-param <json>", "fetcher params JSON merge patch object")
  .option("--rate-limit <seconds>", "rate-limit interval in seconds")
  .option("--refresh-interval <seconds>", "background refresh interval in seconds")
  .option(
    "--id-field <field>",
    "optional field name in fetched item content frontmatter used for deduplication",
  )
  .option("--duplicate-strategy <strategy>", "duplicate handling: overwrite | keep-both")
  .option(
    "--content-root <path>",
    "content directory relative to the reservoir (default: the channel ID; '.' for the reservoir itself)",
  )
  .action(async (name: string, opts: ChannelAddCliOptions) => {
    const reservoir = loadReservoir(getGlobalDir());
    const channel = await reservoir.channelController.addChannel(buildChannelAddConfig(name, opts));
    console.log(JSON.stringify(channel, null, 2));
  });

channelCmd
  .command("edit <id>")
  .description("Edit an existing channel")
  .option("--name <name>", "new channel name")
  .option("--type <type>", "new type: rss | web_page | <registered-fetcher-name>")
  .option("--fetch-param <json>", "fetcher params JSON merge patch object")
  .option("--rate-limit <seconds>", "new rate-limit interval in seconds")
  .option("--refresh-interval <seconds>", "new background refresh interval in seconds")
  .option(
    "--id-field <field>",
    "new field name in fetched item content frontmatter used for deduplication",
  )
  .option("--duplicate-strategy <strategy>", "new duplicate handling: overwrite | keep-both")
  .option("--share", "mark channel as shared (exposed via res serve)")
  .option("--unshare", "remove shared flag from channel")
  .action(async (id: string, opts: ChannelEditCliOptions) => {
    const reservoir = loadReservoir(getGlobalDir());
    const existing = reservoir.channelController.viewChannel(id);
    const updates = buildChannelEditUpdates(existing.fetchParams, opts);
    const channel = await reservoir.channelController.editChannel(id, updates);
    console.log(JSON.stringify(channel, null, 2));
  });

channelCmd
  .command("delete <id>")
  .description("Delete a channel and all its content")
  .action(async (id: string) => {
    await loadReservoir(getGlobalDir()).channelController.deleteChannel(id);
    console.log(`Deleted channel ${id}`);
  });

channelCmd
  .command("view <id>")
  .description("View channel configuration")
  .action((id: string) => {
    const channel = loadReservoir(getGlobalDir()).channelController.viewChannel(id);
    console.log(JSON.stringify(channel, null, 2));
  });

channelCmd
  .command("list")
  .description("List all channels")
  .action(() => {
    const reservoir = loadReservoir(getGlobalDir());
    const channels = reservoir.channelController.listChannels();
    const output = channels.map((channel) => ({
      ...channel,
      path: `.res/channels/${channel.id}`,
    }));
    console.log(JSON.stringify(output, null, 2));
  });

// ─── background fetcher ─────────────────────────────────────────────────────

program
  .command("start")
  .description("Run background fetching in this process")
  .option("--log-level <level>", "logging verbosity: error | info | debug | silent")
  .action(async (opts: { logLevel?: "error" | "info" | "debug" | "silent" }) => {
    const reservoir = loadReservoir(getGlobalDir());
    await startBackgroundFetchWorker(reservoir.directory, {
      logLevel: opts.logLevel,
      logger: (message) => console.log(message),
      errorLogger: (message) => console.error(message),
    });
  });

program
  .command("status")
  .description("Show background fetching process status")
  .action(() => {
    const reservoir = loadReservoir(getGlobalDir());
    const dir = reservoir.directory;
    const status = getBackgroundFetchWorkerStatus(dir);
    if (!status.running) {
      console.log("Background fetcher is not running");
      return;
    }
    console.log(JSON.stringify(status, null, 2));
  });

program
  .command("stop")
  .description("Stop background fetching process")
  .action(() => {
    const reservoir = loadReservoir(getGlobalDir());
    const dir = reservoir.directory;
    const result = stopBackgroundFetchWorker(dir);
    console.log(result.message);
  });

// ─── retain / release ───────────────────────────────────────────────────────

const retainCmd = program.command("retain").description("Apply a lock to content or channels");

retainCmd
  .command("content <id> [lockName]")
  .description("Retain a content item by adding a lock name (defaults to [global])")
  .action(async (id: string, lockName: string | undefined) => {
    await loadReservoir(getGlobalDir()).lockController.retainContent(id, lockName);
    console.log(`Retained content ${id}${lockName ? ` with lock ${lockName}` : ""}`);
  });

retainCmd
  .command("range [lockName]")
  .description("Retain content by ID range (defaults to [global])")
  .option("--from <id>", "start from this ID (inclusive)")
  .option("--to <id>", "up to this ID (inclusive)")
  .option("--channel <id>", "restrict to this channel")
  .action(
    async (
      lockName: string | undefined,
      opts: { from?: string; to?: string; channel?: string },
    ) => {
      if (!opts.from && !opts.to) {
        console.error("Error: Must specify at least --from or --to");
        process.exit(1);
      }
      const count = await loadReservoir(getGlobalDir()).lockController.retainContentRange({
        fromId: opts.from,
        toId: opts.to,
        channelId: opts.channel,
        lockName,
      });
      console.log(`Retained ${count} item(s)${lockName ? ` with lock ${lockName}` : ""}`);
    },
  );

retainCmd
  .command("channel <id> [lockName]")
  .description("Retain a channel by adding a lock applied to newly fetched content")
  .action(async (id: string, lockName: string | undefined) => {
    const channel = await loadReservoir(getGlobalDir()).lockController.retainChannel(id, lockName);
    console.log(JSON.stringify(channel, null, 2));
  });

const releaseCmd = program.command("release").description("Remove a lock from content or channels");

releaseCmd
  .command("content <id> [lockName]")
  .description("Release a content item lock name (defaults to [global])")
  .action(async (id: string, lockName: string | undefined) => {
    await loadReservoir(getGlobalDir()).lockController.releaseContent(id, lockName);
    console.log(`Released content ${id}${lockName ? ` lock ${lockName}` : ""}`);
  });

releaseCmd
  .command("range [lockName]")
  .description("Release content locks by ID range (defaults to [global])")
  .option("--from <id>", "start from this ID (inclusive)")
  .option("--to <id>", "up to this ID (inclusive)")
  .option("--channel <id>", "restrict to this channel")
  .action(
    async (
      lockName: string | undefined,
      opts: { from?: string; to?: string; channel?: string },
    ) => {
      if (!opts.from && !opts.to) {
        console.error("Error: Must specify at least --from or --to");
        process.exit(1);
      }
      const count = await loadReservoir(getGlobalDir()).lockController.releaseContentRange({
        fromId: opts.from,
        toId: opts.to,
        channelId: opts.channel,
        lockName,
      });
      console.log(`Released ${count} item(s)${lockName ? ` lock ${lockName}` : ""}`);
    },
  );

releaseCmd
  .command("channel <id> [lockName]")
  .description("Release a channel lock that applies to newly fetched content")
  .action(async (id: string, lockName: string | undefined) => {
    const channel = await loadReservoir(getGlobalDir()).lockController.releaseChannel(id, lockName);
    console.log(JSON.stringify(channel, null, 2));
  });

// ─── content ───────────────────────────────────────────────────────────────

const contentCmd = program.command("content").description("Manage content items");

contentCmd
  .command("list")
  .description("List content items with filtering and pagination")
  .option("--channels <ids>", "comma-separated channel IDs to restrict to")
  .option("--retained <true|false>", "filter by retained status (default: true)")
  .option("--retained-by <names>", "filter retained content by lock name(s), comma-separated")
  .option("--page-size <count>", "maximum number of items to return")
  .option("--page-offset <count>", "number of matching items to skip before returning results")
  .action(
    (opts: {
      channels?: string;
      retained?: string;
      retainedBy?: string;
      pageSize?: string;
      pageOffset?: string;
    }) => {
      const retained = parseOptionalBoolean(opts.retained, true);
      const retainedBy = parseRetainedByList(opts.retainedBy);
      if (retainedBy && !retained) {
        throw new Error("--retained-by requires --retained true");
      }
      const pageSize = parseNonNegativeInteger(opts.pageSize, "page-size");
      const pageOffset = parseNonNegativeInteger(opts.pageOffset, "page-offset") ?? 0;
      const channelIds = opts.channels
        ? opts.channels
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : undefined;

      const items = loadReservoir(getGlobalDir()).contentController.listContent({
        channelIds,
        retained,
        retainedBy,
        pageSize,
        pageOffset,
      });
      const output = items.map(({ content, title, ...item }) => {
        if (title === undefined) {
          return item;
        }
        return { ...item, title };
      });
      console.log(JSON.stringify(output, null, 2));
    },
  );

contentCmd
  .command("get-frontmatter <id>")
  .description("Get one or more frontmatter values by key for a content item")
  .option(
    "--key <name>",
    "frontmatter key name (repeatable)",
    (value, acc: string[]) => {
      return [...acc, value];
    },
    [],
  )
  .option("--keys <names>", "comma-separated frontmatter key names")
  .action((id: string, opts: { key?: string[]; keys?: string }) => {
    const keys = parseFrontmatterKeys(opts);
    const contentController = loadReservoir(getGlobalDir()).contentController;

    if (keys.length === 0) {
      const values = contentController.readContentFrontmatterMap(id);
      console.log(JSON.stringify({ id, values }, null, 2));
      return;
    }

    if (keys.length === 1) {
      const key = keys[0];
      const value = contentController.readContentFrontmatter(id, key);
      console.log(JSON.stringify({ id, key, value }, null, 2));
      return;
    }

    const values: Record<string, string | null> = {};
    for (const key of keys) {
      const value = contentController.readContentFrontmatter(id, key);
      values[key] = value ?? null;
    }
    console.log(JSON.stringify({ id, values }, null, 2));
  });

contentCmd
  .command("set-frontmatter <id>")
  .description("Set or remove frontmatter fields on a content item")
  .requiredOption(
    "--updates <json>",
    "JSON object of frontmatter updates; use null values to remove keys",
  )
  .action(async (id: string, opts: { updates: string }) => {
    const updates = parseFrontmatterUpdates(opts.updates);
    const updated = await loadReservoir(getGlobalDir()).contentController.writeContentFrontmatter(
      id,
      updates,
    );
    const output = {
      id: updated.id,
      channelId: updated.channelId,
      title: updated.title,
      filePath: updated.filePath,
    };
    console.log(JSON.stringify(output, null, 2));
  });

// ─── serve ──────────────────────────────────────────────────────────────────

import { SyncServer } from "./sync-server";
import { ChannelControllerImpl } from "./channel-controller";
import { SyncConfig, SyncSubscription, addSubscription } from "./sync-config";

program
  .command("serve")
  .description("Start the sync HTTP server for two-way vault sync")
  .option("--port <number>", "port to listen on (default 3030)", (v) => parseInt(v, 10), 3030)
  .option("--host <address>", "host to bind to (default 127.0.0.1)")
  .option("--channel <name>", "shared channel name to auto-create if missing", "shared-vault")
  .option("--secret <token>", "shared secret for Authorization: Bearer <token>")
  .action(async (opts: { port: number; host?: string; channel: string; secret?: string }) => {
    const dir = getGlobalDir() ?? process.cwd();
    const fs = await import("fs");
    const path = await import("path");

    // Ensure the reservoir is initialized. `serve` only strictly needs
    // `.res/channels`, but the rest of the CLI (e.g. `res channel add`)
    // requires `.res-config.json` to exist, so create it on first run.
    if (!fs.existsSync(path.join(dir, ".res-config.json"))) {
      new ReservoirImpl(dir).initialize();
    }

    const channelController = new ChannelControllerImpl(dir);

    // Ensure the named channel exists and is shared
    let targetChannel: import("./types").Channel | undefined;
    try {
      targetChannel = channelController.viewChannel(opts.channel);
    } catch {
      targetChannel = undefined;
    }

    if (targetChannel) {
      if (!targetChannel.shared) {
        console.log(`  Marking channel "${opts.channel}" as shared...`);
        await channelController.editChannel(opts.channel, { shared: true });
      } else {
        console.log(`  Channel "${opts.channel}" is already shared`);
      }
    } else {
      console.log(`Creating channel "${opts.channel}"...`);
      targetChannel = await channelController.addChannel({
        name: opts.channel,
        fetchMethod: FetchMethod.None,
        shared: true,
      });
      console.log(`  Created "${targetChannel.id}" (shared: true)`);
    }

    // Mark any other existing non-shared channels as shared too
    for (const ch of channelController.listChannels()) {
      if (ch.id !== opts.channel && !ch.shared) {
        console.log(`  Also marking "${ch.id}" as shared`);
        await channelController.editChannel(ch.id, { shared: true });
      }
    }

    console.log(`Shared channels: ${channelController.listChannels().filter((c) => c.shared).map((c) => c.name).join(", ")}`);

    const server = new SyncServer(dir);
    const effectiveHost = opts.host ?? "127.0.0.1";
    if (opts.secret) {
      console.log(`  Auth: Bearer token required`);
    }
    console.log(`Starting res-sync server on ${effectiveHost}:${opts.port}`);
    await server.start({ port: opts.port, host: effectiveHost, secret: opts.secret });
  });

// ─── sync ───────────────────────────────────────────────────────────────────

const syncCmd = program.command("sync").description("Manage sync subscriptions and daemon");

syncCmd
  .command("subscribe")
  .description("Add a sync subscription")
  .requiredOption("--server-url <url>", "server URL (e.g. http://127.0.0.1:9876)")
  .requiredOption("--server-channel <id>", "channel ID on the server")
  .requiredOption("--local-channel <id>", "local channel ID to sync into")
  .option("--secret <token>", "shared secret for Authorization: Bearer <token>")
  .option("--sync-deletions", "propagate file deletions in both directions")
  .action(
    async (opts: {
      serverUrl: string;
      serverChannel: string;
      localChannel: string;
      secret?: string;
      syncDeletions?: boolean;
    }) => {
      const reservoir = loadReservoir(getGlobalDir());
      const { addSubscription } = await import("./sync-config");
      addSubscription(reservoir.directory, {
        serverUrl: opts.serverUrl,
        serverChannelId: opts.serverChannel,
        localChannelId: opts.localChannel,
        secret: opts.secret,
        syncDeletions: opts.syncDeletions,
      });
      console.log("Subscription added");
    },
  );

syncCmd
  .command("start")
  .description("Run sync in the foreground until stopped (see 'sync install' to run it automatically)")
  .action(async () => {
    const reservoir = loadReservoir(getGlobalDir());
    const { startSyncDaemon } = await import("./sync-client");
    await startSyncDaemon(reservoir.directory);
  });

syncCmd
  .command("stop")
  .description("Stop the sync daemon")
  .action(async () => {
    const reservoir = loadReservoir(getGlobalDir());
    const { stopSyncDaemon } = await import("./sync-client");
    const result = stopSyncDaemon(reservoir.directory);
    console.log(result.message);
  });

syncCmd
  .command("status")
  .description("Show sync daemon status")
  .action(async () => {
    const reservoir = loadReservoir(getGlobalDir());
    const { getSyncDaemonStatus } = await import("./sync-client");
    const status = getSyncDaemonStatus(reservoir.directory);
    if (!status.running) {
      console.log("Sync daemon is not running");
      return;
    }
    console.log(`Sync daemon is running (pid ${status.pid})`);
  });

syncCmd
  .command("install")
  .description("Start sync now and at every login, using launchd (macOS) or systemd (Linux)")
  .option("--print", "print the service definition without installing it")
  .action(async (opts: { print?: boolean }) => {
    const reservoir = loadReservoir(getGlobalDir());
    const { buildAutostartUnit, installAutostart } = await import("./sync-autostart");
    if (opts.print) {
      const unit = buildAutostartUnit(reservoir.directory);
      console.log(`# ${unit.filePath}\n${unit.contents}`);
      return;
    }
    const unit = installAutostart(reservoir.directory);
    console.log(`Installed ${unit.filePath}`);
    if (process.platform === "linux") {
      console.log("To start at boot without logging in, run once: loginctl enable-linger");
    }
  });

syncCmd
  .command("uninstall")
  .description("Stop sync and remove it from automatic startup")
  .action(async () => {
    const reservoir = loadReservoir(getGlobalDir());
    const { uninstallAutostart } = await import("./sync-autostart");
    console.log(uninstallAutostart(reservoir.directory) ? "Uninstalled" : "Not installed");
  });

// ─── clean ───────────────────────────────────────────────────────────────────

program
  .command("clean")
  .description("Delete content beyond the configured max size")
  .action(() => {
    loadReservoir(getGlobalDir()).evictionController.clean();
    console.log("Clean complete");
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
