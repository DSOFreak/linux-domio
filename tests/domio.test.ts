// SPDX-License-Identifier: MIT
// Tests of page/domio.ts in Chromium, with a fake vsock instead of Linux.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browser, type Page, sleep } from "./browser.ts";

// Runs in the page. connect() is what open("/dev/dom") is in Linux.
const FAKE = `
window.domio = { attachDomio, checkCss };
window.start = () => {
	document.body.innerHTML = '<div id="windows" style="position:absolute;inset:0;overflow:hidden"></div>';
	window.vsock = { listen(port, accept) { this.port = port; this.accept = accept; } };
	attachDomio(vsock, document.getElementById("windows"));
};
window.connect = ({ reading = true } = {}) => {
	const toPage = new TransformStream({}, { highWaterMark: 1e9 }, { highWaterMark: 1e9 });
	const toLinux = new TransformStream({ transform: (s, c) => c.enqueue(new TextEncoder().encode(s)) }, undefined, { highWaterMark: 0 });
	const writer = toPage.writable.getWriter();
	const program = {
		lines: [], rest: "", closed: false,
		bytes: (b) => void writer.write(new Uint8Array(b)).catch(() => {}),
		send(...lines) { this.bytes(new TextEncoder().encode(lines.map((l) => l + "\\n").join(""))); },
		end: () => writer.close(),
		crash: () => writer.abort(new Error("reset")),
		async read() {
			const reader = toLinux.readable.pipeThrough(new TextDecoderStream()).getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				const parts = (this.rest + value).split("\\n");
				this.rest = parts.pop();
				this.lines.push(...parts);
			}
		},
		async until(prefix) {
			for (let i = 0; i < 200; i++) {
				const at = this.lines.findIndex((l) => l.startsWith(prefix));
				if (at >= 0) return this.lines.splice(0, at + 1);
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error("no line " + prefix + " in " + JSON.stringify(this.lines));
		},
		async sync() {
			const token = String(Math.random());
			this.send("sync " + token);
			return (await this.until("ack " + token)).slice(0, -1);
		},
	};
	if (reading) program.read();
	vsock.accept({
		readable: toPage.readable, writable: toLinux.writable,
		close() { program.closed = true; toPage.writable.abort?.().catch(() => {}); writer.abort().catch(() => {}); },
	});
	return program;
};
window.frames_ = () => [...document.querySelectorAll(".domio-window")];
window.content = (n = 0) => frames_()[n].shadowRoot.querySelector(".content > div").shadowRoot;
window.settled = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
`;

let browser: Browser;
let page: Page;
let directory: string;

before(async () => {
	const source = await readFile(join(import.meta.dirname, "../page/domio.ts"), "utf8");
	const script = stripTypeScriptTypes(source).replace(/^export /gm, "") + FAKE;
	directory = await mkdtemp(join(tmpdir(), "domio-test-"));
	const file = join(directory, "test.html");
	await writeFile(file, `<!DOCTYPE html><meta charset="utf-8"><script type="module">${script}</script>`);
	browser = await Browser.start();
	page = await browser.open(`file://${file}`, { width: 1000, height: 700 });
	await page.waitFor("!!window.start");
});
after(async () => {
	await browser?.stop();
	if (directory) await rm(directory, { recursive: true });
});
beforeEach(() => page.eval("start()"));

/** Run the body of an async function in the page. */
const inPage = (body: string) => page.eval(`(async () => { ${body} })()`);

/** Send lines in a new session; returns the lines that came back. */
const session = (...lines: string[]): Promise<string[]> =>
	inPage(`window.p = connect(); p.send(...${JSON.stringify(lines)}); return p.sync();`);

test("listens on port 7000", async () => {
	assert.equal(await page.eval("vsock.port"), 7000);
});

