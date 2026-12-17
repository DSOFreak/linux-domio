// SPDX-License-Identifier: MIT
// The page side of /dev/dom: every open() of the device in Linux is one
// connection on vsock port 7000, and one window in the IO-DOM.
//
//   Linux program --lines--> Session.run() --> elements in the window
//   user's clicks --events--> Output --lines--> Linux program
//
// The program is not trusted by the page. Everything it sends is checked
// against the lists below; what is not listed is refused with an `error`
// line. The window is a shadow DOM inside a clipping box, so neither its
// elements nor its CSS reach anything outside. PROTOCOL.md has the details.

/** The port the driver connects to (DOMIO_PORT in driver/domio.c). */
export const DOMIO_PORT = 7000;

/** What is needed of a connection and of `vm.vsock` of the unkernel SDK. */
export interface Connection {
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<Uint8Array | string>;
	close(): void;
}
export interface Vsock {
	listen(port: number, onConnection: (connection: Connection) => void): unknown;
}

/** Limits of one session, so that no program can fill the page's memory. */
const MAX_SESSIONS = 64;
const MAX_LINE = 8192; // bytes, in both directions
const MAX_ELEMENTS = 5000;
const MAX_DEPTH = 64;
const MAX_TEXT = 1 << 20; // characters of text, attributes and styles together
const MAX_CSS = 1 << 18; // characters of CSS rules
const MAX_SHEETS = 256; // `css` lines
const MAX_PENDING = 512; // lines waiting for the program to read them
/** After the user closed the window, the program has this long to exit. */
const CLOSE_GRACE_MS = 5000;

// ---------------------------------------------------------------------------
// What a program may use

const words = (text: string) => new Set(text.trim().split(/\s+/));

const HTML_TAGS = words(`
	div span p h1 h2 h3 h4 h5 h6 header footer main section article nav aside hgroup address
	ul ol li dl dt dd table caption colgroup col thead tbody tfoot tr th td figure figcaption img hr br wbr
	a abbr b bdi bdo blockquote cite code data del dfn em i ins kbd mark pre q s samp small strong sub sup time u var
	form fieldset legend label input textarea button select option optgroup datalist output progress meter
	details summary`);

const SVG_TAGS = words(`
	svg g defs title desc path rect circle ellipse line polyline polygon text tspan
	linearGradient radialGradient stop clipPath`);

/** Attributes whose value is only text to the browser. */
const TEXT_ATTRIBUTES = words(`
	title alt role lang dir hidden tabindex translate datetime abbr scope headers colspan rowspan span
	name value placeholder label for list min max step minlength maxlength size rows cols wrap pattern
	autocomplete inputmode enterkeyhint spellcheck low high optimum start reversed
	disabled checked selected multiple readonly required open width height`);

/** Attributes of SVG elements. Some take CSS values, so all are checked as CSS. */
const SVG_ATTRIBUTES = words(`
	viewBox preserveAspectRatio x y x1 y1 x2 y2 cx cy r rx ry fx fy dx dy d points pathLength width height
	transform offset gradientTransform gradientUnits spreadMethod stop-color stop-opacity
	fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin
	stroke-miterlimit stroke-dasharray stroke-dashoffset opacity color display visibility overflow
	clip-path clip-rule clipPathUnits vector-effect shape-rendering text-rendering paint-order
	font-family font-size font-style font-weight letter-spacing word-spacing text-anchor text-decoration
	dominant-baseline alignment-baseline baseline-shift rotate textLength lengthAdjust`);

/** Attributes that are on or off; "false", "0" and "off" switch them off. */
const SWITCHES = words("disabled checked selected multiple readonly required open hidden reversed");

/** Types of <input>. Not `file` (reads the user's disk) and `image` (loads). */
const INPUT_TYPES = words(`
	text search number range checkbox radio button submit reset color date time datetime-local month week
	email tel url password hidden`);

const EVENTS = words(`
	click dblclick input change submit keydown keyup focus blur
	pointerdown pointerup pointermove pointerenter pointerleave pointercancel`);

/** CSS functions and selectors with parentheses. url() is handled apart. */
const CSS_FUNCTIONS = words(`
	var env calc min max clamp round mod rem abs sign sin cos tan asin acos atan atan2 pow sqrt hypot log exp
	rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark
	linear-gradient radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient
	repeating-conic-gradient -webkit-linear-gradient -webkit-radial-gradient
	matrix matrix3d perspective rotate rotate3d rotatex rotatey rotatez scale scale3d scalex scaley scalez
	skew skewx skewy translate translate3d translatex translatey translatez
	blur brightness contrast drop-shadow grayscale hue-rotate invert opacity saturate sepia
	cubic-bezier steps linear repeat minmax fit-content counter counters attr
	circle ellipse inset polygon path rect xywh
	not is where has host lang dir nth-child nth-last-child nth-of-type nth-last-of-type
	and or selector style`);

