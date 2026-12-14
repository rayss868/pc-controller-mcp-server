import { execFile, execFileSync, spawn } from "child_process";
import * as os from "os";
import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { fileURLToPath } from "url";
import { StringDecoder } from "node:string_decoder";
import { spawn as spawnPty, IPty } from "node-pty";
import {
  activeSessions,
  incrementSessionCounter,
  TerminalSession,
} from "./state.js";

export type { TerminalSession } from "./state.js";

const POLL_MS = 100;
const DEFAULT_QUIET_MS = 1500;
// Auto-kill a session that goes silent (no output AND no input) for this long,
// but only after it has existed at least IDLE_GRACE_MS (protects long builds).
const IDLE_KILL_MS =
  Number(process.env.PC_CONTROLLER_IDLE_KILL_MS) || 10 * 60 * 1000;
const IDLE_GRACE_MS = IDLE_KILL_MS;
// Cap the in-memory ring buffer so chatty sessions don't grow unbounded.
const RAW_BUFFER_MAX = 1024 * 1024;
const TRIM_TO = 512 * 1024;

const idleTimers = new WeakMap<TerminalSession, NodeJS.Timeout>();
const monitorServers = new WeakMap<TerminalSession, net.Server>();
const monitorClients = new WeakMap<TerminalSession, Set<net.Socket>>();
const monitorTokens = new WeakMap<TerminalSession, string>();

export interface CommandResult {
  status: "completed" | "still-running" | "ended" | "tail";
  output: string;
}

const markerSeen = new WeakMap<TerminalSession, Set<string>>();
const pendingMarkerWatches = new WeakMap<TerminalSession, Set<string>>();

/**
 * Register a completion marker. It is flagged as seen by appendOutput as soon
 * as a chunk containing it arrives, so long commands whose marker scrolled
 * out of the ring buffer are still detected the moment they are produced.
 */
function watchForMarker(session: TerminalSession, marker: string): void {
  if (!pendingMarkerWatches.has(session)) {
    pendingMarkerWatches.set(session, new Set());
  }
  pendingMarkerWatches.get(session)!.add(marker);
  if (!markerSeen.has(session)) markerSeen.set(session, new Set());
}

function unwatchMarker(session: TerminalSession, marker: string): void {
  markerSeen.get(session)?.delete(marker);
  pendingMarkerWatches.get(session)?.delete(marker);
}

/**
 * True when the marker appears as output rather than as the echoed command.
 * The echo always sits on a line that also contains "echo"; real output is a
 * bare marker line.
 */
function markerProduced(text: string, marker: string): boolean {
  // Strip escape sequences first: the window-title OSC ("... - echo __MCP_DONE_x__")
  // repeats the command text next to the marker's real output.
  const plain = text
    .replace(/\u001b\][^\u0007]*?(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, "");
  let index = plain.indexOf(marker);
  while (index !== -1) {
    const lineStart = plain.lastIndexOf("\n", index - 1) + 1;
    const before = plain.slice(lineStart, index);
    // The echoed command ends with "echo " (possibly "echo  " after cmd's
    // space normalization); real output does not.
    if (!/\becho\s+$/i.test(before)) return true;
    index = plain.indexOf(marker, index + marker.length);
  }
  return false;
}

/** Text produced since an absolute offset (clipped to what the ring still holds). */
function sliceOutput(session: TerminalSession, startPos: number): string {
  const from = Math.max(startPos, session.baseOffset);
  let remaining = from - session.baseOffset;
  let out = "";
  for (const chunk of session.chunks) {
    if (remaining >= chunk.length) {
      remaining -= chunk.length;
      continue;
    }
    out += remaining > 0 ? chunk.slice(remaining) : chunk;
    remaining = 0;
  }
  return out;
}

/** Drop the oldest chunks once the retained output exceeds the cap. */
function trimChunks(session: TerminalSession): void {
  let retained = session.totalLength - session.baseOffset;
  while (retained > RAW_BUFFER_MAX && session.chunks.length > 0) {
    const removed = session.chunks.shift()!;
    session.baseOffset += removed.length;
    retained -= removed.length;
    if (retained <= TRIM_TO) break;
  }
}

