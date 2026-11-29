import {basename} from "node:path";
import {Value} from "@sinclair/typebox/value";
import type {WorkManifest,WorkProfile} from "./contracts.js";
import {artifactDomainOwner} from "./artifact-edit-policy.js";
import {readArtifactRevision} from "./artifact-reader.js";
import {makeShortSalesPackage,renderShortFictionSalesPackage,renderShortFictionDraftMarkdown,shortTitlePath,ShortFictionBatchDraftSchema} from "../agents/short-fiction.js";
import {ShortPackageToolSchema} from "../agents/short-fiction-tool.js";

/** Manuscript ownership and the enclosing draft come from the short-fiction
 * storage contract. The selected artifact keeps its own review identity. */
export function shortManuscriptReviewTarget(work: WorkManifest, profile: WorkProfile, path: string) {
  if (artifactDomainOwner(work, path, profile) !== 'short-fiction') return;
  const chapter = /^(source\/(?:final|drafts\/[^/]+))\/chapters\/\d+\.md$/.exec(path);
  if (chapter) return {kind:'chapter' as const, collectionPath:chapter[1]+'/full.md'};
  if (path === 'source/final/short-story.json' || /^source\/final\/[^/]+\.md$/.test(path)
    || /^source\/drafts\/[^/]+\/(?:draft\.json|full\.md)$/.test(path)) return {kind:'manuscript' as const};
}

/** Prefer the domain's commercial review target when the selected file is its
 * exact content projection. An explicitly named file keeps its own identity. */
export async function reviewSubjectIdentity(root:string,work:WorkManifest,selected:{artifactId:string;path:string},request:string) {
  if(work.profileId!=="short-fiction" || request.includes(selected.artifactId) || request.includes(basename(selected.path))) return selected.artifactId;
  function current(path:string) {
    for (const a of work.artifacts) {
      const r=a.revisions.find(r=>r.id===a.currentRevisionId && r.path===path);
      if (r) return {artifactId:a.id,revisionId:r.id,checksum:r.checksum};
    }
  }
  const source=current(selected.path)!;
  const read=(s:{artifactId:string;revisionId:string})=>readArtifactRevision({projectRoot:root,workId:work.id,...s});
  const language=work.language==="en"?"en":"zh";
  function documentJson(bytes:Buffer):unknown {
    try { return JSON.parse(bytes.toString("utf8")); }
    catch(cause) { throw Object.assign(new Error("The registered review source contains invalid JSON.",{cause}),{code:"ARTIFACT_INVALID"}); }
  }
  if(selected.path==="source/final/sales-package.json"){
    const markdown=current("source/final/sales-package.md");
    if(!markdown)return selected.artifactId;
    const [document,projection]=await Promise.all([read(source),read(markdown)]);
    const data=documentJson(document.bytes);
    if(!Value.Check(ShortPackageToolSchema,data))throw Object.assign(new Error("Invalid sales package source."),{code:"SHORT_PACKAGE_SOURCE_INVALID"});
    const text=renderShortFictionSalesPackage(makeShortSalesPackage(data),language).trimEnd()+"\n";
    return projection.bytes.equals(Buffer.from(text))?markdown.artifactId:selected.artifactId;
  }
  const full=current("source/final/full.md");
  if(!full || !selected.path.startsWith("source/final/") || !selected.path.endsWith(".md") || source.checksum!==full.checksum)return selected.artifactId;
  const manuscript=current("source/final/short-story.json");
  if(!manuscript)return selected.artifactId;
  const [document,projection]=await Promise.all([read(manuscript),read(full)]);
  const parsed=ShortFictionBatchDraftSchema.safeParse(documentJson(document.bytes));
  if (!parsed.success) throw Object.assign(new Error("The registered manuscript is invalid.",{cause:parsed.error}),{code:"ARTIFACT_INVALID"});
  if (selected.path!=="source/final/full.md" && selected.path!==shortTitlePath(parsed.data.storyTitle)) return selected.artifactId;
  const text=renderShortFictionDraftMarkdown(parsed.data,language).trimEnd()+"\n";
  return projection.bytes.equals(Buffer.from(text))?manuscript.artifactId:selected.artifactId;
}
