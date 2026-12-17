# Plan: linux-domio

## Goal

A program in Linux draws into the web page that Linux runs in, through an
ordinary device file. `echo` is enough to use it.

## Design

    program -- /dev/dom -- domio.c -- dom_link.c -- AF_VSOCK port 7000 -- domio.ts -- window

- **The driver only passes bytes.** The protocol is known to the program and the
  page. The driver is small, and a new command needs no new kernel.
- **One connection per `open()`.** The kernel closes files of dead programs, so
  their windows go away without any bookkeeping.
- **`dom_link` is separate**, since the snow globe driver needs the same stream.
- **The page trusts nothing.** Commands, elements, attributes, events and CSS
  functions are lists of what is allowed. CSS is read with a small tokenizer that
  follows the CSS syntax, because text search misses `u\72l(`.
- **Two shadow roots per window**: the outer one has the title bar, the inner one
  the program's elements. Between them is a box with `contain: layout paint`, so
  that `position: fixed` and `:host` rules stay inside as well.
- **Bounded everywhere**: the kernel side by the credit of vsock, the page by the
  limits in PROTOCOL.md. A program that writes fast is slowed down, one that does
  not read loses events.
- **Windows place themselves** beside or below older ones. One that the user
  moved stays. In a small pane they overlap, but every title bar stays in sight.

## Steps

- [x] `page/domio.ts` with its protocol
- [x] `dom_link` and `/dev/dom`
- [x] Tests of the page side with a fake vsock
- [x] Recipes, page layout and splitter in meta-mueller-embedded
- [x] End-to-end tests with Linux in Chromium

## Tests

| File | Shows |
|---|---|
| `tests/domio.test.ts` | Commands, events, refusals, CSS, limits, closing, placing of windows |
| `tests/linux.test.ts` | Shell, poll, several programs, kill, SIGPIPE, a fast writer, 400 opens without a leak, splitter, small screen, reboot, power-off |

## State

Works in Chromium. Not tested in Firefox and Safari.

Ideas, not planned: giving a new window the keyboard; resizing windows.