test("builds and changes elements", async () => {
	const errors = await session(
		"title My  window", "add box div", "add h h1 box", "text h Grüezi\\n\\\\n ok", "attr h title a b  c",
		"style h color red", "class h big loud", "css .big { font-size: 33px }", "add gone p", "del gone",
	);
	assert.deepEqual(errors, []);
	assert.deepEqual(await inPage(`
		const h = content().getElementById("h");
		const style = getComputedStyle(h);
		return [frames_()[0].getAttribute("aria-label"), h.parentNode.id, h.textContent, h.title, h.className,
			style.color, style.fontSize, content().getElementById("gone")];
	`), ["My  window", "box", "Grüezi\n\\n ok", "a b  c", "big loud", "rgb(255, 0, 0)", "33px", null]);
});

test("del, clear and text forget the children", async () => {
	assert.deepEqual(await session(
		"add a div", "add b p a", "del a", "add a div", "add b p a", "clear a", "add b p a", "text a x", "add b p",
	), []);
	assert.deepEqual(await session("add a div", "del a", "text a x", "del root"),
		["error text a: no element a", "error del root: root cannot be removed, use clear"]);
});

test("svg elements get the svg namespace and keep their case", async () => {
	assert.deepEqual(await session(
		"add s svg", "attr s viewBox 0 0 10 10", "add d defs s", "add g linearGradient d", "add c circle s",
		"attr c r 4", "attr c fill url(#g)", "attr c transform rotate(45 5 5)", "add t text s", "text t Hi",
	), []);
	assert.equal(await inPage(`return content().getElementById("g") instanceof SVGLinearGradientElement`), true);
	assert.match((await session("add s svg", "add d div s"))[0]!, /not allowed in svg/);
});

test("get reports text, values and attributes", async () => {
	const lines = await session(
		"add i input", "attr i value a\\nb", "add c input", "attr c type checkbox", "attr c checked true",
		"add t p", "text t one\\ntwo \\\\", "attr t title T",
		"get i value", "get c checked", "attr c checked false", "get c checked", "get t text", "get t title", "get t nope",
	);
	assert.deepEqual(lines, [
		"value i value ab", "value c checked 1", "value c checked 0", "value t text one\\ntwo \\\\", "value t title T",
		"value t nope ",
	]);
});

test("events carry the data of the protocol", async () => {
	await session(
		"add b button", "text b Go", "on b click", "add i input", "on i input", "on root keydown", "on b pointerdown",
		"add f form", "add g button f", "text g Send", "attr g type submit", "on f submit",
	);
	const lines = await inPage(`
		const $ = (id) => content().getElementById(id);
		$("b").click();
		const r = $("b").getBoundingClientRect();
		$("b").dispatchEvent(new PointerEvent("pointerdown", { clientX: r.x + 3, clientY: r.y + 4 }));
		$("i").value = "7 8\\\\"; $("i").dispatchEvent(new Event("input", { bubbles: true }));
		$("root").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
		$("root").dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true }));
		$("root").dispatchEvent(new KeyboardEvent("keydown", { key: " " }));
		$("g").click();
		return p.sync();
	`);
	assert.deepEqual(lines, [
		"event click b ", "event pointerdown b 3 4", "event input i 7 8\\\\", "event keydown root Enter",
		"event keydown root  ", "event submit f ",
	]);
	assert.match(await page.eval("location.href"), /test\.html$/);
	assert.deepEqual(await inPage(`p.send("off b click"); await p.sync(); content().getElementById("b").click(); return p.sync()`), []);
});

