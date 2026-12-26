// The loopback browser editor (KAI-119 decision D1, docs/modules/m19-canvas.md): a small HTTP
// server in kairosd that serves one canvas's editor page to the user's own browser, so a canvas
// stays editable while Kairos.app is quit.
//
// - Binds 127.0.0.1 only, on a port recorded in <support>/canvas/browser.json (first start takes
//   a free port and records it; a later start that finds it taken takes another and records that).
//   It starts on the first canvas.browser and runs until kairosd stops.
// - Every request must name Host 127.0.0.1:<port> (DNS rebinding). Writes are POST only, JSON only,
//   with Origin http://127.0.0.1:<port>.
// - Routes: GET /canvas/b/<token>/ (the shell page, a browser token), GET /canvas/static/shell.js
//   and shell.css (no secrets), GET /canvas/frame/<token>/index.html (the sandboxed mockup, a frame
//   token), POST /canvas/b/<token>/api/<op> (one canvas row for the token's canvas only).
// - The shell page loads no inline script or style, sends no Referer, and puts the mockup in an
//   <iframe sandbox="allow-scripts"> on a separate frame token, so mockup content never sees the
//   browser token that reaches the API.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { replaceFile } from "@kairos/domain";
import { kspError, type KspErr } from "@kairos/ksp/ksp";
import { FRAME_PATH, type HttpAnswer } from "./frame.js";
import { SHELL_CSS, SHELL_JS } from "./browser-shell.generated.js";
import type { CanvasService } from "./service.js";

export type CanvasDispatch = (type: string, body: Record<string, unknown>) => Promise<{ ok: true; body: object } | { ok: false; error: KspErr }>;

export type CanvasBrowserOptions = {
  support: string;
  service: CanvasService;
  /** Runs one canvas row as the desktop would: schema check, readiness, handler. */
  dispatch: CanvasDispatch;
  trace?: (event: string, fields: object) => void;
};

/** The shell page's CSP (no inline script or style). */
export const SHELL_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";
export const BROWSER_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;
const SHELL_PATH = /^\/canvas\/b\/([A-Za-z0-9_-]{43})\/$/;
const API_PATH = /^\/canvas\/b\/([A-Za-z0-9_-]{43})\/api\/([a-z.]{3,16})$/;

/** The rows the shell page may run, by its op name. Only the bound canvas is reachable. */
export const SHELL_OPS: Readonly<Record<string, string>> = Object.freeze({
  get: "canvas.get",
  read: "canvas.read",
  watch: "canvas.watch",
  frame: "canvas.frame",
  "draft.get": "canvas.draft.get",
  "draft.put": "canvas.draft.put",
  feedback: "canvas.feedback",
  upload: "canvas.upload",
  end: "canvas.end",
});

const SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Kairos canvas</title>
<link rel="stylesheet" href="/canvas/static/shell.css">
<script src="/canvas/static/shell.js" defer></script>
</head>
<body>
<noscript>The Kairos canvas editor needs JavaScript.</noscript>
</body>
</html>
`;

class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class CanvasBrowserServer {
  readonly #o: CanvasBrowserOptions;
  readonly #trace: (event: string, fields: object) => void;
  #server: Server | null = null;
  #port: number | null = null;
  #starting: Promise<number> | null = null;

  constructor(options: CanvasBrowserOptions) {
    this.#o = options;
    this.#trace = options.trace ?? (() => {});
  }

  get port(): number | null {
    return this.#port;
  }

  /** The bound address (tests check it is 127.0.0.1); null before the first ensure(). */
  address(): { address: string; family: string; port: number } | null {
    const address = this.#server?.address();
    return address === null || address === undefined || typeof address === "string" ? null : address;
  }

  #configPath(): string {
    return join(this.#o.support, "canvas", "browser.json");
  }

  /** Starts the server once; answers its origin, http://127.0.0.1:<port>. */
  async ensure(): Promise<string> {
    this.#starting ??= this.#start().catch((error: unknown) => {
      this.#starting = null;
      throw error;
    });
    const port = await this.#starting;
    return `http://${BROWSER_HOST}:${port}`;
  }

  async #start(): Promise<number> {
    let preferred: number | null = null;
    try {
      const parsed = JSON.parse(await readFile(this.#configPath(), "utf8")) as { port?: unknown };
      if (typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port >= 1024 && parsed.port <= 65535) preferred = parsed.port;
    } catch { /* first start */ }
    const server = createServer((req, res) => void this.#request(req, res));
    server.on("clientError", (_error, socket) => socket.destroy());
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, BROWSER_HOST, () => {
          server.off("error", reject);
          resolve();
        });
      });
    try {
      await listen(preferred ?? 0);
    } catch (error) {
      if (preferred === null || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      this.#trace("canvas.browser.port_taken", { port: preferred });
      await listen(0);
    }
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the canvas browser server has no TCP address");
    this.#server = server;
    this.#port = address.port;
    if (address.port !== preferred) await writeAtomic(this.#configPath(), `${JSON.stringify({ port: address.port })}\n`);
    this.#trace("canvas.browser.listening", { port: address.port });
    return address.port;
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#starting = null;
    this.#port = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  #origin(): string {
    return `http://${BROWSER_HOST}:${this.#port ?? 0}`;
  }

  #send(res: ServerResponse, answer: HttpAnswer): void {
    res.writeHead(answer.status, answer.headers);
    res.end(answer.body);
  }

  #text(res: ServerResponse, status: number, text: string): void {
    this.#send(res, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": API_CSP, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }, body: text });
  }

  #json(res: ServerResponse, status: number, body: object): void {
    this.#send(res, { status, headers: { "Content-Type": "application/json", "Content-Security-Policy": API_CSP, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }, body: JSON.stringify(body) });
  }

  #asset(res: ServerResponse, type: string, body: string): void {
    this.#send(res, { status: 200, headers: { "Content-Type": type, "Cache-Control": "no-cache", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }, body });
  }

  async #request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const path = new URL(req.url ?? "/", this.#origin()).pathname;
      if (req.headers.host !== `${BROWSER_HOST}:${this.#port}`) {
        this.#trace("canvas.browser.refused", { why: "host", path: path.slice(0, 40) });
        return this.#text(res, 421, "This Kairos canvas server answers only at its 127.0.0.1 address.");
      }
      if (req.method === "GET" || req.method === "HEAD") {
        if (path === "/canvas/static/shell.js") return this.#asset(res, "text/javascript; charset=utf-8", SHELL_JS);
        if (path === "/canvas/static/shell.css") return this.#asset(res, "text/css; charset=utf-8", SHELL_CSS);
        const frame = FRAME_PATH.exec(path);
        if (frame !== null) return this.#send(res, await this.#o.service.serveFrame(frame[1]!));
        const shell = SHELL_PATH.exec(path);
        if (shell !== null) {
          if ((await this.#o.service.browserSession(shell[1]!)) === null) return this.#text(res, 404, "This canvas link is not valid or has expired. Run kairos canvas browser again, or use Open in browser in Kairos.");
          return this.#send(res, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": SHELL_CSP, "X-Frame-Options": "DENY", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" },
            body: SHELL_HTML,
          });
        }
        if (API_PATH.test(path)) return this.#text(res, 405, "The canvas API takes POST only.");
        return this.#text(res, 404, "Not found.");
      }
      if (req.method !== "POST") return this.#text(res, 405, "Method not allowed.");
      const api = API_PATH.exec(path);
      if (api === null) return this.#json(res, 404, { ok: false, error: kspError("E_NOT_FOUND", "no such canvas API route") });
      if (req.headers.origin !== this.#origin()) {
        this.#trace("canvas.browser.refused", { why: "origin", origin: String(req.headers.origin ?? "").slice(0, 80) });
        return this.#json(res, 403, { ok: false, error: kspError("E_ROLE_FORBIDDEN", "the canvas API accepts requests only from its own page") });
      }
      const type = SHELL_OPS[api[2]!];
      if (type === undefined) return this.#json(res, 404, { ok: false, error: kspError("E_UNKNOWN_TYPE", `the canvas page cannot run ${api[2]}`) });
      const session = await this.#o.service.browserSession(api[1]!);
      if (session === null) return this.#json(res, 404, { ok: false, error: kspError("E_NOT_FOUND", "this canvas link is not valid or has expired") });
      const body = await this.#body(req);
      // The token names the canvas; a body that names another one is refused, not redirected.
      if ((body["task"] !== undefined && body["task"] !== session.task_id && String(body["task"]).toUpperCase() !== session.task_key.toUpperCase()) || (body["key"] !== undefined && body["key"] !== session.key)) {
        return this.#json(res, 403, { ok: false, error: kspError("E_ROLE_FORBIDDEN", "this page reaches only its own canvas") });
      }
      body["task"] = session.task_id;
      body["key"] = session.key;
      if (type === "canvas.end") body["by"] = "user";
      const result = await this.#o.dispatch(type, body);
      return this.#json(res, 200, result);
    } catch (error) {
      if (error instanceof Refusal) return this.#json(res, error.status, { ok: false, error: kspError(error.code, error.message) });
      this.#trace("canvas.browser.error", { message: String((error as Error).message ?? error).slice(0, 300) });
      if (!res.headersSent) this.#json(res, 500, { ok: false, error: kspError("E_INTERNAL", "the canvas server failed this request") });
      else res.destroy();
    }
  }

  async #body(req: IncomingMessage): Promise<Record<string, unknown>> {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new Refusal(415, "E_INVALID_ARGUMENT", "send application/json");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new Refusal(413, "E_INVALID_ARGUMENT", "request body too large");
      chunks.push(chunk);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* answered below */ }
    throw new Refusal(400, "E_INVALID_ARGUMENT", "the body must be a JSON object");
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await replaceFile(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
