import type {ArchiveContinuation, WorkManifest} from "./contracts.js";

/** Advertise the existing domain actions with the artifact versions they use. */
export function packageFieldEdits(work: WorkManifest) {
  const edits = [{fields:["intro","sellingPoints"],action:"short-fiction__package_short_fiction",
    parameters:{workId:work.id,reviseSalesCopyOnly:true}}];
  const covers=registeredCoverReferences(work).map(ref=>({
    fields:["coverPrompt"],action:"short-fiction__package_short_fiction",
    parameters:{workId:work.id,retainedCoverDescription:ref},
  }));
  return [...edits,...covers];
}

export function existingSalesSource(work: WorkManifest | null | undefined) {
  if (!work) return;
  for(const artifact of work.artifacts) {
    const revision=artifact.revisions.find(r=>r.id===artifact.currentRevisionId && r.path==="source/final/sales-package.json");
    if(revision)return {workId:work.id,artifactId:artifact.id,revisionId:revision.id,path:revision.path};
  }
}


function isShortCoverPath(path: string) {
  return path === "source/final/cover.png" || path === "source/final/cover.jpg";
}

/** The actual artwork included alongside the sales Markdown in the renewed edition. */
export function packagedSalesCover(edition: ArchiveContinuation | undefined, workId: string) {
  if (edition?.mode !== "same_members" || edition.source.workId !== workId) return;
  if (!edition.members.some(member => member.path === "source/final/sales-package.md")) return;
  const covers = edition.members.filter(member => isShortCoverPath(member.path));
  return covers.length === 1 ? covers[0] : undefined;
}

export function registeredCoverReferences(work:WorkManifest){
  return work.artifacts.flatMap(artifact=>{
    const revision=artifact.revisions.find(r=>r.id===artifact.currentRevisionId);
    return revision && isShortCoverPath(revision.path)
      ? [{artifactId:artifact.id,revisionId:revision.id}] : [];
  });
}
