// SPDX-License-Identifier: MIT
// Drives a headless Chromium over the DevTools protocol, without packages:
//
//   const browser = await Browser.start();
//   const page = await browser.open("file:///.../image.html", { width: 1400, height: 850 });
//   const guest = new Guest(page);          // the Linux in the page
//   await guest.boot();
//   console.log(await guest.run("uname -a"));
//   await page.screenshot("/tmp/shot.png");
//   await browser.stop();                   // ends only this browser
//
// Run with Node 24 or newer. CHROMIUM names another browser than /usr/bin/chromium.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Reply = { resolve: (result: any) => void; reject: (error: Error) => void };

export class Browser {
	private process: ChildProcess;
	private profile: string;
	private socket!: WebSocket;
	private replies = new Map<number, Reply>();
	private lastId = 0;
	/** Called for every event: the page's session, the method, its parameters. */
	listeners: ((session: string, method: string, params: any) => void)[] = [];

	private constructor(process: ChildProcess, profile: string) {
		this.process = process;
		this.profile = profile;
	}

	static async start(flags: string[] = []): Promise<Browser> {
		const profile = await mkdtemp(join(tmpdir(), "domio-chromium-"));
		const child = spawn(process.env.CHROMIUM ?? "/usr/bin/chromium", [
			"--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0",
			"--no-first-run", "--no-default-browser-check", "--hide-scrollbars", ...flags, "about:blank",
		], { stdio: "ignore" });
		const browser = new Browser(child, profile);
		try {
			// Chromium writes its port and path here once it listens
			const file = join(profile, "DevToolsActivePort");
			let address = "";
			for (let i = 0; i < 200 && !address; i++) {
				await sleep(50);
				address = await readFile(file, "utf8").catch(() => "");
			}
			const [port, path] = address.split("\n");
			if (!path) throw new Error("Chromium did not start");
			browser.socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
			await new Promise((resolve, reject) => {
				browser.socket.onopen = resolve;
				browser.socket.onerror = () => reject(new Error("no connection to Chromium"));
			});
			browser.socket.onmessage = (message) => browser.receive(JSON.parse(message.data));
			return browser;
		} catch (error) {
			await browser.stop();
			throw error;
		}
	}

	private receive(message: any) {
		const reply = this.replies.get(message.id);
		if (reply) {
			this.replies.delete(message.id);
			if (message.error) reply.reject(new Error(message.error.message));
			else reply.resolve(message.result);
		} else if (message.method) {
			for (const listener of this.listeners) listener(message.sessionId, message.method, message.params);
		}
	}

	send(method: string, params: object = {}, sessionId?: string): Promise<any> {
		const id = ++this.lastId;
		this.socket.send(JSON.stringify({ id, method, params, sessionId }));
		return new Promise((resolve, reject) => this.replies.set(id, { resolve, reject }));
	}

	async open(url: string, size = { width: 1400, height: 850 }): Promise<Page> {
		const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
		const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
		const page = new Page(this, sessionId);
		await page.send("Page.enable");
		await page.send("Runtime.enable");
		await page.send("Network.enable");
		await page.resize(size.width, size.height);
		await page.send("Page.navigate", { url });
		await page.waitFor("document.readyState === 'complete'");
		return page;
	}