test("refuses what is not on the lists and goes on", async () => {
	const refused = [
		"add x script", "add x iframe", "add x object", "add x embed", "add x link", "add x style", "add x meta",
		"add x SCRIPT", "add x template", "add x slot", "add x video", "add x canvas", "add x svg:use", "add x custom-tag",
		"add 1x p", "add a p", "add x p nowhere", "add root p", "add x", "add", "bogus", "on a load", "on a error",
		"attr a onclick alert(1)", "attr a ONCLICK alert(1)", "attr a style color:red", "attr a srcdoc x", "attr a id y",
		"attr a formaction x", "attr a popover auto", "attr a contenteditable true", "attr a is x", "attr a slot x",
		"attr l href javascript:alert(1)", "attr l href  javascript:alert(1)", "attr l href java\\nscript:alert(1)",
		"attr l href data:text/html,x", "attr l href file:///etc/passwd", "attr l href //evil.example/", "attr l ping http://x/",
		"attr l target _self", "attr l download x", "attr m src http://evil.example/x.png", "attr m src data:text/html,x",
		"attr m src x.png", "attr m srcset http://evil.example/x.png", "attr i type file", "attr i type image", "attr i src x",
		"attr a href https://example.org/", "attr f action http://evil.example/", "attr f method post",
		"attr c fill url(http://evil.example/#a)", "attr c href http://evil.example/", "attr c style x", "attr c xlink:href #a",
		"add x use s", "add x image s", "add x foreignObject s", "add x animate s", "add x set s", "add x script s",
		"style a color", "style a nonsense 1", "style a color nonsense", "style a cssText x",
	];
	// "style a color" is fine: it removes the property
	const fine = refused.splice(refused.indexOf("style a color"), 1);
	const lines = await inPage(`
		window.p = connect();
		p.send("add a p", "add l a", "add m img", "add i input", "add f form", "add s svg", "add c circle s");
		const result = {};
		for (const line of ${JSON.stringify([...refused, ...fine])}) { p.send(line); result[line] = await p.sync(); }
		return result;
	`);
	for (const line of refused) {
		assert.equal(lines[line].length, 1, `${line} was accepted`);
		assert.match(lines[line][0], /^error /, line);
	}
	assert.deepEqual(lines["style a color"], []);
	assert.deepEqual(await session("attr l href x"), ["error attr l: no element l"]);
});

test("links open elsewhere, so the machine keeps running", async () => {
	assert.deepEqual(await session("add l a", "attr l href https://example.org/"), []);
	assert.deepEqual(await inPage(`const l = content().getElementById("l"); return [l.target, l.rel]`),
		["_blank", "noopener noreferrer"]);
});

test("CSS cannot load anything, however it is written", async () => {
	const bad = [
		"a{background:url(http://evil.example/)}", "a{background:URL( 'http://evil.example/' )}",
		"a{background:u\\72l(http://evil.example/)}", "a{background:\\75 \\000072l(//evil.example/)}",
		"a{background:u\\r\\l(//evil.example/)}", "a{--x:u\\72l(http://evil.example/);background:var(--x)}",
		"a{content:'/*';background:url(//evil.example/);color:'*/'}", "/* ' */a{background:url(//evil.example/)}/* ' */",
		"a{content:\"\\\"\";background:url(//evil.example/)}", "a{content:'\\\\';background:url(//evil.example/);content:''}",
		"a{background:image-set('http://evil.example/' 1x)}", "a{background:-webkit-image-set(url(x) 1x)}",
		"a{background:image('http://evil.example/')}", "a{background:src('http://evil.example/')}",
		"a{background:cross-fade(url(x),url(y))}", "@import 'http://evil.example/';", "@\\69mport 'http://evil.example/';",
		"@IMPORT url(//evil.example/);", "@font-face{src:url(//evil.example/)}", "@namespace 'x';", "@document url(x){}",
		"a{background:url(data:text/html,x)}", "a{background:url(#a/../x)}", "a{background:url(x.png)}", "a{background:url()}",
		"a{filter:url(\"//evil.example/#x\")}", "a{background:url(/**/'http://evil.example/')}", "a{color:'open",
		"a{color:red}/* open", "a{background:expression(1)}", "a{background:element(#x)}", "a{content:'a\nb';}", "a\f{}",
		"a{--x: url (x); --y:url(//evil.example/)}", "a{background:<!--url(//evil.example/)-->}",
		"a{background:\u00d7url(//evil.example/)}",
	];
	const good = [
		"a{background:url(#grad)}", "a{background:url( \"data:image/png;base64,AAAA\" )}", "a{background:url(data:image/svg+xml,x)}",
		"a{color:rgb(1 2 3 / .5);width:calc(100% - (2 * var(--x)))}", "@media (max-width:300px) and (color){a{color:red}}",
		"@keyframes turn{to{transform:rotate(1turn)}}", ".b:not(.c):nth-child(2n + 1)::before{content:'\\2014 url(x)'}",
		"a{background:linear-gradient(#fff,#000)} /* url(x) */", "a{content:'it\\'s'}", "a{transition:all .2s cubic-bezier(0,0,1,1)}",
		"a{width:50%;height:1e2px}", "@supports (display:grid){a{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}}",
	];
	const result = await page.eval(`Object.fromEntries(${JSON.stringify([...bad, ...good])}.map((css) => {
		try { domio.checkCss(css); return [css, ""]; } catch (e) { return [css, e.message]; }
	}))`);
	for (const css of bad) assert.notEqual(result[css], "", `accepted: ${css}`);
	for (const css of good) assert.equal(result[css], "", `refused: ${css}`);
});

