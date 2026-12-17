# SPDX-License-Identifier: MIT
# The driver is built in the kernel tree (see README.md), the page side by the
# page. This installs the example program and runs the tests.
DESTDIR ?=
prefix ?= /usr/local

.PHONY: all install check check-linux
all:

install:
	install -d $(DESTDIR)$(prefix)/bin
	install -m 0755 examples/dom-hello $(DESTDIR)$(prefix)/bin/

# HTML is the file built by meta-mueller-embedded
HTML ?= ../../meta-mueller-embedded/build/tmp/deploy/images/qemuarm64/mueller-embedded-dom-image.html
check:
	node --test tests/domio.test.ts

check-linux:
	HTML="$(HTML)" node --test tests/linux.test.ts
