import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

// XTOOL_COMMAND may be a prefix such as "wsl xtool"; words are split on spaces, no shell is involved.
function command(extra: string[]): [string, string[]] {
  const [file, ...args] = (process.env.XTOOL_COMMAND ?? "xtool").split(" ").filter(Boolean);
  return [file, [...args, ...extra]];
}

export async function whoami(): Promise<string> {
  const [file, args] = command(["--version"]);
  try {
    const { stdout } = await run(file, args, { timeout: 30_000 });
    return `xtool ${stdout.trim()}`;
  } catch {
    throw new Error(`Could not run "${[file, ...args].join(" ")}". Install xtool, or set XTOOL_COMMAND (e.g. "wsl xtool" on Windows).`);
  }
}

export async function build(projectDir: string, signal: AbortSignal): Promise<string> {
  const buildArgs = (process.env.XTOOL_BUILD_ARGS ?? "dev build").split(" ").filter(Boolean);
  const [file, args] = command(buildArgs);
  try {
    const { stdout, stderr } = await run(file, args, { cwd: projectDir, signal, timeout: 30 * 60_000, maxBuffer: 32 * 1024 * 1024 });
    return `${stdout}${stderr}`.slice(-1500);
  } catch (error) {
    const output = error as { stdout?: string; stderr?: string; message: string };
    throw new Error(`xtool build failed: ${`${output.stdout ?? ""}${output.stderr ?? ""}`.slice(-1500) || output.message}`);
  }
}
