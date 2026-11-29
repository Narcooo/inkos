import {readArtifactRevision} from "../harness/artifact-reader.js";
import {recordExecutionEvidence} from "../harness/execution-evidence.js";
import {ShortProductionStateSchema, type ShortStage} from "./short-production-state.js";

type PackageSelection = {artifactId: string; revisionId: string; generationId?: string};

/** The continuation belongs to the saved write. Reviewing the same edition in
 * another request neither performs that write nor revokes its checkpoint. */
export async function selectSavedPackage(root: string, workId: string, selection: PackageSelection) {
  const selected = await readArtifactRevision({projectRoot: root, workId, artifactId: selection.artifactId});
  if (selected.revision.id !== selection.revisionId) {
    throw Object.assign(new Error("The selected sales copy changed before review."), {code: "ARTIFACT_REVISION_CONFLICT"});
  }
  if (selected.revision.path !== "source/final/sales-package.md") {
    throw Object.assign(new Error("Select the registered sales-package Markdown."), {code: "SHORT_PACKAGE_SOURCE_MISMATCH"});
  }
  if (!selection.generationId) return {selected};
  const currentManuscript = selected.work.artifacts.find(a => a.revisions.some(r =>
    r.id === a.currentRevisionId && r.path === "source/final/short-story.json"));
  const archive = selected.work.artifacts.find(a => a.revisions.some(r =>
    r.id === a.currentRevisionId && r.path === "source/production-state.json"));
  let proof: ShortStage["savedGeneration"];
  let recoveredFrom: string | undefined;
  let latest: ShortStage | undefined;
  let cursor = archive?.currentRevisionId;
  const visited = new Set<string>();
  // Earlier versions erased the checkpoint on a successful review-only call.
  // Follow accepted parent revisions only while the reviewed edition is intact.
  while (archive && cursor) {
    if (visited.has(cursor)) throw Object.assign(new Error("Cyclic production-state history."), {code: "SHORT_PACKAGE_HISTORY_INVALID"});
    visited.add(cursor);
    const state = await readArtifactRevision({projectRoot: root, workId, artifactId: archive.id, revisionId: cursor});
    const current = ShortProductionStateSchema.parse(JSON.parse(state.bytes.toString("utf8"))).stages.package;
    if (!current) break;
    if (latest && (current.inputHash !== latest.inputHash || current.retainedCover?.artifactId !== latest.retainedCover?.artifactId ||
        current.retainedCover?.revisionId !== latest.retainedCover?.revisionId)) break;
    if (current.savedGeneration) {
      proof = current.savedGeneration;
      if (cursor !== archive.currentRevisionId) recoveredFrom = cursor;
      break;
    }
    if (current.status !== "completed" || current.reviewedArtifact?.artifactId !== selection.artifactId ||
        current.reviewedArtifact.revisionId !== selection.revisionId) break;
    latest = current;
    cursor = state.revision.parentRevisionId;
  }
  if (!proof || proof.generationId !== selection.generationId || proof.artifactId !== selection.artifactId ||
      proof.revisionId !== selection.revisionId || proof.manuscriptRevisionId !== currentManuscript?.currentRevisionId) {
    throw Object.assign(new Error("The interrupted generation does not match the current manuscript and package."), {code: "SHORT_PACKAGE_RECOVERY_STALE"});
  }
  if (recoveredFrom) recordExecutionEvidence("package-generation-checkpoint-recovered", {workId, stateRevisionId: recoveredFrom, ...proof});
  return {selected, proof, recoveredFrom};
}
