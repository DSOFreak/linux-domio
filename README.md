# linux-domio

`/dev/dom`: a Linux character device that draws into a web page. It is made for
a Linux that itself runs in that page, compiled to WebAssembly (unkernel).

    exec 3<>/dev/dom
    echo 'add h h1' >&3
    echo 'text h Hello' >&3
    exec 3>&-

Every `open()` is a window in the page; it disappears when the last descriptor
closes, also if the program crashed. Programs send lines of text and read events
back: see [PROTOCOL.md](PROTOCOL.md), and
[examples/dom-hello](examples/dom-hello) for a complete program in shell.

| Path | |
|---|---|
| `driver/domio.c` | The device |
| `driver/dom_link.c`, `dom_link.h` | Byte streams to the page, for this and other drivers |
| `driver/Kconfig`, `Makefile`, `domio.config` | For `drivers/dom/` of the kernel |
| `page/domio.ts` | The page side: one file, no dependencies |
| `tests/browser.ts` | Drives Chromium and the Linux in it, without packages |

## Using a program

Start it with one descriptor for both directions:

    program <>/dev/dom >&0

`read`, `write` and `poll` act as on a stream socket. Opening gives `ENODEV` if
the page does not serve the device. The device belongs to root, mode 0660.

## Building it in

There are no loadable modules. Copy `driver/*.c`, `Kconfig` and `Makefile` to
`drivers/dom/`, `dom_link.h` to `include/linux/`, add the directory to
`drivers/Kconfig` and `drivers/Makefile`, and set `CONFIG_DOMIO=y`. It needs
`CONFIG_VSOCKETS` and the transport of unkernel. With Yocto,
[meta-unkernel](https://github.com/DSOFreak/meta-unkernel) does this for a directory named in
`UNKERNEL_EXTRA_DRIVERS`; [meta-mueller-embedded](https://github.com/DSOFreak/meta-mueller-embedded)
shows how, and builds an HTML file to try it.

In the page, once per boot:

    import { attachDomio } from "./domio.ts";
    attachDomio(vm.vsock, emptyPositionedElement);

## Tests

With Node 24 or newer and Chromium:

    make check                          # page side alone, with a fake vsock
    make check-linux HTML=image.html    # Linux in the page

## Licences

`driver/` is GPL-2.0-only ([LICENSE-GPL-2.0](LICENSE-GPL-2.0)), everything else MIT
([LICENSE-MIT](LICENSE-MIT)).
