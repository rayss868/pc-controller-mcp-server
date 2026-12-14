import { exec, execFile } from "child_process";
import { promisify } from "util";
import { config } from "./state.js";

export const execAsync = promisify(exec);
export const execFileAsync = promisify(execFile);

/**
 * Decode raw command output. cmd.exe in /u mode emits UTF-16LE, but programs
 * it launches (and cmd itself when a pipe is involved) may emit UTF-8 or the
 * legacy ANSI code page, so sniff the buffer instead of trusting one encoding.
 */
export function decodeProcessOutput(buf: Buffer): string {
  if (buf.length === 0) return "";
  const sample = Math.min(buf.length, 512) & ~1;
  let evenZeros = 0;
  for (let i = 1; i < sample; i += 2) if (buf[i] === 0) evenZeros++;
  if (sample >= 4 && evenZeros >= sample / 2 / 2) return buf.toString("utf16le");
  const utf8 = buf.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("windows-1252").decode(buf);
  } catch {
    return utf8;
  }
}

export function isCommandBlocked(command: string): string | null {
  const normalized = command.toLowerCase();
  for (const blocked of config.blockedCommands) {
    if (normalized.includes(blocked.toLowerCase())) {
      return blocked;
    }
  }
  return null;
}

/**
 * Run a PowerShell command one-shot, bypassing cmd.exe string escaping.
 * Output is decoded as UTF-8 because we set Console::OutputEncoding first.
 */
export async function runPowerShell(
  command: string,
  options: { cwd?: string; timeout?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = (await execFileAsync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-Command",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " + command,
    ],
    {
      cwd: options.cwd,
      timeout: options.timeout ?? 30000,
      maxBuffer: 1024 * 1024 * 10,
      encoding: "buffer",
      windowsHide: true,
    }
  )) as unknown as { stdout: Buffer; stderr: Buffer };
  return { stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") };
}

export function buildShellCommand(command: string, shell: string): string {
  switch (shell) {
    case "gitbash":
      return `& 'C:\\Program Files\\Git\\bin\\bash.exe' -lc '${command.replace(/'/g, "''")}'`;
    case "wsl":
      return `& 'C:\\Windows\\System32\\bash.exe' -lc '${command.replace(/'/g, "''")}'`;
    default:
      return command;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}
