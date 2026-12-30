import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import type { AddressInfo } from "net";
import { ReservoirImpl } from "../src/reservoir";
import { SyncClient, startSyncDaemon, type SyncClientSubscription } from "../src/sync-client";
import { addSubscription } from "../src/sync-config";
import { SyncServer } from "../src/sync-server";
import { buildAutostartUnit } from "../src/sync-autostart";
import { FetchMethod } from "../src/types";

const SECRET = "test-secret";
const BASE = "one\ntwo\nthree\n";

let tmpDir: string;
let port: number;
let server: SyncServer;
let hub: Side;
let box: Side;
let mac: Side;
let clients: SyncClient[];

class Side {
  readonly dir: string;
  constructor(name: string) {
    this.dir = path.join(tmpDir, name);
  }
  async init(shared: boolean): Promise<this> {
    fs.mkdirSync(this.dir);
    const reservoir = new ReservoirImpl(this.dir).initialize();
    await reservoir.channelController.addChannel({
      name: "wiki",
      fetchMethod: FetchMethod.None,
      shared,
      contentRoot: ".",
    });
    return this;
  }
  /** `ageSeconds` backdates the edit, as if it was made that long ago. */
  write(file: string, content: string, ageSeconds = 0): void {
    const target = path.join(this.dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    const time = Date.now() / 1000 - ageSeconds;
    fs.utimesSync(target, time, time);
  }
  read(file: string): string | null {
    const target = path.join(this.dir, file);
    return fs.existsSync(target) ? fs.readFileSync(target, "utf-8") : null;
  }
  remove(file: string): void {
    fs.rmSync(path.join(this.dir, file));
  }
}

async function connect(side: Side, overrides: Partial<SyncClientSubscription> = {}): Promise<SyncClient> {
  const client = new SyncClient(side.dir, {
    serverUrl: `http://127.0.0.1:${port}`,
    serverChannelId: "wiki",
    localChannelId: "wiki",
    secret: SECRET,
    syncDeletions: true,
    ...overrides,
  });
  clients.push(client);
  await client.start();
  await client.triggerPublish();
  return client;
}

async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port: found } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return found;
}

async function startServer(): Promise<void> {
  server = new SyncServer(hub.dir);
  await server.start({ port, secret: SECRET });
}

/** Put the same base file on every side, then disconnect both clients. */
async function syncBaseThenDisconnect(): Promise<void> {
  box.write("pages/a.md", BASE, 3600);
  const boxClient = await connect(box);
  const macClient = await connect(mac);
  expect(mac.read("pages/a.md")).toBe(BASE);
  await boxClient.stop();
  await macClient.stop();
}

beforeEach(async () => {
  vi.stubEnv("RES_LOG_LEVEL", "silent");
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "res-sync-test-"));
  clients = [];
  hub = await new Side("hub").init(true);
  box = await new Side("box").init(false);
  mac = await new Side("mac").init(false);
  port = await freePort();
  await startServer();
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.stop()));
  await server.stop();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("live sync", () => {
  it("carries edits, new files and deletions in both directions", async () => {
    const boxClient = await connect(box);
    const macClient = await connect(mac);

    box.write("a.md", BASE);
    await boxClient.triggerPublish();
    await vi.waitFor(() => expect(mac.read("a.md")).toBe(BASE));

    mac.write("a.md", `${BASE}mac\n`);
    await macClient.triggerPublish();
    await vi.waitFor(() => expect(box.read("a.md")).toBe(`${BASE}mac\n`));

    box.remove("a.md");
    await boxClient.triggerPublish();
    await vi.waitFor(() => expect(mac.read("a.md")).toBeNull());
    expect(hub.read("a.md")).toBeNull();
  });

  it("delivers updates larger than one network chunk", async () => {
    const boxClient = await connect(box);
    await connect(mac);
    const large = "a long line of text é\n".repeat(50_000);
    box.write("large.md", large);
    await boxClient.triggerPublish();
    await vi.waitFor(() => expect(mac.read("large.md") === large).toBe(true), 5000);
  });
});

