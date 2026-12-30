# CLI Command Reference

All commands support `--help`.

## Global

- Program name: `res`
- Version: `0.1.0`
- Description: collect web content into local markdown directories
- Global option: `--dir <path>`
  - Use as `res --dir <path> <command> ...`
  - For `res init`, omitted `--dir` defaults to the current working directory
  - For all other commands, omitted `--dir` searches from the current working directory upward for the nearest initialized reservoir

## Environment variables

- `RES_LOG_LEVEL`: controls background fetcher logging when running `res start`
  - Supported values: `error`, `info`, `debug`, `silent`
  - Default: `info` when unset or invalid
  - Precedence: `--log-level` overrides `RES_LOG_LEVEL`

## `init`

Initialize a reservoir directory.

```bash
res init [--max-size <mb>]
```

Options:

- `--max-size <mb>`: max total content size in MB for `clean`

## `config`

Manage reservoir-level configuration.

### `config set-max-size`

```bash
res config set-max-size <mb>
```

Behavior:

- Updates `maxSizeMB` in reservoir config
- If the new value is lower than the previous value, runs an eviction pass immediately (same behavior as `res clean`)
- `<mb>` must be a positive number

## `add-fetcher`

Register a custom fetcher executable in user config.

```bash
res add-fetcher <executable>
```

Behavior:

- Copies executable to platform config dir (typically `~/.config/res/fetchers/`)
- Fails if file does not exist or fetcher name already exists

## `channel`

Manage channels.

### `channel add`

```bash
res channel add <name> --type <type> \
  [--fetch-param <json>] \
  [--rate-limit <seconds>] \
  [--refresh-interval <seconds>] \
  [--id-field <field>] \
  [--duplicate-strategy <overwrite|keep-both>] \
  [--content-root <path>]
```

Options:

- `--type <type>`: required; one of:
  - built-in: `rss`, `web_page`
  - custom: registered fetcher name
- `--fetch-param <json>`: JSON object patch for fetcher parameters
- For built-in fetchers:
  - `rss`: include `--fetch-param '{"url":"<feed-url>"}'`
  - `web_page`: include `--fetch-param '{"url":"<page-url>"}'`
- `--rate-limit <seconds>`: rate-limit interval
- `--refresh-interval <seconds>`: background refresh interval (default is 24h)
- `--id-field <field>`: optional fetched-item frontmatter field name used as the per-channel unique content identifier
  - when the field is missing on an item, deduplication falls back to filename
- `--duplicate-strategy <overwrite|keep-both>`: controls how duplicates are handled
  - `overwrite`: replace the existing content item for the same dedupe key
  - `keep-both`: preserve multiple files; duplicate filenames get `-1`, `-2`, etc. suffixes

- `--content-root <path>`: content directory relative to the reservoir (default: the channel ID). Use `.` for the reservoir directory itself

### `channel edit`

```bash
res channel edit <id> \
  [--name <name>] \
  [--type <type>] \
  [--fetch-param <json>] \
  [--rate-limit <seconds>] \
  [--refresh-interval <seconds>] \
  [--id-field <field>] \
  [--duplicate-strategy <overwrite|keep-both>]
```

Updates any provided fields on the channel.

Deduplication fields:

- `--id-field` sets or updates the fetched-item frontmatter field used as the unique identifier
- `--duplicate-strategy` sets duplicate handling to `overwrite` or `keep-both`

`--fetch-param` edits use JSON Merge Patch-like semantics:

- Only provided keys are updated
- Omitted keys are left unchanged
- A key set to `null` removes that key (for example `--fetch-param '{"timeout":null}'`)

### `channel delete`

```bash
res channel delete <id>
```

Deletes the channel and all content under it.

### `channel view`

```bash
res channel view <id>
```

Prints channel JSON.

### `channel list`

```bash
res channel list
```

Prints JSON array of channels with an additional `path` field (`.res/channels/<channel-id>`).

## Background fetcher

### `start`

```bash
res start [--log-level <error|info|debug|silent>]
```

Runs background fetching in the current process.

Behavior:

- On startup, scans channel directories for untracked markdown files, assigns global IDs, and applies each channel's `retainedLocks` to newly tracked files
- While running, periodically re-scans before each scheduled tick and also watches `.res/channels/` for filesystem changes to trigger fast re-sync
- Logging levels and `RES_LOG_LEVEL` behavior are documented in [Environment variables](#environment-variables)

### `status`

```bash
res status
```

Shows process status JSON when running, otherwise prints `Background fetcher is not running`.

### `stop`

```bash
res stop
```

Stops the running background fetcher process for the reservoir.

## Sync

Two-way sync of a local channel with a channel on a `res serve` server.

### `sync subscribe`

```bash
res sync subscribe --server-url <url> --server-channel <id> --local-channel <id> \
  [--secret <token>] [--sync-deletions]
```

- Saved to `.res/sync.json`. The secret is stored there in plaintext, so keep that file out of version control
- `--sync-deletions`: propagate deletions in both directions. Without it, deleted files come back from the other side

### `sync start` / `sync stop` / `sync status`

`res sync start` runs in the foreground until it is stopped, which is what launchd, systemd and Docker expect.

### `sync install` / `sync uninstall`

```bash
res sync install [--print]
```

Starts sync now and at every login, and restarts it if it crashes. Uses a launchd agent on macOS and a systemd user service on Linux. On Linux, run `loginctl enable-linger` once to start at boot without logging in. `--print` shows the service definition without installing it.

### Conflicts

- Only one side changed: that side's copy is used, including edits made while sync was stopped or offline
- Both sides changed the same file: edits are merged line by line against the last synced text, kept in `.res/sync-base/`. Text both sides added at the same spot, such as the end of the file, is kept from both, earlier edit first. Where both changed the same or adjacent existing lines, the last writer wins by edit time and the other version of those lines is discarded
- No last synced text to compare with, such as two different files with the same name on first sync: the newer file is kept whole
- One side edited a file the other deleted: the edit is kept

Edit times come from each machine's clock, so keep clocks in sync. The server must also run this version for conflicts to be resolved this way; older servers let a client that has not seen the latest version overwrite it.

## Retention commands

Default lock name when omitted is `[global]`.

### `retain content`

```bash
res retain content <id> [lockName]
```

### `retain range`

```bash
res retain range [lockName] \
  [--from <id>] \
  [--to <id>] \
  [--channel <id>]
```

Notes:

- Must include at least one of `--from` or `--to`
- IDs are numeric strings; invalid ranges error out

### `retain channel`

```bash
res retain channel <id> [lockName]
```

Adds a channel-level lock applied automatically to newly fetched content.

### `release content`

```bash
res release content <id> [lockName]
```

### `release range`

```bash
res release range [lockName] \
  [--from <id>] \
  [--to <id>] \
  [--channel <id>]
```

### `release channel`

```bash
res release channel <id> [lockName]
```

Removes a channel-level lock for newly fetched content.

## `content list`

List content items with filters and pagination.

```bash
res content list \
  [--channels <ids>] \
  [--retained <true|false>] \
  [--retained-by <names>] \
  [--page-size <count>] \
  [--page-offset <count>]
```

Options:

- `--channels <ids>`: comma-separated channel IDs to filter by
- `--retained <true|false>`: whether to restrict to only content retained by some lock (default: `true`)
- `--retained-by <names>`: only include content retained by the provided lock names (comma-separated; requires `--retained true`)
  - if provided but empty, defaults to `[global]`
- `--page-size <count>`: max number of matching items to return
- `--page-offset <count>`: number of matching items to skip before returning results

Output includes each item metadata and relative `filePath`.

## `content get-frontmatter`

Get a frontmatter value by key for a specific content item.

```bash
res content get-frontmatter <id> --key <name>
```

If no key options are provided, all frontmatter fields are returned.

```bash
res content get-frontmatter <id>
```

Or fetch multiple keys in one call:

```bash
res content get-frontmatter <id> --keys <name1,name2,...>
res content get-frontmatter <id> --key <name1> --key <name2>
```

Options:

- `--key <name>`: frontmatter key to read (repeatable)
- `--keys <names>`: comma-separated frontmatter keys to read

Output:

- Single-key output: JSON object with `id`, `key`, and `value` (`value` is `null` in JSON when key is not present)
- Multi-key output: JSON object with `id` and `values` map (`null` for missing keys)
- No-key output: JSON object with `id` and `values` map for all frontmatter fields

## `content set-frontmatter`

Set or remove frontmatter keys on a specific content item.

```bash
res content set-frontmatter <id> --updates <json>
```

Options:

- `--updates <json>`: JSON object of key/value updates
  - string, number, and boolean values are persisted as frontmatter string values
  - `null` removes a key from frontmatter

Example:

```bash
res content set-frontmatter 42 --updates '{"status":"read","rating":5,"oldKey":null}'
```

## `clean`

Delete unlocked content beyond configured max size.

```bash
res clean
```

Behavior:

- No-op when no `maxSizeMB` is configured
- Deletes oldest unlocked content first
- Preserves content with one or more locks
