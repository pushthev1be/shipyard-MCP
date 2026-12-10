import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Plan, Status } from "./plan.js";

// What survives a restart. Secrets (the Stripe signing secret) stay in memory only and are never written.
export type Saved = Omit<Plan, "steps" | "secrets"> & { steps: Record<string, { status: Status; note?: string; confirmed?: boolean }> };

const dir = () => process.env.SHIPYARD_STATE_DIR ?? join(homedir(), ".shipyard", "plans");
const file = (id: string) => {
  if (!/^[0-9a-f]{8}$/.test(id)) throw new Error(`"${id}" is not a plan ID.`);
  return join(dir(), `${id}.json`);
};

export function save(plan: Plan): void {
  const { secrets: _secrets, steps, ...rest } = plan;
  const saved: Saved = {
    ...rest,
    steps: Object.fromEntries(steps.map(step => [step.id, { status: step.status, note: step.note, confirmed: step.confirmed }]))
  };
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  writeFileSync(file(plan.id), JSON.stringify(saved, null, 2), { mode: 0o600 });
}

export function load(id: string): Saved | undefined {
  try {
    return JSON.parse(readFileSync(file(id), "utf8")) as Saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
