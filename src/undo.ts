import * as appstore from "./providers/appstore.js";
import * as hostinger from "./providers/hostinger.js";
import * as render from "./providers/render.js";
import * as stripe from "./providers/stripe.js";
import * as vercel from "./providers/vercel.js";

// How to reverse one change Shipyard made. Plain data, so it survives a server restart in the saved plan.
export type UndoAction =
  | { kind: "vercel.deleteProject"; id: string }
  | { kind: "vercel.removeDomain"; id: string; domain: string }
  | { kind: "render.deleteService"; id: string }
  | { kind: "render.removeDomain"; id: string; domain: string }
  | { kind: "hostinger.restore"; zone: string; name: string; type: hostinger.RecordType; previous: string[] }
  | { kind: "stripe.deleteWebhook"; id: string }
  | { kind: "appstore.deleteBundleId"; id: string }
  | { kind: "appstore.removeFromGroup"; groupId: string; buildId: string };

export interface UndoEntry {
  step: string;
  what: string;
  action: UndoAction;
}

export async function undo(action: UndoAction, signal: AbortSignal): Promise<void> {
  switch (action.kind) {
    case "vercel.deleteProject":
      return vercel.deleteProject(action.id, signal);
    case "vercel.removeDomain":
      return vercel.removeDomain(action.id, action.domain, signal);
    case "render.deleteService":
      return render.deleteService(action.id, signal);
    case "render.removeDomain":
      return render.removeDomain(action.id, action.domain, signal);
    case "hostinger.restore":
      return action.previous.length
        ? hostinger.setRecord(action.zone, action.name, action.type, action.previous, signal)
        : hostinger.deleteRecord(action.zone, action.name, action.type, signal);
    case "stripe.deleteWebhook":
      return stripe.deleteWebhook(action.id, signal);
    case "appstore.deleteBundleId":
      return appstore.deleteBundleId(action.id, signal);
    case "appstore.removeFromGroup":
      return appstore.removeFromBetaGroup(action.groupId, action.buildId, signal);
  }
}
