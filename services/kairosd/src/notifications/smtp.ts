// KAI-118: the M20 email channel. A minimal SMTP submission client on Node's own net and tls (no
// new package): implicit TLS (port 465) or STARTTLS (port 587), AUTH PLAIN or LOGIN, one message.
// It never authenticates over plaintext: STARTTLS is mandatory in starttls mode. The password
// comes from the macOS Keychain (the OS secret broker, master plan M20), read per send and never
// stored, logged, or put in an error message.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { Duplex } from "node:stream";
import { KEYCHAIN_SMTP_SERVICE, type NotifySettings } from "@kairos/domain/notifications";
import { offReason } from "@kairos/domain/platform-features";
import type { ChannelSender, OutboundMessage } from "./dispatcher.js";

export const SMTP_TIMEOUT_MS = 20_000;

export interface SmtpOptions {
  /** The SMTP password for a login, or null when the server takes none. */
  password?: (user: string) => Promise<string>;
  /** Opens the first socket: TLS for "tls", plain TCP for "starttls". Tests pass a plain socket. */
  open?: (host: string, port: number, tls: boolean) => Promise<Duplex>;
  /** Upgrades a STARTTLS socket. Tests pass the socket back. */
  upgrade?: (socket: Duplex, host: string) => Promise<Duplex>;
  timeoutMs?: number;
  now?: () => Date;
}

/** `security find-generic-password` for KEYCHAIN_SMTP_SERVICE under the login. */
export function keychainPassword(user: string): Promise<string> {
  if (process.platform !== "darwin") return Promise.reject(new Error(offReason("email_password", process.platform) ?? `Email with a password reads it from the macOS Keychain and is not available on ${process.platform}`));
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SMTP_SERVICE, "-a", user, "-w"], { timeout: 10_000 }, (error, stdout) => {
      if (error !== null) {
        reject(new Error(`no "${KEYCHAIN_SMTP_SERVICE}" Keychain item for ${user} (security exit ${String((error as { code?: unknown }).code ?? "?")})`));
        return;
      }
      resolve(stdout.replace(/\n$/, ""));
    });
  });
}

function defaultOpen(host: string, port: number, tls: boolean): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = tls ? tlsConnect({ host, port, servername: host }) : netConnect({ host, port });
    socket.once(tls ? "secureConnect" : "connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function defaultUpgrade(socket: Duplex, host: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const secure: TLSSocket = tlsConnect({ socket: socket as never, servername: host });
    secure.once("secureConnect", () => resolve(secure));
    secure.once("error", reject);
  });
}

/** One reply: its code and its lines' text (multi-line replies joined). */
type Reply = { code: number; text: string };

/** Reads SMTP replies off a socket, one complete (possibly multi-line) reply at a time. */
class ReplyReader {
  #buffer = "";
  #lines: string[] = [];
  #waiters: { resolve: (r: Reply) => void; reject: (e: Error) => void }[] = [];
  #ready: Reply[] = [];
  #failure: Error | null = null;
  #socket: Duplex;
  readonly #onData = (chunk: Buffer) => this.#push(chunk.toString("utf8"));
  readonly #onEnd = () => this.#fail(new Error("the SMTP server closed the connection"));
  readonly #onError = (error: Error) => this.#fail(error);

  constructor(socket: Duplex) {
    this.#socket = socket;
    this.#attach();
  }

  /** Moves the reader to an upgraded socket. */
  rebind(socket: Duplex): void {
    this.#detach();
    this.#socket = socket;
    this.#attach();
  }