const CSS_AT_RULES = words("media supports container layer keyframes -webkit-keyframes property starting-style");

/** A refused line; the message goes to the program. */
class Refused extends Error {}

/** A URL for an image: data only, nothing that needs the network. */
function isImageData(url: string): boolean {
	return /^data:image\/[a-z0-9.+-]+[;,]/i.test(url);
}

/**
 * Check CSS from a program, throw Refused if it could load something.
 *
 * This reads the text as a browser does (CSS Syntax Level 3): an escaped
 * `u\72l(` is url(, a comment may stand anywhere but inside a word, and
 * quotes hide both. So it cannot be fooled the way a search for "url(" can.
 */
export function checkCss(css: string): void {
	const end = css.length;
	let i = 0;

	if (/[\0\f\r]/.test(css)) throw new Refused("CSS with a control character");

	/** The character of the escape at css[i] (a backslash), i moves behind it. */
	const escape = (): string => {
		i++;
		const hex = /^[0-9a-f]{1,6}/i.exec(css.slice(i, i + 6));
		if (!hex) return css[i++] ?? "";
		i += hex[0].length;
		if (/\s/.test(css[i] ?? "")) i++;
		const code = parseInt(hex[0], 16);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
	};
	/** The string starting with the quote at css[i]. */
	const string = (): string => {
		const quote = css[i++];
		let text = "";
		while (i < end && css[i] !== quote) {
			if (css[i] === "\n") throw new Refused("CSS with an unfinished string");
			if (css[i] === "\\" && css[i + 1] === "\n") i += 2;
			else if (css[i] === "\\") text += escape();
			else text += css[i++];
		}
		if (i >= end) throw new Refused("CSS with an unfinished string");
		i++;
		return text;
	};
	const word = (): string => {
		let text = "";
		while (i < end) {
			if (css[i] === "\\" && css[i + 1] !== "\n") text += escape();
			else if (/[-\w\u0080-\uffff]/.test(css[i]!)) text += css[i++];
			else break;
		}
		return text.toLowerCase();
	};

	while (i < end) {
		const c = css[i]!;
		if (css.startsWith("/*", i)) {
			const close = css.indexOf("*/", i + 2);
			if (close < 0) throw new Refused("CSS with an unfinished comment");
			i = close + 2;
		} else if (c === '"' || c === "'") {
			string();
		} else if (c === "@") {
			i++;
			const rule = word();
			if (!CSS_AT_RULES.has(rule)) throw new Refused(`CSS rule @${rule} is not allowed`);
		} else if (/[-\w\\\u0080-\uffff]/.test(c)) {
			const name = word();
			if (!name) i++; // a backslash before a line end
			if (css[i] !== "(") continue;
			i++;
			if (name !== "url") {
				if (!CSS_FUNCTIONS.has(name)) throw new Refused(`CSS function ${name}() is not allowed`);
				continue;
			}
			while (/\s/.test(css[i] ?? "")) i++;
			let url = "";
			if (css[i] === '"' || css[i] === "'") url = string();
			else while (i < end && css[i] !== ")") url += css[i] === "\\" ? escape() : css[i++];
			if (!isImageData(url) && !/^#[\w-]+\s*$/.test(url)) {
				throw new Refused("CSS url() takes only #id and data:image/");
			}
		} else {
			i++;
		}
	}
}

// ---------------------------------------------------------------------------
// Lines

/** Cuts a byte stream into lines; undefined stands for a line that was too long. */
class LineReader {
	private buffer = new Uint8Array(MAX_LINE);
	private used = 0;
	private tooLong = false;
	private decoder = new TextDecoder();

	*lines(chunk: Uint8Array): Generator<string | undefined> {
		for (let at = 0; at < chunk.length;) {
			let end = chunk.indexOf(10, at);
			const complete = end >= 0;
			if (!complete) end = chunk.length;
			if (this.used + end - at > MAX_LINE) this.tooLong = true;
			if (!this.tooLong) {
				this.buffer.set(chunk.subarray(at, end), this.used);
				this.used += end - at;
			}
			at = end + 1;
			if (!complete) return;
			yield this.tooLong ? undefined : this.decoder.decode(this.buffer.subarray(0, this.used));
			this.used = 0;
			this.tooLong = false;
		}
	}
}

/** Split off `count` fields at single spaces; the rest of the line comes last. */
function fields(line: string, count: number): string[] {
	const result: string[] = [];
	while (result.length < count) {
		const space = line.indexOf(" ");
		if (space < 0) break;
		result.push(line.slice(0, space));
		line = line.slice(space + 1);
	}
	result.push(line);
	return result;
}

