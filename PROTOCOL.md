# Protocol of /dev/dom, version 1

Lines of UTF-8 text in both directions, each ending in `\n` and at most 8192
bytes long. Fields are separated by exactly one space. The last field is the
rest of the line; in it `\n` stands for a line end and `\\` for a backslash.

IDs match `[A-Za-z][A-Za-z0-9_-]*`, have at most 64 characters and belong to the
session. `root` is the content of the window and always exists. An element's ID
is also its `id` in the document, so `#ID` works in CSS.

A line that is refused has no effect; the answer is an `error` line and the
session goes on. Empty lines are ignored.

## Program to page

| Line | Meaning |
|---|---|
| `title TEXT` | Title of the window |
| `add ID TAG [PARENT]` | Create an element as last child of PARENT (default `root`) |
| `del ID` | Remove an element and its children |
| `clear ID` | Remove the children and the text of an element |
| `text ID TEXT` | Set the text; removes the children |
| `attr ID NAME VALUE` | Set an attribute, or `value` / `checked` / `disabled` of a control |
| `unattr ID NAME` | Remove an attribute |
| `style ID PROPERTY VALUE` | Set a CSS property; an empty VALUE removes it |
| `class ID NAMES` | Set the classes |
| `css TEXT` | Add CSS rules; they apply to this window only |
| `on ID EVENT` / `off ID EVENT` | Start or stop reporting an event |
| `get ID NAME` | Ask for `text`, `value`, `checked` or an attribute |
| `sync TOKEN` | Ask for `ack TOKEN` once everything before it is done |

Switches (`checked`, `disabled`, `hidden`, `selected`, `open`, `readonly`,
`required`, `multiple`, `reversed`) are on with any VALUE, also an empty one,
except `false`, `off` and `0`.

## Page to program

| Line | Meaning |
|---|---|
| `event TYPE ID DATA` | Something happened to an element named in `on` |
| `event close root` | The user closed the window; the program should exit |
| `value ID NAME DATA` | Answer to `get`; `checked` is `1` or `0`, what is not set is empty |
| `ack TOKEN` | Answer to `sync` |
| `error MESSAGE` | A line was refused |

DATA of an event:

| Events | DATA |
|---|---|
| `input` `change` | Value of the control; for a checkbox ask with `get ID checked` |
| `keydown` `keyup` | Name of the key: `a`, `7`, `Enter`, `ArrowLeft`, a space, ... |
| `pointerdown` `pointerup` `pointermove` `pointerenter` `pointerleave` `pointercancel` | `x y` in pixels from the top left corner of the element |
| `click` `dblclick` `submit` `focus` `blur` | Empty; the space before it is still there |

`on root keydown` reports the keys of the whole window while it has the
keyboard; a click on the window is enough for that. Shortcuts with Ctrl or Meta
are not reported. Events bubble: `on root click` reports every click.

After `event close root` the window is gone. Lines are still answered for five
seconds, then the page ends the connection: reading gives end of file, writing
gives SIGPIPE and `EPIPE`.

Answers are never dropped. Events and errors are, once 512 lines wait for a
program that does not read; of a moving pointer only the last position waits.

## What is allowed

Everything below is a list of what is accepted; anything else is refused. The
lists themselves are at the top of [page/domio.ts](page/domio.ts).

- **Elements**: text, lists, tables, `img`, `a`, `details`, `progress`, `meter`,
  and all form controls. In `svg`: shapes, `text`, `tspan`, gradients,
  `clipPath`, `g`, `defs`. Not `script`, `style`, `link`, `meta`, `iframe`,
  `object`, `embed`, `template`, `canvas`, media, custom elements, SVG `use`,
  `image`, `foreignObject` and animation elements.
- **Attributes**: those that are plain text or numbers, `aria-*`, `data-*`, and
  the drawing attributes of SVG. Not `on*`, `style` (use `style`), `id`, `action`
  and the like.
- **URLs**: `src` of `img` takes `data:image/`. `href` of `a` takes `http:`,
  `https:` and `mailto:`, and always opens a new tab. `type` of `input` is not
  `file` or `image`.
- **CSS**: all properties. `url()` takes `#id` and `data:image/`. Other functions
  are allowed if they cannot load anything; `@import`, `@font-face` and
  `@namespace` are refused. Escapes and comments are understood, so they hide
  nothing.
- A form never sends anything; `submit` is only reported.

| Limit | |
|---|---|
| Windows per machine | 64 |
| Elements per window, nesting | 5000, 64 |
| Text, attributes and styles per window | 1 Mi characters |
| CSS rules per window | 256 lines, 256 Ki characters |

## Looks

Plain elements already match the page. These CSS variables are the palette of
the page, for use in `css` and `style`:

| Variable | Use |
|---|---|
| `--io-surface`, `--io-raised`, `--io-ground` | Window, controls on it, wells in it |
| `--io-ink`, `--io-soft` | Text, secondary text |
| `--io-line`, `--io-line-strong` | Borders |
| `--io-accent`, `--io-good`, `--io-warn`, `--io-bad` | Accent and states |
| `--io-font`, `--io-mono` | Fonts |

A window is as wide as its content, up to the width of the IO-DOM. Give `root` a
`width` if the content changes its size. With `prefers-reduced-motion`
animations and transitions are off.

## Vsock

The driver connects to port 7000 of CID 2 (the page), once per `open()`. The
connection carries the lines and nothing else.
