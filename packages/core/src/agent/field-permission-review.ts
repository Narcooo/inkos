import {Type} from "@sinclair/typebox";
import type {ArtifactFieldScope} from "../harness/contracts.js";
import type {LLMClient} from "../llm/provider.js";
import {runWithAgentTrajectoryRole} from "../llm/agent-trajectory.js";
import {runWorkerAgentTool} from "./worker-agent.js";

export function disputedFieldPermissions(scope: ArtifactFieldScope) {
  return scope.protectedFields.filter(({field}) =>
    scope.requiredSourceFields.some(required => required.field === field) &&
    !scope.permissionDecisions?.some(decision => decision.field === field));
}

/** Apply recorded decisions to write constraints. Read-only checks keep their own delivery steps. */
export function effectiveFieldPermissions(scope: ArtifactFieldScope): ArtifactFieldScope {
  if (!scope.permissionDecisions?.length) return scope;
  const decisions = new Map(scope.permissionDecisions.map(row => [row.field, row.decision]));
  return { ...scope,
    protectedFields: scope.protectedFields.filter(claim => decisions.get(claim.field) !== "revise"),
    requiredSourceFields: scope.requiredSourceFields.filter(claim => decisions.get(claim.field) !== "preserve"),
  };
}

/** Checking a field against a source may require either an edit or a read-only
 * comparison. Determine which the author authorized before projecting changes. */
export async function verifyFieldPermissions(client: LLMClient, authorRequest: string, scope: ArtifactFieldScope, signal?: AbortSignal): Promise<ArtifactFieldScope> {
  const disputed = disputedFieldPermissions(scope);
  const decisions = [...(scope.permissionDecisions ?? [])];
  for (const claim of disputed) {
    const parameters = Type.Object({
      decision: Type.Union([Type.Literal("revise"), Type.Literal("preserve"), Type.Literal("unclear")]),
      quote: Type.String({minLength: 1, description: "Exact contiguous words from the original author instruction supporting the decision, including its qualification."}),
    }, {additionalProperties: false});
    const result = await runWithAgentTrajectoryRole("workflow", () => runWorkerAgentTool(client, client._piModel!.id, [
      {role: "system", content: "Determine edit permission for one field of a document. Read the original author instruction independently. The two extracted claims are hypotheses. Return revise only if the author explicitly authorizes changing this field. Return preserve for a requirement to keep its text unchanged, including a comparison that permits reporting discrepancies only. When instructions are incompatible, permission is conditional on an unverified fact, or no clear permission exists, return unclear. An instruction to preserve the source object or a different field does not preserve this field. Quote the author's controlling words exactly."},
      {role: "user", content: JSON.stringify({authorRequest, field: claim.field, claimedProtection: claim.quote,
        sourceRequirement: scope.requiredSourceFields.find(row => row.field === claim.field)!.quote})},
    ], {name: "verify_field_permission", label: "Resolve field edit permission", description: "Identify the author-granted edit permission for this field.",
      parameters, validate: value => {
        if (!authorRequest.includes(value.quote)) throw Object.assign(new Error("Field permission requires original author wording."), {code: "FIELD_PERMISSION_EVIDENCE_INVALID"});
        return value;
      }}, {signal}));
    decisions.push({field: claim.field, ...result});
  }
  return effectiveFieldPermissions({ ...scope, permissionDecisions: decisions });
}