const unescape = (text: string) => text.replace(/\\([n\\])/g, (_, c) => (c === "n" ? "\n" : "\\"));
const escape = (text: string) => text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");

/** Lines to the program. It may read slowly or never, so they are bounded. */
class Output {
	private waiting: { text: string; key?: string }[] = [];
	private writer: WritableStreamDefaultWriter<Uint8Array | string>;
	private busy = false;
	private wakeup: (() => void)[] = [];
	closed = false;

	constructor(connection: Connection) {
		this.writer = connection.writable.getWriter();
		this.writer.closed.catch(() => this.close());
	}

	/** An answer the program asked for; never dropped. */
	answer(text: string) {
		this.push({ text });
	}

	/**
	 * An event or an error; dropped if the program does not read. Of several
	 * waiting in a row with the same `key` (a moving pointer) the last stays.
	 */
	notify(text: string, key?: string) {
		const last = this.waiting.at(-1);
		if (key && last?.key === key) last.text = text;
		else if (this.waiting.length < MAX_PENDING) this.push({ text, key });
	}

	/** Resolves once there is room: commands wait while answers pile up. */
	room(): Promise<void> | undefined {
		if (this.waiting.length < MAX_PENDING || this.closed) return;
		return new Promise((resolve) => this.wakeup.push(resolve));
	}

	close() {
		this.closed = true;
		this.waiting = [];
		for (const resolve of this.wakeup.splice(0)) resolve();
	}

	private push(line: { text: string; key?: string }) {
		if (this.closed) return;
		this.waiting.push(line);
		if (!this.busy) void this.send();
	}

	private async send() {
		this.busy = true;
		try {
			while (this.waiting.length) {
				const { text } = this.waiting.shift()!;
				await this.writer.write(`${text}\n`);
				for (const resolve of this.wakeup.splice(0)) resolve();
			}
		} catch {
			this.close(); // the program is gone
		}
		this.busy = false;
	}
}

/** Cut a line to the protocol's length, between two characters. */
function cut(line: string): string {
	if (line.length * 3 < MAX_LINE) return line;
	const bytes = new TextEncoder().encode(line);
	if (bytes.length < MAX_LINE) return line;
	let end = MAX_LINE - 1;
	while ((bytes[end]! & 0xc0) === 0x80) end--;
	// Do not leave half of an escape `\n` or `\\`
	return new TextDecoder().decode(bytes.subarray(0, end)).replace(/(^|[^\\])((?:\\\\)*)\\$/, "$1$2");
}

// ---------------------------------------------------------------------------
// Windows

/**
 * The frame around a session. The colours come from the page through custom
 * properties (--io-...); the second value applies if the page sets none.
 */
const FRAME_CSS = `
:host {
	position: absolute; left: 0; top: 0; display: flex; flex-direction: column; box-sizing: border-box;
	width: max-content; min-width: min(200px, 100%); max-width: calc(100% - 2 * 16px);
	max-height: calc(100% - 2 * 16px); pointer-events: auto;
	background: var(--io-surface, #1d262b); color: var(--io-ink, #e8e6df);
	border: 1px solid var(--io-line, #35434a); border-radius: 8px; overflow: hidden;
	box-shadow: 0 1px 2px #0005, 0 10px 28px #0005;
	font: 15px/1.45 var(--io-font, system-ui, sans-serif);
}
:host(:focus-within) { border-color: var(--io-line-strong, #52646d); }
.bar {
	flex: none; display: flex; align-items: center; height: 30px; padding-left: 12px;
	font: 12px/1 var(--io-mono, ui-monospace, monospace); color: var(--io-soft, #98a6aa);
	border-bottom: 1px solid var(--io-line, #35434a); cursor: grab; touch-action: none; user-select: none;
	-webkit-user-select: none;
}
.bar:active { cursor: grabbing; }
:host(:focus-within) .bar { color: var(--io-ink, #e8e6df); }
.title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 30px; }
button {
	flex: none; width: 36px; height: 30px; padding: 0; border: 0; background: none; color: inherit; cursor: pointer;
	display: grid; place-items: center;
}
button:hover { background: var(--io-raised, #2a363c); color: var(--io-ink, #e8e6df); }
.bar:focus-visible, button:focus-visible { outline: 2px solid var(--io-accent, #d9a441); outline-offset: -2px; }
/* Keeps the session inside: clips it and holds its position:fixed elements */
.content { flex: 1 1 auto; min-height: 0; overflow: auto; contain: layout paint; isolation: isolate; }
@media (pointer: coarse) { .bar { height: 40px; } button { width: 48px; height: 40px; } }
`;

