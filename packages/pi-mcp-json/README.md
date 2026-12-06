# pi-mcp-json

A Pi extension that loads a repository's `.mcp.json` (Claude Code's project format, also read by several other harnesses) as MCP servers in Pi. Pi's own project file is `.pi/mcp.json`; this adds the shared one so a repository that already has a `.mcp.json` works without a copy.

Part of [Pi Plugins](https://github.com/justmytwospence/pi-plugins). Reference: <https://pi-plugins.vercel.app/plugins/pi-mcp-json/>.

## Install

Install the suite and select only this component. Merge this object into the `packages` array of `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "source": "git:github.com/justmytwospence/pi-plugins",
  "extensions": ["packages/pi-mcp-json/src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Alternatively, `pi install git:github.com/justmytwospence/pi-plugins` loads every suite component; use `pi config` to keep only the ones you want, then `/reload`. One Git ref versions every selected component.

## Behavior

- At session start it reads `<repository root>/.mcp.json` and registers each usable server with `pi.registerMcpServer`. A server removed from the file is unregistered at the next session start (`/reload`).
- **Only in trusted projects.** The file is repository content that starts processes. In an untrusted project nothing is loaded and a notice says so once.
- A server with the same name in a Pi `mcp.json` (`~/.pi/agent/mcp.json` or the project's `.pi/mcp.json`) wins; `/mcp` shows the override.
- Pi's fields pass through (`type`, `command`, `args`, `env`, `cwd`, `url`, `headers`, `oauth`, `timeout`, `exposure`, `toolExposure`, `description`, `enabled`); other keys are dropped. A stdio server's `cwd` defaults to the repository root and a relative one resolves against it.
- `${VAR}` and `${VAR:-default}` are expanded from the environment in `command`, `args`, `url`, `env` and `headers`.
- Skipped, with a notice naming the server and why: invalid names (Pi allows letters, digits, `_` and `-`), `"type": "sse"`, unknown types, entries with neither `command` nor `url`, an unset variable with no default, and `env` or `headers` values starting with `!` (Pi would run those as commands).

## Settings

`mcp-json.json` in this project's settings directory (`~/.pi/agent/projects/home/<path under ~>/mcp-json.json`, or `~/.pi/agent/mcp-json.json` for every project):

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` loads nothing. |
| `exclude` | `[]` | Server names in `.mcp.json` not to register. |

## Development

```sh
npm ci
npm run check
```