describe("edits made while disconnected", () => {
  it("keeps and publishes a local edit when nobody else changed the file", async () => {
    await syncBaseThenDisconnect();
    box.write("pages/a.md", "edited offline\n");
    await connect(box);
    expect(box.read("pages/a.md")).toBe("edited offline\n");
    expect(hub.read("pages/a.md")).toBe("edited offline\n");
  });

  it("takes the server's edit when the local file is unchanged", async () => {
    await syncBaseThenDisconnect();
    box.write("pages/a.md", "box edit\n");
    await connect(box);
    await connect(mac);
    expect(mac.read("pages/a.md")).toBe("box edit\n");
  });

  it("picks up changes missed while the connection was down", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 200 });
    try {
      box.write("a.md", BASE, 3600);
      const boxClient = await connect(box);
      await connect(mac);
      await boxClient.stop();
      await server.stop();
      hub.write("a.md", "changed while down\n");
      await startServer();
      await vi.waitFor(() => expect(mac.read("a.md")).toBe("changed while down\n"), 8000);
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);
});

describe("conflicts", () => {
  it.each([
    { newer: "box", boxAge: 10, macAge: 60 },
    { newer: "mac", boxAge: 60, macAge: 10 },
  ])("last writer wins when $newer edited last, whoever connects first", async ({ newer, boxAge, macAge }) => {
    for (const first of ["box", "mac"]) {
      const file = `${first}-first.md`;
      box.write(file, BASE, 3600);
      const setup = [await connect(box), await connect(mac)];
      await Promise.all(setup.map((client) => client.stop()));

      box.write(file, "box\n", boxAge);
      mac.write(file, "mac\n", macAge);
      const order = first === "box" ? [box, mac] : [mac, box];
      const connected = [await connect(order[0]), await connect(order[1])];
      await vi.waitFor(() => {
        for (const side of [hub, box, mac]) expect(side.read(file)).toBe(`${newer}\n`);
      });
      await Promise.all(connected.map((client) => client.stop()));
    }
  });

  const LINES = "l1\nl2\nl3\nl4\nl5\nl6\nl7\n";

  /** Sync LINES everywhere, disconnect, make both edits, then reconnect in the given order. */
  async function editBothSides(first: string, boxText: string, macText: string): Promise<void> {
    box.write("a.md", LINES, 3600);
    const setup = [await connect(box), await connect(mac)];
    await Promise.all(setup.map((client) => client.stop()));
    box.write("a.md", boxText, 60);
    mac.write("a.md", macText, 10);
    for (const side of first === "box" ? [box, mac] : [mac, box]) await connect(side);
  }

  it.each(["box", "mac"])("keeps edits to different lines when %s connects first", async (first) => {
    await editBothSides(first, LINES.replace("l2", "BOX"), LINES.replace("l6\n", "l6\nMAC\n"));
    const merged = "l1\nBOX\nl3\nl4\nl5\nl6\nMAC\nl7\n";
    await vi.waitFor(() => {
      for (const side of [hub, box, mac]) expect(side.read("a.md")).toBe(merged);
    });
  });

  it.each(["box", "mac"])("newer edit wins only on overlapping lines when %s connects first", async (first) => {
    await editBothSides(
      first,
      LINES.replace("l2", "BOX").replace("l6", "box6"),
      LINES.replace("l6", "mac6"),
    );
    await vi.waitFor(() => {
      for (const side of [hub, box, mac]) expect(side.read("a.md")).toBe("l1\nBOX\nl3\nl4\nl5\nmac6\nl7\n");
    });
  });

  it.each(["box", "mac"])("keeps both additions to the end of a file when %s connects first", async (first) => {
    await editBothSides(first, `${LINES}box`, `${LINES}mac`);
    await vi.waitFor(() => {
      for (const side of [hub, box, mac]) expect(side.read("a.md")).toBe(`${LINES}box\nmac`);
    });
  });

  it("merges simultaneous edits from connected clients, repeatedly", async () => {
    box.write("a.md", LINES, 3600);
    const boxClient = await connect(box);
    const macClient = await connect(mac);
    let expected = LINES;
    for (let round = 0; round < 5; round++) {
      const current = expected;
      box.write("a.md", current.replace(/^l1.*/, `l1 box${round}`));
      mac.write("a.md", current.replace(/l7.*/, `l7 mac${round}`));
      expected = current.replace(/^l1.*/, `l1 box${round}`).replace(/l7.*/, `l7 mac${round}`);
      await Promise.all([boxClient.triggerPublish(), macClient.triggerPublish()]);
      await vi.waitFor(() => {
        for (const side of [hub, box, mac]) expect(side.read("a.md")).toBe(expected);
      });
    }
  });

  it.each([
    ["a new local edit", LINES.replace("l2", "published").replace("l6", "unpublished")],
    ["a local revert to that version", LINES],
  ])("ignores a delayed event about an old version when there is %s", async (_name, latest) => {
    box.write("a.md", LINES, 3600);
    const client = await connect(box);
    const chain = () => JSON.parse(hub.read("a.md.res-version.json")!).chain;
    const staleChain = chain();
    box.write("a.md", LINES.replace("l2", "published"));
    await client.triggerPublish();
    box.write("a.md", latest);

    // Replay the event for the first version to the connected client.
    const push = (server as unknown as { pushSseEvent(id: string, event: unknown): void }).pushSseEvent;
    push.call(server, "wiki", {
      type: "content-updated",
      data: { channelId: "wiki", filename: "a.md", content: LINES, versionChain: staleChain },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(box.read("a.md")).toBe(latest);
    await client.triggerPublish();
    expect(hub.read("a.md")).toBe(latest);
  });

  it("keeps the newer file whole when there is no common version", async () => {
    box.write("a.md", "same\nbox\n", 60);
    mac.write("a.md", "same\nmac\n", 10);
    await connect(box);
    await connect(mac);
    await vi.waitFor(() => {
      for (const side of [hub, box, mac]) expect(side.read("a.md")).toBe("same\nmac\n");
    });
  });

  it("server returns its copy instead of accepting an edit to an outdated version", async () => {
    await syncBaseThenDisconnect();
    box.write("pages/a.md", "current\n", 10);
    await connect(box);

    const sidecar = JSON.parse(mac.read("pages/a.md.res-version.json")!);
    const timestamp = new Date().toISOString();
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/channels/wiki/publish`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({
        filename: "pages/a.md",
        content: "outdated\n",
        baseHash: sidecar.chain.at(-1).hash,
        localVersionChain: [...sidecar.chain, { id: "x", parentIds: [], hash: "x", timestamp }],
      }),
    });
    expect((await response.json()).content).toBe("current\n");
    expect(hub.read("pages/a.md")).toBe("current\n");
  });

  it.each(["box", "mac"])("an edit beats a deletion when %s connects first", async (first) => {
    await syncBaseThenDisconnect();
    box.remove("pages/a.md");
    mac.write("pages/a.md", "edited\n");
    for (const side of first === "box" ? [box, mac] : [mac, box]) await connect(side);
    await vi.waitFor(() => {
      for (const side of [hub, box, mac]) expect(side.read("pages/a.md")).toBe("edited\n");
    });
  });
});

describe("deletions", () => {
  it("applies a deletion made while the other client was offline", async () => {
    await syncBaseThenDisconnect();
    box.write("keep.md", "keep\n");
    box.remove("pages/a.md");
    await connect(box);
    await connect(mac);
    expect(mac.read("pages/a.md")).toBeNull();
    expect(mac.read("keep.md")).toBe("keep\n");
  });

  it("restores deleted files when deletion sync is off", async () => {
    await syncBaseThenDisconnect();
    mac.remove("pages/a.md");
    await connect(mac, { syncDeletions: false });
    expect(mac.read("pages/a.md")).toBe(BASE);
  });

  it("does not wipe local files when the server channel is empty", async () => {
    await syncBaseThenDisconnect();
    hub.remove("pages/a.md");
    hub.remove("pages/a.md.res-version.json");
    await connect(mac);
    expect(mac.read("pages/a.md")).toBe(BASE);
  });
});

describe("moved and deleted folders", () => {
  const move = (side: Side, from: string, to: string): void => {
    fs.mkdirSync(path.dirname(path.join(side.dir, to)), { recursive: true });
    fs.renameSync(path.join(side.dir, from), path.join(side.dir, to));
  };

  async function connectBoth(): Promise<[SyncClient, SyncClient]> {
    box.write("Kitchen/Recipes/a.md", BASE, 3600);
    box.write("other.md", BASE, 3600);
    const both: [SyncClient, SyncClient] = [await connect(box), await connect(mac)];
    expect(mac.read("Kitchen/Recipes/a.md")).toBe(BASE);
    return both;
  }

  async function expectMoved(content = BASE): Promise<void> {
    await vi.waitFor(() => {
      for (const side of [box, hub, mac]) {
        expect(side.read("Recipes/a.md")).toBe(content);
        expect(side.read("Kitchen/Recipes/a.md")).toBeNull();
      }
    });
  }

  it("moves a folder on every side while connected, and it stays moved", async () => {
    const [boxClient, macClient] = await connectBoth();
    move(box, "Kitchen/Recipes", "Recipes");
    await boxClient.triggerPublish();
    await expectMoved();
    await Promise.all([boxClient.stop(), macClient.stop()]);
    await connect(box);
    await connect(mac);
    await expectMoved();
  });

  it("moves a folder that was moved and edited while disconnected", async () => {
    const [boxClient] = await connectBoth();
    await boxClient.stop();
    move(box, "Kitchen/Recipes", "Recipes");
    box.write("Recipes/a.md", `${BASE}more\n`);
    await connect(box);
    await expectMoved(`${BASE}more\n`);
  });

  it("keeps an edit someone else made to a file in a moved folder", async () => {
    const [boxClient, macClient] = await connectBoth();
    await boxClient.stop();
    mac.write("Kitchen/Recipes/a.md", `${BASE}mac\n`);
    await macClient.triggerPublish();
    move(box, "Kitchen/Recipes", "Recipes");
    await connect(box);
    expect(box.read("Recipes/a.md")).toBe(BASE);
    expect(box.read("Kitchen/Recipes/a.md")).toBe(`${BASE}mac\n`);
    expect(hub.read("Kitchen/Recipes/a.md")).toBe(`${BASE}mac\n`);
  });

  it("publishes a copied folder without removing the original", async () => {
    const [boxClient] = await connectBoth();
    fs.cpSync(path.join(box.dir, "Kitchen/Recipes"), path.join(box.dir, "Copy"), { recursive: true });
    await boxClient.triggerPublish();
    await vi.waitFor(() => expect(mac.read("Copy/a.md")).toBe(BASE));
    for (const side of [box, hub, mac]) expect(side.read("Kitchen/Recipes/a.md")).toBe(BASE);
  });

  it("never loses the moved files when deletion sync is off", async () => {
    box.write("Kitchen/Recipes/a.md", BASE, 3600);
    const first = await connect(box, { syncDeletions: false });
    await first.stop();
    move(box, "Kitchen/Recipes", "Recipes");
    await connect(box, { syncDeletions: false });
    for (const side of [box, hub]) expect(side.read("Recipes/a.md")).toBe(BASE);
    expect(hub.read("Kitchen/Recipes/a.md")).toBe(BASE);
  });

  it("deletes a folder on every side", async () => {
    const [boxClient, macClient] = await connectBoth();
    fs.rmSync(path.join(box.dir, "Kitchen"), { recursive: true });
    await boxClient.triggerPublish();
    await vi.waitFor(() => expect(mac.read("Kitchen/Recipes/a.md")).toBeNull());
    expect(hub.read("Kitchen/Recipes/a.md")).toBeNull();
    expect(mac.read("other.md")).toBe(BASE);

    // The same path can be used again afterwards, by either side.
    mac.write("Kitchen/Recipes/a.md", "new\n");
    await macClient.triggerPublish();
    await vi.waitFor(() => expect(box.read("Kitchen/Recipes/a.md")).toBe("new\n"));
    await boxClient.triggerPublish();
    expect(hub.read("Kitchen/Recipes/a.md")).toBe("new\n");
  });

  it("does not empty the server when every file disappears at once", async () => {
    const [boxClient] = await connectBoth();
    fs.rmSync(path.join(box.dir, "Kitchen"), { recursive: true });
    fs.rmSync(path.join(box.dir, "other.md"));
    fs.rmSync(path.join(box.dir, "other.md.res-version.json"));
    await boxClient.triggerPublish();
    expect(hub.read("Kitchen/Recipes/a.md")).toBe(BASE);
    expect(hub.read("other.md")).toBe(BASE);

    // Nor when a new file appears afterwards.
    box.write("new.md", BASE);
    await boxClient.triggerPublish();
    await boxClient.triggerPublish();
    expect(hub.read("Kitchen/Recipes/a.md")).toBe(BASE);
    expect(hub.read("other.md")).toBe(BASE);
  });

  const removeFolder = (side: Side, folder: string): void =>
    fs.rmSync(path.join(side.dir, folder), { recursive: true });

  /** Pass requests through `intercept`, which can answer itself or call `send`. */
  function interceptPublishes(
    intercept: (body: { filename: string; deleted?: boolean }, send: () => Promise<Response>) => Promise<Response>,
  ): void {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      const send = (): Promise<Response> => realFetch(input, init);
      return typeof init?.body === "string" ? intercept(JSON.parse(init.body), send) : send();
    });
  }
  afterEach(() => vi.unstubAllGlobals());

  it.each([true, false])("keeps the moved text when replacing a synced folder (connected: %s)", async (connected) => {
    box.write("Recipes/a.md", "newer\n", 60);
    box.write("Drafts/a.md", "older draft\n", 3600);
    box.write("other.md", BASE);
    const client = await connect(box);
    if (!connected) await client.stop();
    removeFolder(box, "Recipes");
    move(box, "Drafts", "Recipes");
    if (connected) await client.triggerPublish();
    else await connect(box);
    for (const side of [box, hub]) {
      expect(side.read("Recipes/a.md")).toBe("older draft\n");
      expect(side.read("Drafts/a.md")).toBeNull();
    }
  });

  it("swaps two folders", async () => {
    box.write("A/a.md", "a\n", 3600);
    box.write("B/a.md", "b\n", 60);
    const client = await connect(box);
    move(box, "A", "tmp");
    move(box, "B", "A");
    move(box, "tmp", "B");
    await client.triggerPublish();
    for (const side of [box, hub]) {
      expect(side.read("A/a.md")).toBe("b\n");
      expect(side.read("B/a.md")).toBe("a\n");
    }
  });

  it("keeps the old name if someone else created a file at the new one", async () => {
    const [boxClient, macClient] = await connectBoth();
    await boxClient.stop();
    mac.write("Recipes/a.md", "mac\n");
    await macClient.triggerPublish();
    move(box, "Kitchen/Recipes", "Recipes");
    await connect(box);
    for (const side of [box, hub]) {
      expect(side.read("Recipes/a.md")).toBe("mac\n");
      expect(side.read("Kitchen/Recipes/a.md")).toBe(BASE);
    }
  });

  it("moves a folder after a fetch has cleaned up the ID map", async () => {
    const [boxClient] = await connectBoth();
    await boxClient.stop();
    move(box, "Kitchen/Recipes", "Recipes");
    await new ReservoirImpl(box.dir).syncContentTracking();
    await connect(box);
    await expectMoved();
  });

  it("deletes a folder that was removed during a publish cycle", async () => {
    const [boxClient] = await connectBoth();
    box.write("other.md", "edit\n");
    interceptPublishes(async (_body, send) => {
      const response = await send();
      fs.rmSync(path.join(box.dir, "Kitchen"), { recursive: true, force: true });
      return response;
    });
    await boxClient.triggerPublish();
    await boxClient.triggerPublish();
    expect(hub.read("Kitchen/Recipes/a.md")).toBeNull();
    expect(box.read("Kitchen/Recipes/a.md")).toBeNull();
  });

  it("deletes a folder right after receiving an update to it", async () => {
    const [boxClient, macClient] = await connectBoth();
    mac.write("Kitchen/Recipes/a.md", "mac\n");
    mac.write("Kitchen/new.md", "new\n");
    await macClient.triggerPublish();
    await vi.waitFor(() => {
      expect(box.read("Kitchen/Recipes/a.md.res-version.json")).toContain('"v2"');
      expect(box.read("Kitchen/new.md.res-version.json")).not.toBeNull();
    });
    removeFolder(box, "Kitchen");
    await boxClient.triggerPublish();
    await vi.waitFor(() => {
      for (const side of [box, hub, mac]) {
        expect(side.read("Kitchen/Recipes/a.md")).toBeNull();
        expect(side.read("Kitchen/new.md")).toBeNull();
      }
    });
  });

  it("moves one folder and deletes all the others", async () => {
    box.write("A/a.md", BASE);
    box.write("B/b.md", BASE);
    const client = await connect(box);
    move(box, "A", "C");
    removeFolder(box, "B");
    await client.triggerPublish();
    expect(hub.read("C/a.md")).toBe(BASE);
    expect(hub.read("A/a.md")).toBeNull();
    expect(hub.read("B/b.md")).toBeNull();
  });

  it("syncs everything else when the server refuses a deletion, and retries it", async () => {
    const [boxClient] = await connectBoth();
    removeFolder(box, "Kitchen");
    box.write("other.md", "edit\n");
    interceptPublishes(async (body, send) => (body.deleted ? new Response("{}", { status: 500 }) : send()));
    await boxClient.triggerPublish();
    expect(hub.read("other.md")).toBe("edit\n");
    expect(hub.read("Kitchen/Recipes/a.md")).toBe(BASE);

    vi.unstubAllGlobals();
    await boxClient.triggerPublish();
    expect(hub.read("Kitchen/Recipes/a.md")).toBeNull();
  });

  it("never deletes a moved file the server refuses to accept", async () => {
    const [boxClient] = await connectBoth();
    await boxClient.stop();
    move(box, "Kitchen/Recipes", "Recipes");
    interceptPublishes(async () => new Response("{}", { status: 500 }));
    const client = await connect(box);
    expect(box.read("Recipes/a.md")).toBe(BASE);
    expect(hub.read("Kitchen/Recipes/a.md")).toBe(BASE);

    vi.unstubAllGlobals();
    await client.triggerPublish();
    expect(hub.read("Recipes/a.md")).toBe(BASE);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not treat an unreadable folder as deleted",
    async () => {
      const [boxClient] = await connectBoth();
      const folder = path.join(box.dir, "Kitchen");
      fs.chmodSync(folder, 0);
      try {
        await boxClient.triggerPublish();
      } finally {
        fs.chmodSync(folder, 0o755);
      }
      expect(hub.read("Kitchen/Recipes/a.md")).toBe(BASE);
    },
  );

  it("does not delete files when the content root changes", async () => {
    for (const file of ["notes/README.md", "notes/b.md", "wiki/README.md"]) box.write(file, BASE, 60);
    const { channelController } = new ReservoirImpl(box.dir);
    await channelController.editChannel("wiki", { contentRoot: "notes" });
    const client = await connect(box);
    expect(hub.read("b.md")).toBe(BASE);
    await channelController.editChannel("wiki", { contentRoot: "wiki" });
    await client.triggerPublish();
    expect(hub.read("b.md")).toBe(BASE);
  });

  it("does not republish a folder whose name starts with a space", async () => {
    box.write(" Recipes/a.md", BASE);
    const client = await connect(box);
    const published: string[] = [];
    interceptPublishes(async (body, send) => {
      published.push(body.filename);
      return send();
    });
    await client.triggerPublish();
    expect(published).toEqual([]);
  });

  it("keeps one copy on the server after a rename that only changes case", async () => {
    box.write("recipes/a.md", BASE, 60);
    box.write("other.md", BASE);
    const client = await connect(box);
    move(box, "recipes", "Recipes");
    box.write("Recipes/a.md", "edit\n");
    await client.triggerPublish();
    await client.stop();
    await connect(box);
    expect(box.read("Recipes/a.md")).toBe("edit\n");
    // The server may keep the old folder, but only empty.
    const copies = fs
      .readdirSync(hub.dir)
      .filter((name) => name.toLowerCase() === "recipes")
      .map((folder) => hub.read(`${folder}/a.md`))
      .filter((content) => content !== null);
    expect(copies).toEqual(["edit\n"]);
  });
});

describe("server input", () => {
  it.each(["../outside.md", "/tmp/outside.md", ".res/sync.json"])("rejects filename %s", async (filename) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/channels/wiki/publish`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ filename, content: "x", localVersionChain: [] }),
    });
    expect(response.status).toBe(400);
  });
});