/** How plain elements look in a window. :where() lets any rule of a program win. */
const CONTENT_CSS = `
:host { display: block; }
#root { max-width: 100%; padding: 14px 16px; outline: none; overflow-wrap: break-word; }
*, ::before, ::after { box-sizing: border-box; }
[hidden] { display: none !important; }
:where(h1, h2, h3, h4, h5, h6, p, ul, ol, dl, pre, figure, blockquote, table, fieldset) { margin: 0 0 10px; }
:where(h1, h2, h3, h4, h5, h6) { line-height: 1.25; font-weight: 600; }
:where(h1) { font-size: 22px; } :where(h2) { font-size: 18px; } :where(h3, h4, h5, h6) { font-size: 15px; }
:where(#root > :last-child) { margin-bottom: 0; }
:where(a) { color: var(--io-accent, #d9a441); }
:where(code, pre, kbd, samp, output) { font-family: var(--io-mono, ui-monospace, monospace); }
:where(button, input, select, textarea) {
	font: inherit; color: inherit; background: var(--io-raised, #2a363c); accent-color: var(--io-accent, #d9a441);
	border: 1px solid var(--io-line-strong, #52646d); border-radius: 5px; padding: 6px 10px;
}
:where(button, select, summary) { cursor: pointer; }
:where(button:hover:not(:disabled)) { background: var(--io-line, #35434a); }
:where(button:active:not(:disabled)) { background: var(--io-line-strong, #52646d); }
:where(:disabled) { opacity: .5; cursor: default; }
:where(input[type=range], input[type=checkbox], input[type=radio]) { padding: 0; }
:where(progress, meter) { accent-color: var(--io-accent, #d9a441); }
:where(img, svg) { max-width: 100%; }
:where(hr) { border: 0; border-top: 1px solid var(--io-line, #35434a); }
:where(:focus-visible):not(#root) { outline: 2px solid var(--io-accent, #d9a441); outline-offset: 2px; }
@media (pointer: coarse) { :where(button, input:not([type=checkbox], [type=radio]), select) { min-height: 40px; } }
@media (prefers-reduced-motion: reduce) {
	*, ::before, ::after { animation: none !important; transition: none !important; }
}
`;

function styleSheet(css: string): CSSStyleSheet {
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(css);
	return sheet;
}

/** Space between windows and around them, in pixels. */
const GAP = 16;
/** Height of a title bar, at most. */
const BAR = 41;
/** A window is not made lower than this to fit in. */
const MIN_HEIGHT = 160;

interface Box { x: number; y: number; w: number; h: number }

const overlap = (a: Box, b: Box) =>
	Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
	Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** All windows of one boot: where they are and which one is on top. */
class Desk {
	readonly area: HTMLElement;
	readonly frames: Frame[] = [];
	private top = 0;
	private sizes = new ResizeObserver(() => this.arrange());

	constructor(area: HTMLElement) {
		this.area = area;
		this.sizes.observe(area);
	}

	add(frame: Frame) {
		this.frames.push(frame);
		this.area.append(frame.host);
		this.sizes.observe(frame.host);
		this.raise(frame);
	}

	remove(frame: Frame) {
		const at = this.frames.indexOf(frame);
		if (at < 0) return;
		this.frames.splice(at, 1);
		this.sizes.unobserve(frame.host);
		frame.host.remove();
		this.arrange();
	}

	raise(frame: Frame) {
		if (frame.host.style.zIndex !== `${this.top}`) frame.host.style.zIndex = `${++this.top}`;
	}

	/** The pane or a window changed its size, or a window is gone. */
	arrange() {
		for (const frame of this.frames) {
			frame.measure();
			if (!frame.moved) {
				const others = this.others(frame);
				const now = this.cost(frame.place(), others);
				const best = now ? this.findPlace(frame.box, others) : undefined;
				if (best && this.cost(best, others) < now) frame.wanted = { x: best.x, y: best.y };
			}
			frame.show();
		}
	}

	/** The windows `frame` gives way to: older ones, and those the user moved. */
	private others(frame: Frame): Box[] {
		const at = this.frames.indexOf(frame);
		return this.frames.filter((f, i) => i < at || (f.moved && f !== frame)).map((f) => f.box);
	}

	/**
	 * How bad a place is: the area covered of other windows, where their title
	 * bars count five times, and the area below the pane twice. 0 is free.
	 */
	private cost(box: Box, others: Box[]): number {
		const below = Math.max(0, box.y + box.h - (this.area.clientHeight - GAP));
		return others.reduce((sum, o) => sum + overlap(box, o) + 4 * overlap(box, { ...o, h: BAR }), 2 * box.w * below);
	}