	async stop() {
		const ended = new Promise((resolve) => this.process.once("exit", resolve));
		if (this.process.exitCode === null && this.process.kill()) await ended;
		await rm(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

export class Page {
	/** Uncaught errors and console.error() of the page. */
	readonly errors: string[] = [];
	/** URLs of all requests, for tests that nothing is loaded. */
	readonly requests: string[] = [];
	private browser: Browser;
	private session: string;

	constructor(browser: Browser, session: string) {
		this.browser = browser;
		this.session = session;
		browser.listeners.push((from, method, params) => {
			if (from !== session) return;
			if (method === "Runtime.exceptionThrown") {
				this.errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
			} else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
				this.errors.push(params.args.map((a: any) => a.value ?? a.description).join(" "));
			} else if (method === "Network.requestWillBeSent") {
				this.requests.push(params.request.url);
			}
		});
	}

	send(method: string, params: object = {}): Promise<any> {
		return this.browser.send(method, params, this.session);
	}

	/** Evaluate an expression in the page (await works); returns its value. */
	async eval(expression: string): Promise<any> {
		const { result, exceptionDetails } = await this.send("Runtime.evaluate", {
			expression, awaitPromise: true, returnByValue: true, userGesture: true,
		});
		if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
		return result.value;
	}

	/** Wait until an expression is true; returns its value. */
	async waitFor(expression: string, timeout = 10000): Promise<any> {
		const end = Date.now() + timeout;
		for (;;) {
			const value = await this.eval(expression);
			if (value) return value;
			if (Date.now() > end) throw new Error(`timeout waiting for ${expression}`);
			await sleep(50);
		}
	}

	resize(width: number, height: number, mobile = false) {
		return this.send("Emulation.setDeviceMetricsOverride", { width, height, mobile, deviceScaleFactor: 1 });
	}

	async screenshot(path: string) {
		const { data } = await this.send("Page.captureScreenshot", { format: "png" });
		await writeFile(path, Buffer.from(data, "base64"));
	}

	async mouse(type: "mousePressed" | "mouseReleased" | "mouseMoved", x: number, y: number, clickCount = 1) {
		const pressed = type === "mouseMoved" ? 0 : 1;
		await this.send("Input.dispatchMouseEvent", { type, x, y, button: pressed ? "left" : "none", clickCount });
	}

	async click(x: number, y: number, clickCount = 1) {
		await this.mouse("mouseMoved", x, y);
		await this.mouse("mousePressed", x, y, clickCount);
		await this.mouse("mouseReleased", x, y, clickCount);
	}

	async drag(fromX: number, fromY: number, toX: number, toY: number) {
		await this.mouse("mouseMoved", fromX, fromY);
		await this.mouse("mousePressed", fromX, fromY);
		for (let i = 1; i <= 5; i++) {
			const at = (a: number, b: number) => a + ((b - a) * i) / 5;
			await this.send("Input.dispatchMouseEvent", {
				type: "mouseMoved", x: at(fromX, toX), y: at(fromY, toY), button: "left", buttons: 1,
			});
		}
		await this.mouse("mouseReleased", toX, toY);
	}

	/** Press a key: a character, or a name such as Enter, Tab, ArrowLeft. */
	async key(key: string, modifiers = 0) {
		const codes: Record<string, number> = {
			Backspace: 8, Tab: 9, Enter: 13, Escape: 27, End: 35, Home: 36,
			ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
		};
		const text = key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
		const windowsVirtualKeyCode = codes[key] ?? key.toUpperCase().charCodeAt(0);
		await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, text, windowsVirtualKeyCode, modifiers });
		await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode, modifiers });
	}

	/** The titles of the open windows of /dev/dom. */
	windows(): Promise<string[]> {
		return this.eval(`[...document.querySelectorAll(".domio-window")].map((w) => w.getAttribute("aria-label"))`);
	}

	/**
	 * Evaluate an expression in the window with this title. In it, `$("id")` is
	 * an element the program made, `frame` the window itself.
	 */
	inWindow(title: string, expression: string): Promise<any> {
		return this.eval(`(() => {
			const frame = [...document.querySelectorAll(".domio-window")]
				.find((w) => w.getAttribute("aria-label") === ${JSON.stringify(title)});
			if (!frame) throw new Error("no window " + ${JSON.stringify(title)});
			const content = frame.shadowRoot.querySelector(".content > div").shadowRoot;
			const $ = (id) => content.getElementById(id);
			return (${expression});
		})()`);
	}

	/** Click with the mouse in the middle of an element of a window. */
	async clickInWindow(title: string, id: string) {
		const [x, y] = await this.inWindow(title, `(() => {
			$(${JSON.stringify(id)}).scrollIntoView({ block: "nearest" });
			const r = $(${JSON.stringify(id)}).getBoundingClientRect();
			return [r.x + r.width / 2, r.y + r.height / 2];
		})()`);
		await this.click(x, y);
	}

	/** Click on the close button of a window. */
	async closeWindow(title: string) {
		const [x, y] = await this.inWindow(title, `(() => {
			const r = frame.shadowRoot.querySelector(".bar button").getBoundingClientRect();
			return [r.x + r.width / 2, r.y + r.height / 2];
		})()`);
		await this.click(x, y);
	}
}

/** The shell of the Linux in the page. */
export class Guest {
	private page: Page;
	private count = 0;

	constructor(page: Page) {
		this.page = page;
	}

	/** Wait for the first prompt, after loading the page or a reboot. */
	async boot(timeout = 120000) {
		await this.page.waitFor(`!!window.ioDom?.vm`, timeout);
		const end = Date.now() + timeout;
		while (!/[#$] *$/.test((await this.screen()).trimEnd())) {
			if (Date.now() > end) throw new Error(`no prompt:\n${await this.screen()}`);
			await sleep(100);
		}
	}

	/** All text in the terminal, wrapped lines joined. */
	screen(): Promise<string> {
		return this.page.eval(`(() => {
			const buffer = ioDom.term.buffer.active;
			let text = "";
			for (let i = 0; i < buffer.length; i++) {
				const line = buffer.getLine(i);
				const wraps = buffer.getLine(i + 1)?.isWrapped;
				text += line.translateToString(!wraps) + (wraps ? "" : "\\n");
			}
			return text.trimEnd();
		})()`);
	}

	/** Type text into the terminal. */
	async type(text: string) {
		await this.page.eval(`void ioDom.vm.write(${JSON.stringify(text)})`);
	}

	/** Run a command line; returns what it printed. Throws if it fails. */
	async run(command: string, timeout = 30000): Promise<string> {
		const id = ++this.count;
		// Marks around the output; the quotes keep the echo of the command line
		// itself from matching
		await this.type(`echo "@""${id}<"; ${command}; echo "@""${id}>$?"\r`);
		const end = Date.now() + timeout;
		for (;;) {
			const screen = await this.screen();
			const match = new RegExp(`@${id}>(\\d+)`).exec(screen);
			if (match) {
				// `clear` takes the first mark with it
				const start = screen.indexOf(`@${id}<\n`);
				const output = screen.slice(start < 0 ? 0 : start + `@${id}<\n`.length, match.index).trimEnd();
				if (match[1] !== "0") throw new Error(`exit code ${match[1]}: ${command}\n${output}`);
				return output;
			}
			if (Date.now() > end) throw new Error(`timeout: ${command}\n${screen.slice(-2000)}`);
			await sleep(50);
		}
	}
}
