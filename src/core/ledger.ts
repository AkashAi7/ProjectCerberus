import { hash } from "./crypto.js";
import type { Principal } from "./schemas.js";

export function principalLedgerKey(principal: Pick<Principal, "tenantId" | "subject">): string {
  return hash("principal-ledger", { tenantId: principal.tenantId, subject: principal.subject });
}