	/** Beside or below the other windows, else where it covers the least. */
	private findPlace({ w, h }: Box, others: Box[]): Box {
		const maxX = Math.max(GAP, this.area.clientWidth - w - GAP);
		const maxY = Math.max(GAP, this.area.clientHeight - MIN_HEIGHT - GAP);
		const xs = [GAP, ...others.map((o) => o.x + o.w + GAP), maxX].filter((x) => x <= maxX);
		const ys = [GAP, this.area.clientHeight - h - GAP, ...others.flatMap((o) => [o.y + o.h + GAP, o.y + BAR + 4])]
			.filter((y) => y >= GAP && y <= maxY);
		xs.sort((a, b) => a - b);
		ys.sort((a, b) => a - b);

		let best = { x: GAP, y: GAP, w, h };
		for (const y of ys) {
			for (const x of xs) {
				const box = { x, y, w, h };
				if (this.cost(box, others) < this.cost(best, others)) best = box;
			}
		}
		return best;
	}
}

/** One window: title bar, close button, and the box the session draws in. */
class Frame {
	readonly host = document.createElement("div");
	readonly content: ShadowRoot;
	/** Where it should be; place() keeps it in the pane. */
	wanted = { x: GAP, y: GAP };
	box: Box = { x: 0, y: 0, w: 0, h: 0 };
	/** The user moved it: do not place it automatically any more. */
	moved = false;
	/** The user moved it partly out of the pane, to see what is below. */
	private outside = false;
	private scroller = document.createElement("div");
	private desk: Desk;
	private bar = document.createElement("div");
	private titleText = document.createElement("span");
	private closeButton = document.createElement("button");

	constructor(desk: Desk, onClose: () => void) {
		this.desk = desk;
		const shadow = this.host.attachShadow({ mode: "open" });
		shadow.adoptedStyleSheets = [styleSheet(FRAME_CSS)];
		this.host.className = "domio-window";
		this.host.setAttribute("role", "region");

		this.bar.className = "bar";
		this.bar.tabIndex = 0;
		this.bar.setAttribute("role", "group");
		this.titleText.className = "title";
		this.closeButton.type = "button";
		this.closeButton.innerHTML =
			'<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" stroke-width="1.5"/></svg>';
		this.bar.append(this.titleText, this.closeButton);

		this.scroller.className = "content";
		const inner = document.createElement("div");
		this.scroller.append(inner);
		this.content = inner.attachShadow({ mode: "open" });
		shadow.append(this.bar, this.scroller);

		this.setTitle("/dev/dom");
		this.closeButton.addEventListener("click", onClose);
		this.host.addEventListener("pointerdown", () => desk.raise(this), true);
		this.host.addEventListener("focusin", () => desk.raise(this));
		this.bar.addEventListener("pointerdown", (event) => this.drag(event));
		this.bar.addEventListener("keydown", (event) => this.moveByKey(event));
	}

	setTitle(text: string) {
		this.titleText.textContent = text;
		this.host.setAttribute("aria-label", text);
		this.bar.setAttribute("aria-label", `${text}: move with the arrow keys`);
		this.closeButton.setAttribute("aria-label", `Close ${text}`);
	}

	/** Take the size the window has if nothing limits it but the pane. */
	measure() {
		const { scrollTop } = this.scroller;
		this.host.style.maxHeight = "";
		this.box = { ...this.box, w: this.host.offsetWidth, h: this.host.offsetHeight };
		this.scroller.scrollTop = scrollTop;
	}

	/** Where `wanted` is in a pane of the present size. */
	place(): Box {
		const { clientWidth, clientHeight } = this.desk.area;
		const { w, h } = this.box;
		const between = (low: number, value: number, high: number) => Math.max(low, Math.min(value, high));
		let { x, y } = this.wanted;
		if (this.outside) {
			// The user pushed it aside: a part of the title bar stays
			x = between(100 - w, x, clientWidth - 100);
			y = between(0, y, clientHeight - BAR);
		} else {
			const margin = this.moved ? 0 : GAP;
			x = Math.max(margin, Math.min(x, clientWidth - w - margin));
			y = Math.max(margin, Math.min(y, clientHeight - Math.min(h, this.moved ? h : MIN_HEIGHT) - margin));
		}
		return { x, y, w, h };
	}

	/** Put the window at its place; one that reaches below the pane scrolls. */
	show() {
		this.box = this.place();
		const { x, y, h } = this.box;
		this.host.style.transform = `translate(${x}px, ${y}px)`;
		const room = this.desk.area.clientHeight - y - GAP;
		if (!this.moved && h > room) {
			this.host.style.maxHeight = `${room}px`;
			this.box.h = this.host.offsetHeight;
		}
	}

