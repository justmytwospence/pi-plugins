---
title: Project .mcp.json
description: Load a repository's .mcp.json servers, Claude Code's format, as MCP servers in trusted Pi projects.
plugin: pi-mcp-json
---

## Quick reference

- **Use it for:** A repository that already has a `.mcp.json` (Claude Code's project format) works in Pi without a second copy in `.pi/mcp.json`.
- **Enable:** Select `packages/pi-mcp-json/src/index.ts` with [`pi config`](/guides/install/#enable-an-explicit-subset).
- **Controls:** None. It reads the file at session start; `/reload` picks up changes. `/mcp` lists the servers.
- **Settings:** `mcp-json.json` in the project's [settings directory](/guides/project-config/): `enabled` (default `true`) and `exclude` (server names to skip).
- **Requirements, cost & privacy:** A trusted project, because the file starts processes. No inference or remote calls of its own; the servers it registers are yours to vet.
- **Integrations & limits:** A server with the same name in a Pi `mcp.json` wins. Pi-only options (`exposure`, `toolExposure`, `oauth` scopes) pass through when present but belong in `.pi/mcp.json` or `~/.pi/agent/mcp.json`, not the shared file.

Pi reads MCP servers from `~/.pi/agent/mcp.json` and a trusted project's `.pi/mcp.json`. Other harnesses, Claude Code first, read the repository's root `.mcp.json`. This extension registers that file's servers through Pi's extension API so the shared file is enough.

## What is loaded

At session start the extension reads `<repository root>/.mcp.json`, translates each server and registers it with `pi.registerMcpServer`. Registration is per session: a server removed from the file is unregistered at the next session start.

Pi's fields pass through: `type`, `command`, `args`, `env`, `cwd`, `url`, `headers`, `oauth`, `timeout`, `exposure`, `toolExposure`, `description` and `enabled`. Other keys are dropped. A stdio server's `cwd` defaults to the repository root, and a relative `cwd` resolves against it. `${VAR}` and `${VAR:-default}` expand from the environment in `command`, `args`, `url`, `env` and `headers`.

A notice names each skipped server and why. Entries are skipped for an invalid name (Pi allows letters, digits, `_` and `-`), `"type": "sse"`, an unknown type, neither `command` nor `url`, an unset variable with no default, and `env` or `headers` values that start with `!`, which Pi would run as commands.

## Trust

`.mcp.json` is repository content that starts processes, exactly like Pi's own `.pi/mcp.json`, so the extension reads it only in a trusted project. In an untrusted project it loads nothing and says so once. Its own settings need no trust: they live under `~/.pi/agent/`, which only you can write.

## Settings

`mcp-json.json` goes in the project's settings directory (`~/.pi/agent/projects/home/<path under ~>/`) or, for every project, in `~/.pi/agent/`.

```json
{ "enabled": true, "exclude": ["chrome-devtools"] }
```

See [Project settings](/guides/project-config/) for where its settings live and the [source](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-mcp-json) for the translation rules.