/** Append terminal output, updating the ring, the line index, and the monitor. */
function appendOutput(session: TerminalSession, text: string): void {
  session.chunks.push(text);
  session.totalLength += text.length;
  session.lastOutputAt = new Date();

  const combined = session.lineBuffer + text;
  const lines = combined.split(/\r?\n/);
  session.lineBuffer = lines.pop() ?? "";
  // push one by one: spreading a huge line array could overflow the stack.
  for (const line of lines) session.output.push(line);

  // A marker only counts once it appears as *output*, not as the echo of the
  // command that produced it ("echo __MCP_DONE_x__" contains the marker too).
  // Scan the whole retained window so a marker split across chunks is found.
  const watching = pendingMarkerWatches.get(session);
  if (watching && watching.size > 0 && text.includes("__MCP_DONE_")) {
    const seen = markerSeen.get(session);
    if (seen) {
      const all = sliceOutput(session, 0);
      for (const marker of watching) {
        if (markerProduced(all, marker)) seen.add(marker);
      }
    }
  }

  trimChunks(session);

  // Bound the line index to roughly what the byte ring holds.
  const maxLines = Math.max(1, Math.ceil((RAW_BUFFER_MAX / 80) * 1.5));
  if (session.output.length > maxLines) {
    const drop = session.output.length - maxLines;
    session.output.splice(0, drop);
    session.outputBase += drop;
  }

  appendMonitor(session, text);
  broadcastMonitor(session, text);
  resetIdleTimer(session);
}