	private moveTo(x: number, y: number) {
		const { clientWidth, clientHeight } = this.desk.area;
		const { w, h } = this.box;
		this.moved = true;
		this.wanted = { x, y };
		this.outside = x < 0 || y < 0 || x + w > clientWidth || y + h > clientHeight;
		this.show();
		this.wanted = { x: this.box.x, y: this.box.y };
	}

	private drag(down: PointerEvent) {
		if (down.button !== 0 || this.closeButton.contains(down.target as Node)) return;
		const { x, y } = this.box;
		const move = (event: PointerEvent) => {
			if (event.pointerId === down.pointerId) {
				this.moveTo(x + event.clientX - down.clientX, y + event.clientY - down.clientY);
			}
		};
		const end = () => {
			this.bar.removeEventListener("pointermove", move);
			this.bar.removeEventListener("lostpointercapture", end);
		};
		this.bar.setPointerCapture(down.pointerId);
		this.bar.addEventListener("pointermove", move);
		this.bar.addEventListener("lostpointercapture", end);
	}

	private moveByKey(event: KeyboardEvent) {
		const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
		if (!direction || event.target !== this.bar) return;
		event.preventDefault();
		const step = event.shiftKey ? 1 : 16;
		this.moveTo(this.box.x + direction[0]! * step, this.box.y + direction[1]! * step);
	}
}

// ---------------------------------------------------------------------------
// Sessions

type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const isControl = (element: Element): element is Control =>
	element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;

/** What the session knows about one of its elements. */
interface Item {
	element: HTMLElement | SVGElement;
	depth: number;
	/** Characters kept per text, attribute and style, for MAX_TEXT. */
	sizes: Map<string, number>;
	listeners: Map<string, (event: Event) => void>;
}

/** The program's side of one window: reads its lines and changes the window. */
class Session {
	private connection: Connection;
	private desk: Desk;
	private items = new Map<string, Item>();
	private ids = new Map<Element, string>();
	private output: Output;
	private frame: Frame;
	private textSize = 0;
	private cssSize = 0;
	private sheets: CSSStyleSheet[];
	private graceTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(connection: Connection, desk: Desk) {
		this.connection = connection;
		this.desk = desk;
		this.output = new Output(connection);
		this.frame = new Frame(desk, () => this.closedByUser());

		const root = document.createElement("div");
		root.id = "root";
		root.tabIndex = -1; // a click on the window gives it the keyboard
		this.sheets = [styleSheet(CONTENT_CSS)];
		this.frame.content.adoptedStyleSheets = this.sheets;
		this.frame.content.append(root);
		// A form must never load a page; the program gets `submit` if it asked
		this.frame.content.addEventListener("submit", (event) => event.preventDefault(), true);
		this.register("root", root, 0);
		desk.add(this.frame);
	}

