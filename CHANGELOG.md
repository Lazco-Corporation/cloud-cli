# Changelog

All releases of `@lazco/cli` are in this file.
The newest release is at the top.

## [0.3.4]

### Changed

- The macOS binaries are signed with the Developer ID of Lazco Corporation and notarized by Apple.

### Fixed

- macOS no longer asks for the keychain password again after "Always Allow" when `lazco` is upgraded, or when two versions run at once.
  The first run after the upgrade from 0.3.3 or older can ask once more for each profile.
  Restart every running `lazco mcp` after that upgrade.
- `scripts/install.sh` replaces the binary instead of writing into it, so macOS no longer kills an upgraded `lazco` on its first run.
  A `lazco` that is a symbolic link is replaced by the file itself.
- `scripts/install.sh` refuses a Linux that uses musl, such as Alpine, and names the npm package.
  Before, it reported success and left a binary that does not start.

## [0.3.3]

### Fixed

- An SSO sign-in survives two `lazco` processes that wake from sleep together and both refresh it.
  A process uses the pair another one stored in the meantime, instead of writing an older pair over it.
  A sleep that starts in the few milliseconds between its last check and its request or keychain write can still end the sign-in.
- A process that finds its SSO sign-in ended no longer deletes a profile that was signed in again in the meantime.
- A refresh of an SSO sign-in that gets no answer is sent once more, and waits 10 seconds for each try instead of 60.

## [0.3.2]

### Fixed

- A command that waits on a task, such as `lazco compute power set`, stops waiting when the task ends `cancelled`, and fails with `CLI_TASK_FAILED` as it does for `failed`.
  A task ends `cancelled` when another action replaced it, such as a force stop that overruled a graceful shutdown that was still running.
  Before, the wait ran on until its timeout.
- The MCP description of an async tool says to read the task until its status is `completed`, `failed` or `cancelled`.

## [0.3.1]

### Fixed

- The `--help` of a command group says when it leaves out commands because a feature of the organization is off, as `lazco compute ptr --help` does while `reverseDns` is off.
  It writes one `lazco: note:` line to stderr for each such feature, with the feature's name and up to six of the commands it hides.
  stdout and the commands it lists are unchanged.

## [0.3.0]

### Added

- `lazco mcp --only <prefix>` offers only the tools whose command path starts with the given words, such as `--only "labs artifacts" --only "labs pages"`.
  It only removes tools from what `--allow-writes`, `--allow-spend`, the token's scope and the organization's features allow.
  A word matches only a whole word, so `--only "labs art"` matches no command.
  A spend tool keeps its quote tool, and an async tool keeps the task tool, even outside the prefixes.
  The server does not start when a prefix matches no command with an MCP tool, and the error names the prefix.
  When a later API spec leaves a prefix with no command, the running server writes one warning to stderr and offers no tool for it.
  It filters the local tool list only, and does not limit what the credential may call.
- `lazco mcp install --only <prefix>` writes each prefix into the client's entry. It does not check the prefixes. The server checks them when it starts.

## [0.2.1]

### Fixed

- `lazco auth login` with the browser exits after it prints the sign-in.
  It kept running when the browser held a spare connection open to the CLI, though the sign-in was already stored.

## [0.2.0]

### Added

- `lazco labs artifacts publish <path>` and `lazco labs artifacts update <artifact-id> <path>`, and the MCP tools `labs_artifacts_publish` and `labs_artifacts_update`, publish a Lazco Artifact from one HTML or Markdown file, or from a directory with one entry file and the images, CSS and fonts it uses.
  In a directory, every file or directory whose name starts with a dot is skipped, so a `.env` is never published.
  The command refuses a file type that an artifact may not hold, more than 100 files, and more than 5 MiB, before it sends anything.
  An update reads the current version first and sends it as `If-Match`, unless `--if-match` gives it, so a change made since then fails instead of being overwritten.

### Changed

- The browser page that ends an SSO sign-in uses the Lazco design, in the dark theme.

## [0.1.0]

### Added

- The `lazco` command, with every Lazco Cloud API operation as a command, read from the API's machine spec at run time.
- JSON on stdout, one error shape on stderr with fixed `CLI_` codes, and exit codes 0 and 1.
- `--describe`, `--dry-run`, `--fields`, `--page-all`, `--json`, `--yes`, `--wait`, `--timeout`, `--human`, `--profile` and `--api-url`.
- An `Idempotency-Key` on every request whose operation declares one, kept the same on every retry, so a retry after a lost answer never charges twice.
  Where the spec requires the header, `--idempotency-key <key>` chooses it, and a run with a generated key and no final answer names the key on stderr.
- A command that spends asks the API for a quote first, shows it on stderr, asks or needs `--yes`, and spends exactly the quoted amount from the account balance.
  `--dry-run` asks for the quote only, `--quote-id` with `--expected-amount` spends with a quote you already have, and a refused quote is never replaced by a new one.
- `lazco auth login` with your Lazco account in a browser (`--sso`), on this machine or with a code on another device (`--device`), or with an API token (`--with-token`), kept in the OS keychain, or in the config file with mode 0600 when there is no keychain.
- `lazco auth status`, and `lazco auth logout`, which revokes an SSO sign-in.
- An SSO sign-in refreshes its access token by itself, and two processes of one profile share one refresh.
- `lazco profile list` and `profile use`.
- `lazco labs pages deployments create <site> <directory>` and the MCP tool `labs_pages_create_deployment` publish a local directory to a Lazco Pages site, upload only the changed files, and wait until the site is live.
- `lazco mcp`, a local MCP server over stdio, and `lazco mcp install` for eight MCP clients.
- `lazco mcp --allow-writes --allow-spend` adds the tools that spend from the account balance, each with its quote tool, and asks the user through MCP elicitation when the client supports it.
- Binaries for macOS, Linux and Windows on the GitHub release, and `scripts/install.sh`.