function sanitizeTitle(title: string, fallback: string): string {
  const safe = title
    .replace(/[\u0000-\u001f\u007f&|<>^"'`;!%$]/g, "")
    .trim();
  return safe || fallback;
}

function spawnShell(shell: string, cwd: string): IPty {
  const options = {
    cwd,
    name: "xterm-color",
    cols: 160,
    rows: 48,
    useConpty: true,
    useConptyDll: true,
  };
  switch (shell) {
    case "cmd":
      return spawnPty("cmd.exe", ["/d"], options);
    case "gitbash":
      return spawnPty("C:\\Program Files\\Git\\bin\\bash.exe", [], options);
    case "wsl":
      return spawnPty("wsl.exe", [], options);
    default:
      return spawnPty("powershell.exe", ["-NoLogo", "-NoProfile"], options);
  }
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function monitorPaths(sessionId: string): { dir: string; log: string; launcher: string } {
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dir = path.join(os.tmpdir(), "pc-controller-sessions", safeId);
  return {
    dir,
    log: path.join(dir, "session.log"),
    launcher: path.join(dir, "monitor.cmd"),
  };
}

function launchMonitor(
  title: string,
  cwd: string,
  clientPath: string,
  port: number,
  token: string,
  launcherPath: string
): number | undefined {
  fs.writeFileSync(
    launcherPath,
    [
      "@echo off",
      `title ${title}`,
      `"${process.execPath}" "${clientPath}" --port ${port} --token ${token} --title "${title}"`,
      "",
    ].join("\r\n"),
    "utf8"
  );
  const windowType = [
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class PcControllerWindow {",
    "[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
    "[DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);",
    "[DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);",
    "[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
    "}",
  ].join(" ");
  const script = [
    `Add-Type -TypeDefinition ${psQuote(windowType)}`,
    "$previous = [PcControllerWindow]::GetForegroundWindow()",
    `$p = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/k', ${psQuote(launcherPath)}) -WorkingDirectory ${psQuote(cwd)} -WindowStyle Minimized -PassThru`,
    "for ($i = 0; $i -lt 40 -and $p.MainWindowHandle -eq [IntPtr]::Zero; $i++) { Start-Sleep -Milliseconds 50; $p.Refresh() }",
    "$h = $p.MainWindowHandle",
    "if ($h -ne [IntPtr]::Zero) {",
    "[PcControllerWindow]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x0053) | Out-Null",
    "[PcControllerWindow]::ShowWindowAsync($h, 4) | Out-Null",
    "}",
    "if ($previous -ne [IntPtr]::Zero) { [PcControllerWindow]::SetForegroundWindow($previous) | Out-Null }",
    "$p.Id",
  ].join("; ");
  try {
    const output = execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-Command", script],
      { encoding: "utf8", windowsHide: true }
    );
    const pid = Number(output.trim().split(/\s+/).pop());
    return Number.isFinite(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

function sendMonitorMessage(socket: net.Socket, message: unknown): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

function broadcastMonitor(session: TerminalSession, text: string): void {
  const clients = monitorClients.get(session);
  if (!clients || clients.size === 0) return;
  const message = `${JSON.stringify({ type: "data", data: text })}\n`;
  for (const socket of clients) {
    if (socket.destroyed) {
      clients.delete(socket);
    } else {
      socket.write(message);
    }
  }
}

function startMonitorServer(session: TerminalSession): {
  server: net.Server;
  token: string;
} {
  const token = crypto.randomBytes(18).toString("hex");
  const clients = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    let authenticated = false;
    let pending = "";
    let decoder = new StringDecoder("utf8");

    const removeClient = () => {
      clients.delete(socket);
    };
    socket.on("close", removeClient);
    socket.on("error", removeClient);
    socket.on("data", (chunk: Buffer) => {
      pending += decoder.write(chunk);
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
        if (!line) continue;
        let message: { type?: string; token?: string; data?: string };
        try {
          message = JSON.parse(line) as { type?: string; token?: string; data?: string };
        } catch {
          socket.destroy();
          return;
        }
        if (!authenticated) {
          if (message.type !== "auth" || message.token !== token) {
            socket.destroy();
            return;
          }
          authenticated = true;
          clients.add(socket);
          sendMonitorMessage(socket, { type: "data", data: sliceOutput(session, 0) });
          continue;
        }
        if (message.type === "input" && typeof message.data === "string") {
          session.pty.write(message.data);
          markSessionInput(session);
        }
      }
    });
  });
  monitorServers.set(session, server);
  monitorClients.set(session, clients);
  return { server, token };
}

function launchMonitorWhenReady(
  session: TerminalSession,
  cwd: string,
  clientPath: string,
  launcherPath: string
): void {
  const server = monitorServers.get(session);
  if (!server) return;
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") return;
    const token = monitorTokens.get(session);
    if (!token) return;
    session.monitorPid = launchMonitor(
      session.title,
      cwd,
      clientPath,
      address.port,
      token,
      launcherPath
    );
  });
}

function stopMonitor(session: TerminalSession): void {
  const server = monitorServers.get(session);
  if (server) {
    server.close();
    monitorServers.delete(session);
  }
  const clients = monitorClients.get(session);
  if (clients) {
    for (const socket of clients) socket.destroy();
    clients.clear();
    monitorClients.delete(session);
  }
  if (session.monitorPid) {
    spawn("taskkill.exe", ["/PID", String(session.monitorPid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    session.monitorPid = undefined;
  }
  try {
    fs.rmSync(session.monitorDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; the session process is the source of truth.
  }
}


/** Kill a session's child process tree (dev servers, watchers) before the PTY. */
function killTree(session: TerminalSession): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      try {
        session.pty.kill();
      } catch {
        // Already dead.
      }
      resolve();
      return;
    }
    execFile(
      "taskkill.exe",
      ["/PID", String(session.pty.pid), "/T", "/F"],
      { windowsHide: true },
      () => {
        try {
          session.pty.kill();
        } catch {
          // PTY already exited; nothing left to do.
        }
        resolve();
      }
    );
  });
}

function appendMonitor(session: TerminalSession, text: string): void {
  if (!session.monitorEnabled) return;
  try {
    fs.appendFileSync(session.monitorLogPath, text, "utf8");
  } catch {
    session.monitorEnabled = false;
  }
}

// Reconfigure the shell so non-ASCII output (UTF-8) survives the pipe.
function preambleFor(shell: string): string {
  switch (shell) {
    case "cmd":
      return "chcp 65001 >nul";
    case "gitbash":
    case "wsl":
      return "export LC_ALL=C.UTF-8 LANG=C.UTF-8 2>/dev/null";
    default:
      return "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8";
  }
}

export function createSession(
  shell: string,
  cwd: string,
  id?: string,
  title?: string
): TerminalSession {
  const sessionId = id ?? `session-${incrementSessionCounter()}`;
  const cwdPath = cwd || os.homedir();
  const sessionTitle = sanitizeTitle(
    title || `PC Controller - ${sessionId}`,
    `PC Controller - ${sessionId}`
  );
  const monitor = monitorPaths(sessionId);
  fs.mkdirSync(monitor.dir, { recursive: true });
  fs.writeFileSync(
    monitor.log,
    `[PC Controller] Session ${sessionId} opened\r\n[Shell] ${shell}\r\n[CWD] ${cwdPath}\r\n\r\n`,
    "utf8"
  );
  const proc = spawnShell(shell, cwdPath);
  const session: TerminalSession = {
    id: sessionId,
    pty: proc,
    shell,
    title: sessionTitle,
    cwd: cwdPath,
    monitorDir: monitor.dir,
    monitorLogPath: monitor.log,
    monitorEnabled: true,
    chunks: [],
    baseOffset: 0,
    totalLength: 0,
    lineBuffer: "",
    output: [],
    outputBase: 0,
    createdAt: new Date(),
    lastOutputAt: new Date(),
    lastInputAt: new Date(),
    exited: false,
    waiting: 0,
  };
  const monitorConnection = startMonitorServer(session);
  monitorTokens.set(session, monitorConnection.token);
  launchMonitorWhenReady(
    session,
    cwdPath,
    path.join(path.dirname(fileURLToPath(import.meta.url)), "terminal-client.js"),
    monitor.launcher
  );
  const handleOutput = (data: string) => {
    appendOutput(session, data);
  };
  proc.onData(handleOutput);
  proc.onExit(() => {
    session.exited = true;
    const t = idleTimers.get(session);
    if (t) clearTimeout(t);
    idleTimers.delete(session);
    activeSessions.delete(sessionId);
    stopMonitor(session);
  });
  activeSessions.set(sessionId, session);
  proc.write(`${preambleFor(shell)}\r`);
  appendMonitor(session, `[Session] Ready\r\n`);
  resetIdleTimer(session);
  return session;
}

/** Record that input was sent to the session and reset the idle auto-kill timer. */
export function markSessionInput(
  session: TerminalSession,
  inputText?: string
): void {
  session.lastInputAt = new Date();
  if (inputText !== undefined) {
    appendMonitor(session, `\r\n> ${inputText}\r\n`);
  }
  resetIdleTimer(session);
}

function resetIdleTimer(session: TerminalSession): void {
  const old = idleTimers.get(session);
  if (old) clearTimeout(old);
  // Start the timer at full GRACE so new sessions survive the startup window.
  // As the session ages, the timer shortens until it settles at KILL_MS.
  const age = Date.now() - session.createdAt.getTime();
  const delay = Math.min(IDLE_GRACE_MS, Math.max(IDLE_KILL_MS, IDLE_GRACE_MS - age));
  const t = setTimeout(() => {
    // A command is blocked waiting on this session: it may be quiet while it
    // works (linking, downloading), so never reap it mid-command.
    if (session.waiting > 0) {
      resetIdleTimer(session);
      return;
    }
    activeSessions.delete(session.id);
    stopMonitor(session);
    if (!session.exited) void killTree(session);
  }, delay);
  t.unref();
  idleTimers.set(session, t);
}

/** Stop a session: kill its whole process tree, remove it, cancel its idle timer. */
export async function stopSession(sessionId: string): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (!session) return;
  activeSessions.delete(sessionId);
  const t = idleTimers.get(session);
  if (t) clearTimeout(t);
  idleTimers.delete(session);
  stopMonitor(session);
  if (!session.exited) await killTree(session);
}