	/** Runs until the program closes the device (or the machine stops). */
	async run(): Promise<void> {
		const reader = this.connection.readable.getReader();
		const lines = new LineReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				for (const line of lines.lines(value)) {
					this.handle(line);
					await this.output.room();
				}
			}
		} catch {
			// The connection was reset: the same as closed
		}
		clearTimeout(this.graceTimer);
		this.output.close();
		this.desk.remove(this.frame);
		this.connection.close();
	}

	private closedByUser() {
		this.desk.remove(this.frame);
		this.output.answer("event close root");
		// A program that does not listen gets end of file, then EPIPE
		this.graceTimer = setTimeout(() => this.connection.close(), CLOSE_GRACE_MS);
	}

	private handle(line: string | undefined) {
		try {
			if (line === undefined) throw new Refused(`line longer than ${MAX_LINE} bytes`);
			if (line) this.command(line);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const what = line ? `${fields(line, 2).slice(0, 2).join(" ").slice(0, 80)}: ` : "";
			this.output.notify(cut(`error ${escape(what + message)}`));
		}
	}

	private command(line: string) {
		const [command, rest = ""] = fields(line, 1) as [string, string?];
		switch (command) {
			case "title":
				return this.frame.setTitle(unescape(rest).slice(0, 200));
			case "add": {
				const [id = "", tag = "", parent = "root"] = rest.split(" ");
				return this.add(id, tag, parent);
			}
			case "del": {
				if (rest === "root") throw new Refused("root cannot be removed, use clear");
				const { element } = this.item(rest);
				this.forget(element);
				return element.remove();
			}
			case "clear":
				return this.clear(this.item(rest));
			case "text": {
				const [id = "", text = ""] = fields(rest, 1);
				const item = this.item(id);
				this.clear(item);
				this.account(item, "text", text.length);
				item.element.textContent = unescape(text);
				return;
			}
			case "attr": {
				const [id = "", name = "", value = ""] = fields(rest, 2);
				return this.setAttribute(this.item(id), name, unescape(value));
			}
			case "unattr": {
				const [id = "", name = ""] = fields(rest, 1);
				return this.removeAttribute(this.item(id), name);
			}
			case "style": {
				const [id = "", property = "", value = ""] = fields(rest, 2);
				return this.setStyle(this.item(id), property, unescape(value).trim());
			}
			case "class": {
				const [id = "", names = ""] = fields(rest, 1);
				const item = this.item(id);
				this.account(item, "class", names.length);
				return item.element.setAttribute("class", unescape(names));
			}
			case "css":
				return this.addCss(unescape(rest));
			case "on": {
				const [id = "", type = ""] = fields(rest, 1);
				return this.listen(id, type);
			}
			case "off": {
				const [id = "", type = ""] = fields(rest, 1);
				const { element, listeners } = this.item(id);
				const listener = listeners.get(type);
				if (listener) element.removeEventListener(type, listener);
				listeners.delete(type);
				return;
			}
			case "get": {
				const [id = "", name = ""] = fields(rest, 1);
				const value = this.read(this.item(id).element, name);
				return this.output.answer(cut(`value ${id} ${name} ${escape(value)}`));
			}
			case "sync":
				return this.output.answer(`ack ${rest}`);
			default:
				throw new Refused("unknown command");
		}
	}

	private item(id: string): Item {
		const item = this.items.get(id);
		if (!item) throw new Refused(`no element ${id.slice(0, 80)}`);
		return item;
	}

	private register(id: string, element: HTMLElement | SVGElement, depth: number) {
		this.items.set(id, { element, depth, sizes: new Map(), listeners: new Map() });
		this.ids.set(element, id);
	}

	/** Forget an element and everything inside it, before it is removed. */
	private forget(element: Element) {
		for (const child of element.children) this.forget(child);
		const id = this.ids.get(element);
		if (id === undefined) return;
		for (const size of this.items.get(id)!.sizes.values()) this.textSize -= size;
		this.items.delete(id);
		this.ids.delete(element);
	}

	private clear(item: Item) {
		for (const child of item.element.children) this.forget(child);
		this.account(item, "text", 0);
		item.element.replaceChildren();
	}

	/** Count the characters stored under `key` of an element. */
	private account(item: Item, key: string, size: number) {
		const total = this.textSize - (item.sizes.get(key) ?? 0) + size;
		if (total > MAX_TEXT) throw new Refused("the window holds too much text");
		this.textSize = total;
		if (size) item.sizes.set(key, size);
		else item.sizes.delete(key);
	}

	private add(id: string, tag: string, parentId: string) {
		if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)) throw new Refused("not a valid ID");
		if (this.items.has(id)) throw new Refused("the ID is in use");
		if (this.items.size > MAX_ELEMENTS) throw new Refused("too many elements");
		const parent = this.item(parentId);
		if (parent.depth >= MAX_DEPTH) throw new Refused("nested too deeply");

		const isSvg = parent.element instanceof SVGElement || tag === "svg";
		if (!(isSvg ? SVG_TAGS : HTML_TAGS).has(tag)) {
			throw new Refused(`element ${tag.slice(0, 40)} is not allowed${isSvg ? " in svg" : ""}`);
		}
		const element = isSvg
			? document.createElementNS(SVG_NAMESPACE, tag) as SVGElement
			: document.createElement(tag);
		element.id = id;
		if (element instanceof HTMLButtonElement) element.type = "button";
		parent.element.append(element);
		this.register(id, element, parent.depth + 1);
	}

	private setAttribute(item: Item, name: string, value: string) {
		const { element } = item;
		const set = () => {
			this.account(item, `attr ${name}`, value.length);
			element.setAttribute(name, value);
		};
		if (element instanceof SVGElement && SVG_ATTRIBUTES.has(name)) {
			checkCss(value);
			return set();
		}
		if (name === "type" && element instanceof HTMLInputElement) {
			if (!INPUT_TYPES.has(value)) throw new Refused(`input type ${value.slice(0, 40)} is not allowed`);
			return set();
		}
		if (name === "type" && element instanceof HTMLButtonElement) {
			if (!["button", "submit", "reset"].includes(value)) throw new Refused("not a button type");
			return set();
		}
		if (name === "src" && element instanceof HTMLImageElement) {
			if (!isImageData(value)) throw new Refused("src takes only data:image/");
			return set();
		}
		if (name === "href" && element instanceof HTMLAnchorElement) {
			if (!/^(https?:\/\/|mailto:)/i.test(value)) throw new Refused("href takes only http:, https: and mailto:");
			// Always in a new tab: leaving this page would end the machine
			element.target = "_blank";
			element.rel = "noopener noreferrer";
			return set();
		}
		if (!TEXT_ATTRIBUTES.has(name) && !/^(aria|data)-[a-z][a-z0-9-]*$/.test(name)) {
			throw new Refused("attribute not allowed");
		}
		if (SWITCHES.has(name)) return this.setSwitch(element, name, !/^(false|0|off)$/.test(value));
		if (name === "value" && isControl(element)) {
			this.account(item, "attr value", value.length);
			// Setting the same value again would move the text cursor
			if (element.value !== value) element.value = value;
			return;
		}
		set();
	}

	private removeAttribute(item: Item, name: string) {
		if (name === "id") throw new Refused("the ID stays");
		if (SWITCHES.has(name)) return this.setSwitch(item.element, name, false);
		if (name === "value" && isControl(item.element)) item.element.value = "";
		if (name === "type" && item.element instanceof HTMLButtonElement) {
			item.element.type = "button";
			return;
		}
		this.account(item, `attr ${name}`, 0);
		item.element.removeAttribute(name);
	}

	private setSwitch(element: Element, name: string, on: boolean) {
		element.toggleAttribute(name, on);
		// The attribute is only the initial state of these two
		if (name === "checked" && element instanceof HTMLInputElement) element.checked = on;
		if (name === "selected" && element instanceof HTMLOptionElement) element.selected = on;
	}

	private setStyle(item: Item, property: string, value: string) {
		if (!/^-?-?[a-z][\w-]*$/i.test(property)) throw new Refused("not a CSS property");
		const { style } = item.element;
		if (!value) {
			this.account(item, `style ${property}`, 0);
			style.removeProperty(property);
			return;
		}
		checkCss(value);
		if (!CSS.supports(property, value)) throw new Refused("not a valid value for this property");
		this.account(item, `style ${property}`, value.length);
		style.setProperty(property, value);
	}

	private addCss(css: string) {
		checkCss(css);
		if (this.sheets.length > MAX_SHEETS || this.cssSize + css.length > MAX_CSS) throw new Refused("too much CSS");
		this.cssSize += css.length;
		this.sheets.push(styleSheet(css));
		this.frame.content.adoptedStyleSheets = this.sheets;
	}

	private read(element: Element, name: string): string {
		if (name === "text") return element.textContent ?? "";
		if (name === "value" && (isControl(element) || element instanceof HTMLOutputElement)) return element.value;
		if (name === "checked" && element instanceof HTMLInputElement) return element.checked ? "1" : "0";
		if (!/^[A-Za-z][\w-]*$/.test(name)) throw new Refused("not an attribute");
		return element.getAttribute(name) ?? "";
	}

	private listen(id: string, type: string) {
		const { element, listeners } = this.item(id);
		if (!EVENTS.has(type)) throw new Refused("event not allowed");
		if (listeners.has(type)) return;
		const listener = (event: Event) => {
			const data = this.eventData(event, element);
			if (data === undefined) return;
			const repeats = type === "pointermove" || type === "input";
			this.output.notify(cut(`event ${type} ${id} ${escape(data)}`), repeats ? `${type} ${id}` : undefined);
		};
		listeners.set(type, listener);
		element.addEventListener(type, listener);
	}

	/** The DATA field of an event line, or undefined to report nothing. */
	private eventData(event: Event, element: Element): string | undefined {
		if (event instanceof KeyboardEvent) {
			// Leave shortcuts of the browser alone; AltGr counts as Ctrl+Alt
			if (event.isComposing || event.metaKey || (event.ctrlKey && !event.altKey)) return undefined;
			// No scrolling or quick search while the program uses the keys, but
			// Tab still moves on, and fields and buttons still work
			const inWindow = event.target instanceof Element && event.target.id === "root";
			if (inWindow && event.key !== "Tab") event.preventDefault();
			return event.key;
		}
		if (event.type.startsWith("pointer")) {
			const box = element.getBoundingClientRect();
			const { clientX, clientY } = event as PointerEvent;
			return `${Math.round(clientX - box.left)} ${Math.round(clientY - box.top)}`;
		}
		if (event.type === "input" || event.type === "change") {
			return isControl(event.target as Element) ? (event.target as Control).value : "";
		}
		return "";
	}
}

/**
 * Serve /dev/dom of a machine: one window in `windows` per open file.
 * Call it after every boot with an empty element. `windows` must be
 * positioned (it is the area the windows lie in).
 */
export function attachDomio(vsock: Vsock, windows: HTMLElement): void {
	const desk = new Desk(windows);
	let sessions = 0;
	vsock.listen(DOMIO_PORT, (connection) => {
		if (sessions >= MAX_SESSIONS) return connection.close();
		sessions++;
		void new Session(connection, desk).run().finally(() => sessions--);
	});
}
