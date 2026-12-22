# pi-prose-width

Wraps prose in Pi's transcript at a readable measure, 80 columns by default, while fenced code blocks and tables keep the full width of the terminal. It applies to Markdown Pi draws: assistant and user messages, thinking, and extensions' Markdown, unless an instance explicitly opts out.

Example of the result (illustration, not a screenshot):

~~~
Line length matters because the eye has to travel back to the start of
the next line after every line it reads, and the longer that journey,
the more likely it is to land on the wrong line.

```sh
  echo "a long command line keeps the whole width of the pane, as code should, instead of wrapping at the measure"
```
~~~

Part of [Pi Plugins](https://github.com/justmytwospence/pi-plugins). Reference: <https://pi-plugins.vercel.app/plugins/pi-prose-width/>.

## Install

Install the suite and select only this component. Merge this object into the `packages` array of `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "source": "git:github.com/justmytwospence/pi-plugins",
  "extensions": ["packages/pi-prose-width/src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Alternatively, `pi install git:github.com/justmytwospence/pi-plugins` loads every suite component; use `pi config` to keep only the ones you want, then `/reload`. One Git ref versions every selected component. Do not also enable a standalone copy of this component: Pi does not deduplicate different packages that register the same tools, commands or shortcuts.

To try it alone from a checkout of the suite repository, for one run:

```sh
pi -e ./packages/pi-prose-width
```

No `npm install` is needed to run it: the package.json has no `dependencies`; Pi supplies its peer dependencies.

## How it works

Pi's `Markdown` component (pi-tui) renders a message one top-level token at a time and then wraps every line at the full width. The extension patches `renderToken` on that class, which extensions share with the host:

- A paragraph, heading, list or blockquote is rendered and wrapped at the measure.
- Every other token (code, tables, rules, LaTeX) is rendered at the width it was given.
- A list or quote that holds a table, or a code block with a line longer than the measure minus 6 columns, keeps the full width.
- When the terminal is no wider than the measure, prose wraps at the terminal's width.

A pane narrower than the measure keeps its own width. Two things improve at every width:

- A URL or path longer than the row breaks after a separator (`/`, `\`, `?`, `&`, `#`, `=`) in the row's second half, where Pi would cut it wherever the columns ran out. One that fits a row stays whole, and one without a separator to break at is cut as before.
- A wrapped line of code hangs under its start, two columns deeper than its own indent and at most a third of the pane, so a continuation does not read as a new line. Code still gets the full width, and lines that fit are untouched.

Only breaks and leading spaces change. There is no continuation mark, because a terminal's own copy would pick it up, and [pi-copy](https://pi-plugins.vercel.app/plugins/pi-copy/) can still copy the line whole.

For example, in a 46-column pane (an illustration, not a screenshot):

```text
Pi's own wrapping                              with pi-prose-width
~/Projects/pi-plugins/packages/pi-prose-widt   ~/Projects/pi-plugins/packages/
h/src/index.ts first, then read                pi-prose-width/src/index.ts first, then read

  if (width < 8) return                          if (width < 8) return
wrapTextWithAnsi(line, width); // too narrow       wrapTextWithAnsi(line, width); // too
to matter                                          narrow to matter
```

The patch is shared by the sessions of a process and removed when the last one that uses it ends; a `/reload` re-reads the configuration. `/prose-width off`, and the per-instance opt-out below, give Pi's own wrapping back, long paths and code included. Text that other components draw themselves (tool output, diffs, tables) is not affected. Changing the measure makes every `Markdown` component drop its cached lines, so existing messages rewrap the next time they are drawn.

## Full-width embedded Markdown

Extensions can opt an individual `Markdown` instance out of the prose measure, for example inside a width-managed panel:

```ts
const markdown = new Markdown(text, 0, 0, theme);
Object.assign(markdown, { [Symbol.for("pi-prose-width.skip")]: true });
```

Only the literal value `true` opts out. All tokens, including nested lists and quotes, then use Pi's original rendering at the supplied width (not necessarily the terminal's full width). Other instances and the global measure are unaffected. This optional convention needs no import from or dependency on pi-prose-width; without the plugin, Pi simply ignores the marker.

Set the marker before the first render. If you change or remove it after rendering, call `markdown.invalidate()` and request a UI redraw as usual; the marker does not automatically invalidate cached lines. Global measure changes and plugin shutdown/reload retain their normal cache invalidation behavior, and the instance marker survives reload.

## Commands

| Command | Effect |
|---|---|
| `/prose-width` | Show the current measure |
| `/prose-width <columns>` | Set the measure for this Pi process |
| `/prose-width off` (or `0`) | Turn wrapping at the measure off |

The command does not write any file; the configured value applies again on the next start.

## Configuration

The measure is taken from, in order:

1. the `PROSE_WIDTH` environment variable;
2. `width` in `~/.pi/agent/prose-width.json` (`$PI_CODING_AGENT_DIR` honored);
3. the default, 80.

`0` or `off` turns it off. A value that is not a non-negative number is ignored and the next source is used; an unreadable or invalid file falls back to 80.

```json
{ "width": 80 }
```

## Requirements and costs

Nothing external. It reads `~/.pi/agent/prose-width.json` at load and writes nothing.

## Limitations

`renderToken` is private to pi-tui. If a Pi release removes it, the extension throws at load ("pi-tui's Markdown has no renderToken to patch") rather than misdraw.

## Development

```sh
cd packages/pi-prose-width
npm ci
npm run check
```

`check` runs `tsc --noEmit` and then the Vitest suite (`vitest run`, `test/**/*.test.ts`). For the full suite, the repository root's `npm run check` runs every component's check after the root loader test.

## License

MIT. See [LICENSE](./LICENSE).