export function getSession(sessionId: string): TerminalSession | undefined {
  return activeSessions.get(sessionId);
}

export function isSessionAlive(session: TerminalSession): boolean {
  return !session.exited;
}

export async function waitForSessionReady(
  session: TerminalSession,
  waitMs = 5000
): Promise<void> {
  const startedAt = Date.now();
  while (isSessionAlive(session) && Date.now() - startedAt < waitMs) {
    if (session.totalLength > 0) return;
    await sleep(POLL_MS);
  }
}

function markerLine(): string {
  return `__MCP_DONE_${crypto.randomBytes(6).toString("hex")}__`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a command to a persistent session and stream its output back.
 *
 * Completion is detected by appending a unique echo marker line to the
 * command; the call returns as soon as the marker shows up in the output.
 * If the command never prints the marker (terminating error, interactive
 * prompt, still running), the call falls back to a quiet period after the
 * last output, and finally to `waitMs` as a hard cap.
 */
function writePtyLines(session: TerminalSession, text: string): void {
  session.pty.write(text.replace(/\r?\n/g, "\r") + "\r");
}

export async function sendCommandAndWait(
  session: TerminalSession,
  command: string,
  options: { waitMs?: number; quietMs?: number } = {}
): Promise<CommandResult> {
  const waitMs = options.waitMs ?? 30000;
  const quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
  const startPos = session.totalLength;
  const trimmed = command.trim();

  if (trimmed !== "") {
    const marker = markerLine();
    watchForMarker(session, marker);
    // One write = one "paste": the command (even multi-line) followed by the
    // marker line. The shell executes each line sequentially.
    writePtyLines(session, `${command}\necho ${marker}`);
    markSessionInput(session, command);
    const sentLines = command
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    session.waiting++;
    try {
      return await waitForOutput(
        session,
        startPos,
        marker,
        sentLines,
        waitMs,
        quietMs
      );
    } finally {
      session.waiting--;
      unwatchMarker(session, marker);
    }
  }

  // Empty command = "tail" mode: block for new output without sending anything.
  return tailOutput(session, { waitMs, quietMs });
}

/** Block until fresh output arrives in the session, a quiet period passes, or waitMs elapses. */
export async function tailOutput(
  session: TerminalSession,
  options: { waitMs?: number; quietMs?: number; sentLines?: string[] } = {}
): Promise<CommandResult> {
  const waitMs = options.waitMs ?? 30000;
  const quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
  const startPos = session.totalLength;
  const startedAt = Date.now();
  let lastSeen = 0;
  let lastActivity = Date.now();
  let status: CommandResult["status"] = "tail";
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const n = session.totalLength - startPos;
    if (n > lastSeen) {
      lastSeen = n;
      lastActivity = Date.now();
    }
    if (!isSessionAlive(session)) {
      status = "ended";
      break;
    }
    if (lastSeen > 0 && Date.now() - lastActivity > quietMs) break;
    if (Date.now() - startedAt > waitMs) break;
    await sleep(POLL_MS);
  }
  const raw = sliceOutput(session, startPos);
  return {
    status,
    output: cleanDelta(raw, options.sentLines ?? [], session.shell),
  };
}

