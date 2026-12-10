---
title: Project settings
description: Where the suite keeps per-project settings, why they are outside your repositories, and what stays inside.
---

## The rule

Settings only Pi reads do not belong in a repository. They would add files to it (or lines to its `.gitignore`) and nothing else could use them. Settings that other tools read, or that describe the project, do belong in it.

The suite therefore keeps each project's plugin settings in one directory on your machine:

```text
~/.pi/agent/projects/home/<path of the main checkout under ~>/
~/.pi/agent/projects/root/<absolute path>/          (a checkout outside your home)
```

`~/Projects/blog` is `~/.pi/agent/projects/home/Projects/blog/`. `$PI_CODING_AGENT_DIR` relocates the whole tree.

- **Keyed by the main checkout.** A linked worktree, and any subdirectory of either, uses its main checkout's directory, so every worktree of a repository shares one set of settings. A directory that is not in a Git repository is its own project.
- **Same on every machine that uses `~/Projects/<repo>`.** The key is the path under your home, so the Macs, the NUC and boxes agree. The files themselves are not synced: each machine has its own, and they can differ.
- **No project trust involved.** The directory is under `~/.pi/agent/`, which only you can write, unlike a repository's `.pi/` files.

## What is in it

| File | Read by |
| --- | --- |
| `tool-gate.json`, `tool-gate-rules.md` | [pi-tool-gate](/plugins/pi-tool-gate/): the project's permission rules, folder grants and classifier rules. It may only tighten the gate. |
| `<name>.json` for `copy`, `pi-subagents`, `pi-ship`, `next-prompt`, `cache-guard`, `model-waterfall`, `pi-pressure`, `pi-trends`, `pi-todo`, `mcp-json`, `pi-herdr` | The plugin of that name, merged on top of its `~/.pi/agent/<name>.json`. |
| `issues.json` | [pi-issues](/plugins/pi-issues/): `base`, `land`, `task`. |

A repository's own `.pi/<name>.json`, `.pi/tool-gate.local.json` and `.agents/<name>.json` files are not read. pi-tool-gate also holds the agent's own writes to `~/.pi/agent/tool-gate.json`, `tool-gate-rules.md` and `projects/`, even under a folder grant on `~`, so a session cannot loosen its gate.

## What stays in the repository

Files that Pi core or other harnesses read, or that describe the project:

- `AGENTS.md` and skills in `.agents/skills/`, which many harnesses read.
- Pi core's `.pi/settings.json` (resources and package declarations, so a checkout can load itself), `.pi/mcp.json`, `.pi/agents/` and `.pi/skills/`.
- `.mcp.json`, Claude Code's MCP format, which [pi-mcp-json](/plugins/pi-mcp-json/) loads in trusted projects.

## For remote clients and PiFi

The directory belongs to the host, like a checkout's path: a session on any host reads that host's copy, PiFi neither syncs nor edits it, and hosts may differ. Showing where they differ is tracked in PiFi's issues.