test("what got through the checks loads nothing", async () => {
	page.requests.length = 0;
	await session("add a p", "text a x", "css p{--x:u\\\\72l(http://evil.example/1);background:var(--x)}",
		"style a background u\\\\72l(http://evil.example/2)", "style a --y url(http://evil.example/3)",
		"style a background-image var(--y)", "css p{background:url(data:image/gif;base64,R0lGODlhAQABAAAAACw=)}");
	await sleep(300);
	assert.deepEqual(page.requests.filter((url) => !url.startsWith("data:image/")), []);
});

test("a session cannot leave its window", async () => {
	await session("add a div", "style a position fixed", "style a inset 0px", "style a z-index 99999",
		"style root width 200px", "style root height 80px",
		"css :host{position:fixed!important;inset:0;z-index:9999;width:100vw;height:100vh} body,#windows{display:none}");
	const { window: w, hit, body } = await inPage(`
		await settled();
		const { width, height } = frames_()[0].getBoundingClientRect();
		return { window: [width, height], hit: document.elementFromPoint(900, 600)?.id, body: getComputedStyle(document.body).display };
	`);
	assert.ok(w[0] < 300 && w[1] < 200, `window is ${w}`);
	assert.equal(hit, "windows");
	assert.equal(body, "block");
});

test("sessions are separate and have their own IDs", async () => {
	await inPage(`
		window.a = connect(); window.b = connect();
		a.send("title A", "add x p", "text x from A"); b.send("title B", "add x p", "text x from B", "css p{color:red}");
		await a.sync(); await b.sync();
	`);
	assert.deepEqual(await inPage(`return [0, 1].map((n) => {
		const x = content(n).getElementById("x"); return [x.textContent, getComputedStyle(x).color === "rgb(255, 0, 0)"];
	})`), [["from A", false], ["from B", true]]);
	await inPage("a.end(); await settled()");
	assert.deepEqual(await page.windows(), ["B"]);
	await inPage("b.crash(); await settled()");
	assert.deepEqual(await page.windows(), []);
	assert.deepEqual(await page.eval("[a.closed, b.closed]"), [true, true]);
});

test("lines may be cut anywhere, and too long ones are skipped", async () => {
	const lines = await inPage(`
		window.p = connect();
		const bytes = [...new TextEncoder().encode("add h h1\\ntext h Zürich ❄\\n")];
		for (const b of bytes) p.bytes([b]);
		p.send("text h " + "x".repeat(9000), "text h " + "y".repeat(8185));
		return p.sync();
	`);
	assert.deepEqual(lines, ["error line longer than 8192 bytes"]);
	assert.equal(await inPage(`return content().getElementById("h").textContent.length`), 8185);
});

test("answers stay within the length of a line", async () => {
	const [line] = await inPage(`
		window.p = connect();
		p.send("add i input", ..."12345".split("").map(() => "attr i value " + "ü\\\\\\\\".repeat(2000)), "get i value");
		return p.sync();
	`);
	assert.ok(Buffer.byteLength(line) <= 8192, `${Buffer.byteLength(line)} bytes`);
	assert.match(line, /^value i value (ü\\\\)+ü?$/);
});