async function waitForOutput(
  session: TerminalSession,
  startPos: number,
  marker: string,
  sentLines: string[],
  waitMs: number,
  quietMs: number
): Promise<CommandResult> {
  const startedAt = Date.now();
  let lastSeen = 0;
  let lastActivity = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const seen = markerSeen.get(session)?.has(marker) === true;
    const newText = sliceOutput(session, startPos);
    if (seen) {
      return {
        status: "completed",
        output: cleanDelta(newText, sentLines, session.shell),
      };
    }
    if (!isSessionAlive(session)) {
      return { status: "ended", output: cleanDelta(newText, sentLines, session.shell) };
    }
    const n = session.totalLength - startPos;
    if (n > lastSeen) {
      lastSeen = n;
      lastActivity = Date.now();
    }
    if (lastSeen > 0 && Date.now() - lastActivity > quietMs) {
      // Marker never appeared but output stopped: interactive prompt or
      // terminating error. Return what we have; session stays alive.
      return { status: "still-running", output: cleanDelta(newText, sentLines, session.shell) };
    }
    if (Date.now() - startedAt > waitMs) {
      return { status: "still-running", output: cleanDelta(newText, sentLines, session.shell) };
    }
    await sleep(POLL_MS);
  }
}

/**
 * Strip terminal chrome from a raw output delta: the shell prompt, the cmd.exe
 * banner, and the echo of what we just typed. Echoes are dropped positionally —
 * only the leading run of lines that matches the sent commands is removed — so
 * real output that happens to repeat the command text is preserved.
 */
export function cleanDelta(text: string, sentLines: string[], shell: string): string {
  const promptPrefix = [/^PS [^>]*> ?/, /^[A-Za-z]:\\[^>]*> ?/];
  const purePrompt = [/^PS [^>]*>\s*$/, /^[A-Za-z]:\\[^>]*>\s*$/];
  const preamble = preambleFor(shell);
  const normalized = text
    .replace(/\u001b\][^\u0007]*?(?:\u0007|\u001b\\)/g, "\n")
    .replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, "")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/([A-Za-z]:\\[^>\n]*>)/g, "\n$1\n");

  // Row of echo candidates, stripped of prompt and marker chrome.
  const cleaned: string[] = [];
  for (const line of normalized.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || purePrompt.some((re) => re.test(trimmed))) continue;
    if (/^Microsoft Windows \[Version/.test(trimmed)) continue;
    if (/^\(c\) Microsoft Corporation/.test(trimmed)) continue;
    let body = trimmed;
    for (const re of promptPrefix) body = body.replace(re, "");
    if (preamble !== "" && body.trim() === preamble) continue;
    cleaned.push(body.trim());
  }

  // Drop marker chrome first: both the echoed command ("echo __MCP_DONE_x__")
  // and the bare marker line it prints.
  const withoutMarker = cleaned.filter((line) => !line.includes("__MCP_DONE_"));

  // Then drop the echoed copy of each sent line, in order. cmd echoes a line
  // just before running it, so output of earlier lines can sit between two
  // echoes — keep advancing instead of stopping at the first real output.
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const sentNorm = sentLines.map(norm);
  let sentIndex = 0;
  const out: string[] = [];
  for (const line of withoutMarker) {
    if (line === "") continue;
    if (sentIndex < sentNorm.length && norm(line) === sentNorm[sentIndex]) {
      sentIndex++;
      continue;
    }
    out.push(line);
  }
  return out.join("\n").trimEnd();
}