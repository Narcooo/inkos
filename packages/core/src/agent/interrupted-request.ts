import { readTranscriptEvents } from "../interaction/session-transcript.js";
import { interruptedToolExchanges } from "../interaction/session-transcript-restore.js";
import type { SessionKind } from "../interaction/session.js";
import { ActionResultSchema, type ActionResult, type ActionArtifactRef } from "../harness/contracts.js";
import { readArtifactRevision } from "../harness/artifact-reader.js";

/** Verify historical writes individually. Only complete output sets may replay an operation. */
export async function recoverInterruptedActionResults(
  root: string,
  sessionId: string,
  input: string,
  sessionKind?: SessionKind,
) {
  const exchanges = interruptedToolExchanges(await readTranscriptEvents(root, sessionId), sessionKind, input);
  const completed: Array<{ toolName: string; parameters: unknown; result: ActionResult }> = [];
  const partial: Array<{
    toolName: string;
    current: ActionArtifactRef[];
    missing: Array<{reference: ActionArtifactRef; code: string}>;
  }> = [];
  for (const exchange of exchanges) {
    const message = exchange.result.message as Record<string, unknown>;
    if (message.isError === true || !message.details || typeof message.details !== "object") continue;
    const details = message.details as Record<string, unknown>;
    const host = details.hostExecution as { risk?: unknown; status?: unknown; artifacts?: unknown } | undefined;
    if (!host || host.status !== "success" || !["recoverable-write", "destructive-write"].includes(String(host.risk))) continue;
    const parsed = ActionResultSchema.safeParse({
      status: host.status,
      summary: typeof details.displayText === "string" && details.displayText.trim()
        ? details.displayText : "Recovered completed operation",
      artifacts: host.artifacts,
      observations: Array.isArray(details.observations) ? details.observations : [],
      ...(details.operationReceipts ? { operationReceipts: details.operationReceipts } : {}),
      data: details,
    });
    if (!parsed.success || !parsed.data.artifacts.length) continue;
    const current: ActionArtifactRef[] = [];
    const missing: Array<{reference: ActionArtifactRef; code: string}> = [];
    for (const reference of parsed.data.artifacts) {
      if (!reference.revisionId) {
        missing.push({reference, code:"RECOVERY_REVISION_UNSPECIFIED"});
        continue;
      }
      try {
        const source = await readArtifactRevision({projectRoot:root, ...reference});
        if (source.artifact.currentRevisionId === reference.revisionId) current.push(reference);
        else missing.push({reference, code:"RECOVERY_OUTPUT_SUPERSEDED"});
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ARTIFACT_NOT_FOUND" || code === "ARTIFACT_SNAPSHOT_UNAVAILABLE" || code === "ARTIFACT_REVISION_CONFLICT") {
          missing.push({reference,code});
        } else {
          throw cause;
        }
      }
    }
    const toolName = String(exchange.call.name);
    if (missing.length) partial.push({toolName, current, missing});
    else completed.push({toolName, parameters:exchange.call.arguments, result:parsed.data});
  }
  return {completed, partial};
}