test("memory is bounded", async () => {
	const lines = await inPage(`
		window.p = connect();
		const text = "x".repeat(8000);
		for (let i = 0; i < 200; i++) p.send("add t" + i + " p", "text t" + i + " " + text);
		return p.sync();
	`);
	assert.ok(lines.length > 50 && lines.every((l: string) => l.endsWith("the window holds too much text")));
	// What is removed can be used again
	assert.deepEqual(await inPage(`p.send("clear root", "add t p", "text t " + "x".repeat(8000)); return p.sync()`), []);
	assert.match((await inPage(`
		for (let i = 0; i < 5200; i++) p.send("add e" + i + " b");
		return p.sync()`)).at(-1), /too many elements/);
	assert.match((await inPage(`
		p.send("clear root"); for (let i = 0; i < 400; i++) p.send("css a{color:red}");
		return p.sync()`)).at(-1), /too much CSS/);
});

test("a program that never reads loses events, not its window", async () => {
	assert.equal(await inPage(`
		const q = connect({ reading: false });
		q.send("add b button", "on b click", "add t p");
		await settled();
		for (let i = 0; i < 5000; i++) content().getElementById("b").click();
		q.send("text t still here");
		await settled();
		return content().getElementById("t").textContent;
	`), "still here");
});

test("closing a window tells the program, then ends the connection", async () => {
	await session("title Bye", "add a p", "text a x");
	await inPage("await settled()");
	await page.closeWindow("Bye");
	assert.deepEqual(await page.windows(), []);
	assert.deepEqual(await page.eval(`p.until("event close")`), ["event close root"]);
	assert.deepEqual(await inPage(`p.send("text a still answered"); return p.sync()`), []);
	assert.equal(await page.eval("p.closed"), false);
	await page.waitFor("p.closed", 8000);
});

test("windows are placed side by side and stay inside", async () => {
	const boxes = () => inPage(`await settled(); return frames_().map((f) => {
		const r = f.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom];
	})`) as Promise<[number, number, number, number][]>;
	await inPage(`
		for (let i = 0; i < 4; i++) {
			const p = connect(); p.send("title " + i, "style root width 280px", "style root height 200px"); await p.sync(); await settled();
		}
	`);
	const apart = (list: [number, number, number, number][]) => list.every((a, i) => list.every((b, j) =>
		i === j || a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]));
	const inside = (list: [number, number, number, number][], w: number, h: number) =>
		list.every(([l, t, r, b]) => l >= 0 && t >= 0 && r <= w && b <= h);
	let list = await boxes();
	assert.ok(apart(list) && inside(list, 1000, 700), JSON.stringify(list));

	// Drag one to the corner, by its title bar
	const [l, t] = list[0]!;
	await page.drag(l + 50, t + 15, 5000, 5000);
	list = await boxes();
	assert.deepEqual([list[0]![0], list[0]![1]], [900, 659], "a part of the title bar stays");
	await page.drag(920, 670, l + 50, t + 15);
	list = await boxes();
	assert.ok(inside(list, 1000, 700), JSON.stringify(list));

	await page.resize(400, 500);
	list = await boxes();
	assert.ok(inside(list, 400, 500), JSON.stringify(list));
	await page.resize(1000, 700);
	list = await boxes();
	assert.ok(inside(list, 1000, 700), JSON.stringify(list));
});

test("where there is no room, every title bar stays in sight", async () => {
	await page.resize(390, 390);
	const free = await inPage(`
		for (let i = 0; i < 3; i++) {
			const p = connect(); p.send("title " + i, "style root width 340px", "style root height 600px"); await p.sync(); await settled();
		}
		return frames_().map((f) => {
			const r = f.getBoundingClientRect();
			return [document.elementFromPoint(r.x + 60, r.y + 15) === f, r.bottom <= 390 - 16];
		});
	`);
	await page.resize(1000, 700);
	assert.deepEqual(free, [[true, true], [true, true], [true, true]]);
});

test("a window moves with the arrow keys", async () => {
	await session("title K", "add a p", "text a x");
	const left = await inPage(`await settled(); const f = frames_()[0];
		f.shadowRoot.querySelector(".bar").focus(); return f.getBoundingClientRect().left`);
	await page.key("ArrowRight");
	assert.equal(await page.eval("frames_()[0].getBoundingClientRect().left"), left + 16);
});

test("the page had no errors", () => {
	assert.deepEqual(page.errors, []);
});
