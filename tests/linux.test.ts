// SPDX-License-Identifier: MIT
// End to end: the built HTML file in Chromium, driven from the shell of Linux.
//
//   HTML=/path/to/mueller-embedded-dom-image.html node --test tests/linux.test.ts
//
// SHOTS=/some/directory keeps screenshots.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { join, resolve } from "node:path";
import { Browser, Guest, type Page, sleep } from "./browser.ts";

const DEFAULT = "../../../meta-mueller-embedded/build/tmp/deploy/images/qemuarm64/mueller-embedded-dom-image.html";
const html = resolve(process.env.HTML ?? join(import.meta.dirname, DEFAULT));

let browser: Browser;
let page: Page;
let guest: Guest;

const shot = async (name: string) => {
	if (process.env.SHOTS) await page.screenshot(join(process.env.SHOTS, `${name}.png`));
};
const noWindows = () => page.waitFor(`!document.querySelector(".domio-window")`);

before(async () => {
	browser = await Browser.start();
	page = await browser.open(`file://${html}`);
	guest = new Guest(page);
	await guest.boot();
});
after(() => browser?.stop());

test("an empty IO-DOM says how to start", async () => {
	// The snow globe, if it is there, takes the place of the hint
	await guest.run("[ ! -e /sys/class/snowglobe ] || echo 0 > /sys/class/snowglobe/globe0/enable");
	await page.waitFor(`!document.querySelector(".background")?.childElementCount`);
	assert.match(await page.eval(`document.getElementById("hint").innerText`), /^Type .* in the terminal/);
	assert.notEqual(await page.eval(`getComputedStyle(document.getElementById("hint")).display`), "none");
	await shot("empty");
});

test("/dev/dom is a character device for root and its group", async () => {
	assert.match(await guest.run("ls -l /dev/dom"), /^crw-rw---- /);
});

test("the shell draws into the page", async () => {
	await guest.run("exec 3<>/dev/dom; echo 'add h h1' >&3; echo 'text h Hello' >&3");
	await page.waitFor(`document.querySelector(".domio-window")`);
	assert.equal(await page.inWindow("/dev/dom", `$("h").tagName + " " + $("h").textContent`), "H1 Hello");
	assert.equal(await page.eval(`getComputedStyle(document.getElementById("hint")).display`), "none");
	await shot("hello");
});

test("events and answers come back, and poll waits for them", async () => {
	// `read -t` of the shell is poll() with a timeout
	assert.equal(await guest.run("read -t 1 line <&3 || echo nothing"), "nothing");
	await guest.run("echo 'add b button' >&3; echo 'text b Go' >&3; echo 'on b click' >&3; echo 'sync 7' >&3");
	assert.equal(await guest.run(`read -r -t 5 line <&3; echo "$line"`), "ack 7");
	await guest.type(`echo "@""wait"; read -r -t 10 line <&3; echo "@""[$line]"\r`);
	await sleep(300);
	await page.clickInWindow("/dev/dom", "b");
	for (let i = 0; i < 50 && !(await guest.screen()).includes("@[event click b"); i++) await sleep(50);
	assert.match(await guest.screen(), /@\[event click b ?\]/);
});

test("closing the descriptor removes the window", async () => {
	await guest.run("exec 3>&-");
	await noWindows();
});

test("several programs have a window each; killing one removes its own", async () => {
	await guest.run("dom-hello & one=$!; sleep 1; dom-hello & two=$!; sleep 1");
	assert.deepEqual(await page.windows(), ["Hello", "Hello"]);
	await page.clickInWindow("Hello", "count"); // finds the first
	await sleep(300);
	assert.equal(await page.inWindow("Hello", `$("count").textContent`), "Pressed: 1");
	await shot("two");
	await guest.run("kill -9 $one; sleep 1");
	assert.deepEqual(await page.windows(), ["Hello"]);
	assert.equal(await page.inWindow("Hello", `$("count").textContent`), "Pressed: 0");
});

test("the close button ends the program and the terminal gets the keyboard", async () => {
	await page.closeWindow("Hello");
	await noWindows();
	await guest.run("wait $two");
	assert.equal(await page.eval(`document.activeElement.tagName`), "TEXTAREA");
});

test("a program that ignores the close button gets SIGPIPE", async () => {
	await guest.run(`(exec <>/dev/dom >&0; echo title Deaf; while sleep 0.2; do echo title Deaf; done) & sleep 1`);
	await page.closeWindow("Deaf");
	await noWindows();
	await guest.run("wait $!; [ $? -eq 141 ]", 15000);
});