describe("sync daemon", () => {
  it("uses the subscription's secret and survives a stale PID file naming itself", async () => {
    hub.write("a.md", BASE);
    addSubscription(mac.dir, {
      serverUrl: `http://127.0.0.1:${port}`,
      serverChannelId: "wiki",
      localChannelId: "wiki",
      secret: SECRET,
    });
    expect(fs.statSync(path.join(mac.dir, ".res/sync.json")).mode & 0o777).toBe(0o600);
    fs.writeFileSync(path.join(mac.dir, ".res-sync.pid"), `${process.pid}\n`);

    const daemon = startSyncDaemon(mac.dir);
    await vi.waitFor(() => {
      expect(mac.read("a.md")).toBe(BASE);
      expect(mac.read(".res-sync-status.json")).not.toBeNull();
    });
    process.emit("SIGTERM");
    await daemon;
  });
});

describe("autostart units", () => {
  const options = { homeDir: "/home/me", nodePath: "/usr/bin/node", cliPath: "/opt/res/cli.js" };

  it("builds a systemd unit that restarts only on failure", () => {
    const unit = buildAutostartUnit("/srv/my 100% wiki", { ...options, platform: "linux" });
    expect(unit.filePath).toMatch(/^\/home\/me\/\.config\/systemd\/user\/res-sync-my-100-wiki-[0-9a-f]{8}\.service$/);
    expect(unit.contents).toContain(
      'ExecStart="/usr/bin/node" "/opt/res/cli.js" "--dir" "/srv/my 100%% wiki" "sync" "start"',
    );
    expect(unit.contents).toContain("Restart=on-failure");
  });

  it("builds a launchd agent that macOS accepts", () => {
    const unit = buildAutostartUnit("/Users/me/R&D", { ...options, platform: "darwin" });
    expect(unit.contents).toContain("<string>/Users/me/R&amp;D</string>");
    if (process.platform === "darwin") {
      const file = path.join(tmpDir, "unit.plist");
      fs.writeFileSync(file, unit.contents);
      execFileSync("plutil", ["-lint", file]);
    }
  });

  it("rejects unsupported platforms", () => {
    expect(() => buildAutostartUnit("/x", { ...options, platform: "win32" })).toThrow(/not supported/);
  });
});