  #attach(): void {
    this.#socket.on("data", this.#onData);
    this.#socket.once("end", this.#onEnd);
    this.#socket.once("error", this.#onError);
  }
  #detach(): void {
    this.#socket.off("data", this.#onData);
    this.#socket.off("end", this.#onEnd);
    this.#socket.off("error", this.#onError);
  }

  #push(text: string): void {
    this.#buffer += text;
    let at: number;
    while ((at = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, at).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(at + 1);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (match === null) { this.#fail(new Error(`malformed SMTP reply line: ${line.slice(0, 80)}`)); return; }
      this.#lines.push(match[3]!);
      if (match[2] === " ") {
        const reply = { code: Number(match[1]), text: this.#lines.join("\n") };
        this.#lines = [];
        const waiter = this.#waiters.shift();
        if (waiter) waiter.resolve(reply);
        else this.#ready.push(reply);
      }
    }
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(this.#failure);
  }

  next(): Promise<Reply> {
    const ready = this.#ready.shift();
    if (ready) return Promise.resolve(ready);
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  close(): void { this.#detach(); }
}

/** RFC 2047 for a header that is not plain ASCII; CR and LF never reach a header. */
export function encodeHeader(value: string): string {
  const oneLine = value.replace(/[\r\n]+/g, " ").trim();
  return /^[\x20-\x7e]*$/.test(oneLine) ? oneLine : `=?UTF-8?B?${Buffer.from(oneLine, "utf8").toString("base64")}?=`;
}

/** The RFC 5322 message: headers, then the UTF-8 body in base64 (so no line needs dot-stuffing). */
export function buildMessage(from: string, to: string, message: OutboundMessage, date: Date): string {
  const body = Buffer.from(message.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");
  const domain = from.split("@")[1] ?? "localhost";
  return [
    `From: Kairos <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
    "",
    body,
  ].join("\r\n");
}

export function smtpSender(options: SmtpOptions = {}): ChannelSender {
  const password = options.password ?? keychainPassword;
  const open = options.open ?? defaultOpen;
  const upgrade = options.upgrade ?? defaultUpgrade;
  return {
    async send(settings: NotifySettings, message: OutboundMessage): Promise<void> {
      const host = settings["notify.email.host"];
      const to = settings["notify.email.to"];
      if (host === null || to === null) throw new Error("email is not configured");
      const from = settings["notify.email.from"] ?? to;
      const user = settings["notify.email.user"];
      const security = settings["notify.email.security"];
      const port = settings["notify.email.port"] ?? (security === "tls" ? 465 : 587);
      const secret = user === null ? null : await password(user);
      let socket = await open(host, port, security === "tls");
      const reader = new ReplyReader(socket);
      const timer = setTimeout(() => socket.destroy(new Error(`SMTP timed out after ${options.timeoutMs ?? SMTP_TIMEOUT_MS} ms`)), options.timeoutMs ?? SMTP_TIMEOUT_MS);
      const write = (line: string) => new Promise<void>((resolve, reject) => socket.write(`${line}\r\n`, (error) => (error ? reject(error) : resolve())));
      const expect = async (step: string, ok: (code: number) => boolean): Promise<Reply> => {
        const reply = await reader.next();
        if (!ok(reply.code)) throw new Error(`SMTP ${step} refused: ${reply.code} ${reply.text.split("\n")[0]!.slice(0, 160)}`);
        return reply;
      };
      const command = async (line: string, step: string, ok: (code: number) => boolean): Promise<Reply> => { await write(line); return expect(step, ok); };
      try {
        await expect("greeting", (c) => c === 220);
        let ehlo = await command("EHLO localhost", "EHLO", (c) => c === 250);
        if (security === "starttls") {
          if (!/^STARTTLS\b/im.test(ehlo.text)) throw new Error("the SMTP server does not offer STARTTLS; Kairos never sends credentials in the clear");
          await command("STARTTLS", "STARTTLS", (c) => c === 220);
          reader.close(); // The TLS handshake owns the raw socket's bytes from here.
          socket = await upgrade(socket, host);
          reader.rebind(socket);
          ehlo = await command("EHLO localhost", "EHLO", (c) => c === 250);
        }
        if (user !== null && secret !== null) {
          const mechanisms = /^AUTH[ =](.*)$/im.exec(ehlo.text)?.[1]?.toUpperCase().split(/\s+/) ?? [];
          if (mechanisms.includes("PLAIN") || !mechanisms.includes("LOGIN")) {
            await command(`AUTH PLAIN ${Buffer.from(`\0${user}\0${secret}`, "utf8").toString("base64")}`, "AUTH", (c) => c === 235);
          } else {
            await command("AUTH LOGIN", "AUTH", (c) => c === 334);
            await command(Buffer.from(user, "utf8").toString("base64"), "AUTH", (c) => c === 334);
            await command(Buffer.from(secret, "utf8").toString("base64"), "AUTH", (c) => c === 235);
          }
        }
        await command(`MAIL FROM:<${from}>`, "MAIL FROM", (c) => c === 250);
        await command(`RCPT TO:<${to}>`, "RCPT TO", (c) => c === 250 || c === 251);
        await command("DATA", "DATA", (c) => c === 354);
        await command(`${buildMessage(from, to, message, (options.now ?? (() => new Date()))())}\r\n.`, "message", (c) => c === 250);
        await write("QUIT").catch(() => undefined);
      } finally {
        clearTimeout(timer);
        reader.close();
        socket.end();
      }
    },
  };
}