test("a fast writer is slowed down, nothing is lost", async () => {
	const start = Date.now();
	const output = await guest.run(
		`exec 3<>/dev/dom; echo 'add t p' >&3; yes 'text t ${"x".repeat(80)}' | head -n 40000 >&3; ` +
		`echo 'text t done' >&3; echo 'get t text' >&3; echo 'add a-b p a' >&3; read -r line <&3; echo "$line"; ` +
		`read -r line <&3; echo "$line"; exec 3>&-`, 60000);
	assert.deepEqual(output.split("\n"), ["value t text done", "error add a-b: no element a"]);
	assert.ok(await page.eval("ioDom.vm.vsock.stats.bytesIn") > 40000 * 88);
	console.log(`40000 lines in ${Date.now() - start} ms`);
});

test("opening and closing 200 times leaks nothing", async () => {
	const open = (n: number) => guest.run(`for i in $(seq ${n}); do : 4<>/dev/dom; done`, 60000);
	const memory = async () => {
		await guest.run("sleep 1; echo 3 > /proc/sys/vm/drop_caches");
		return Number(await guest.run("awk '/^MemFree/ { print $2 }' /proc/meminfo"));
	};
	// The snow globe, if it is there, keeps a connection of its own
	await noWindows();
	const connections = await page.eval("ioDom.vm.vsock.stats.open");
	await open(200); // fills the caches
	const before = await memory();
	await open(200);
	const lost = before - await memory();
	console.log(`MemFree changed by ${-lost} KiB`);
	assert.ok(lost < 200, `${lost} KiB lost`); // less than 1 KiB each; a socket takes more
	await noWindows();
	assert.equal(await page.eval("ioDom.vm.vsock.stats.open"), connections);
	assert.equal(await page.eval("ioDom.vm.vsock.stats.violations"), 0);
});

test("the splitter moves with mouse and keys, and is remembered", async () => {
	const share = async () => Number(await page.eval(`document.getElementById("splitter").getAttribute("aria-valuenow")`));
	const x = () => page.eval(`(() => { const r = document.getElementById("splitter").getBoundingClientRect(); return r.x + r.width / 2; })()`);
	const columns = await page.eval("ioDom.term.cols");
	await page.drag(await x(), 400, 420, 400);
	assert.equal(await share(), 30);
	assert.ok(await page.eval("ioDom.term.cols") < columns);
	await guest.run(`[ "$(stty size | cut -d' ' -f2)" = ${await page.eval("ioDom.term.cols")} ]`);
	await page.eval(`document.getElementById("splitter").focus()`);
	await page.key("ArrowRight");
	assert.equal(await share(), 32);
	await shot("splitter-focus");
	assert.equal(await page.eval(`Math.round(localStorage.getItem("io-dom.split"))`), 32);
	await page.click(await x(), 400);
	await page.click(await x(), 400, 2);
	assert.equal(await share(), 50);
});

test("a small screen stacks the halves and keeps the windows inside", async () => {
	await guest.run("dom-hello & dom-hello & sleep 1");
	await page.resize(390, 800, true);
	await sleep(500);
	await shot("small");
	const [terminal, right, bottom] = await page.eval(`[
		document.getElementById("terminal").getBoundingClientRect().bottom,
		...["right", "bottom"].map((side) => Math.max(...[...document.querySelectorAll(".domio-window")]
			.map((w) => w.getBoundingClientRect()[side])))]`);
	assert.ok(terminal < 400 && right <= 390 && bottom <= 800);
	assert.equal(await page.eval(`document.getElementById("splitter").getAttribute("aria-orientation")`), "horizontal");
	await page.resize(1400, 850);
});

test("reboot starts the machine again and keeps the disk", async () => {
	await guest.run("echo kept > /home/root/file");
	await page.eval("window.first = ioDom.vm, undefined");
	await guest.type("reboot\r");
	await page.waitFor("ioDom.vm && ioDom.vm !== first", 60000);
	await guest.boot();
	assert.deepEqual(await page.windows(), []);
	assert.equal(await guest.run("cat /home/root/file"), "kept");
	await guest.run("dom-hello & sleep 1");
	assert.deepEqual(await page.windows(), ["Hello"]);
});

test("after a power-off, Enter starts it", async () => {
	await guest.type("poweroff\r");
	await page.waitFor("!ioDom.vm", 60000);
	await sleep(300);
	assert.match(await guest.screen(), /The machine is off\.\nPress Enter or click here/);
	assert.deepEqual(await page.windows(), []);
	await shot("off");
	await page.eval("ioDom.term.focus()");
	await page.key("Enter");
	await guest.boot();
	await guest.run("uname -a");
});

test("the page had no errors and loaded nothing", () => {
	assert.deepEqual(page.errors, []);
	assert.deepEqual(page.requests.filter((url) => !/^(file|data):/.test(url)), []);
});
