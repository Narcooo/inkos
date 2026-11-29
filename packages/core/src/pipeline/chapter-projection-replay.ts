import {createHash} from "node:crypto";
import {executionRecords, recordExecutionEvidence} from "../harness/execution-evidence.js";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import type {ChapterMeta} from "../models/chapter.js";
import {StateManifestSchema} from "../models/runtime-state.js";
import type {RuntimeStateSnapshot} from "../state/state-reducer.js";
import {loadRuntimeStateSnapshotAtChapter, runtimeProjectionWrites, type RuntimeStateProjection} from "../state/runtime-state-store.js";
import type {AtomicFileWrite} from "../utils/atomic-file-set.js";
import {captureWorkSourceState, syncWorkSourceArtifacts} from "../harness/source-sync.js";

/** A missing summary alone does not establish a gap in an older book. Its checkpoint
 * can show that the chapter retained an earlier state after validation failed. */
export async function firstPendingChapterProjection(bookDir: string, chapters: readonly ChapterMeta[], live: RuntimeStateSnapshot): Promise<number | undefined> {
  const summaries = new Set(live.chapterSummaries.rows.map(row => row.chapter));
  for (const chapter of [...chapters].sort((a,b) => a.number-b.number)) {
    if (chapter.pendingStateProjection || chapter.number > live.manifest.lastAppliedChapter) return chapter.number;
    if (summaries.has(chapter.number)) continue;
    let raw: string;
    try { raw = await readFile(join(bookDir,"story","snapshots",String(chapter.number),"state","manifest.json"), "utf8"); }
    catch (error) {
      // Imported live state need not include an archive for every historical chapter.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const checkpoint = StateManifestSchema.parse(JSON.parse(raw));
    if (checkpoint.lastAppliedChapter !== chapter.number) return chapter.number;
  }
  return undefined;
}

export function projectionRecovery(bookId: string, chapterNumber: number) {
  return {action:"longform__resync_chapter_state",workId:bookId,parameters:{bookId,chapterNumber},
    reason:"Rebuild the missing state and dependent checkpoints from the saved chapter bodies, then resume the requested operation."};
}

const rebuiltEvent = "chapter-projections-rebuilt";

function projectionDependency(path: string): boolean {
  if (path.startsWith("source/chapters/")) return path.endsWith(".md");
  return path === "source/book.json" || path.startsWith("source/story/state/") ||
    path.startsWith("source/story/snapshots/") || path.startsWith("source/story/book_rules.") ||
    ["outline/story_frame.md", "current_state.md", "pending_hooks.md", "chapter_summaries.md"].some(file => path === "source/story/" + file);
}

async function projectionFingerprint(projectRoot: string, workId: string, chapters: readonly ChapterMeta[]) {
  const files = await captureWorkSourceState(projectRoot, workId, projectionDependency);
  // Review observations and timestamps can change independently of narrative state.
  const titles = chapters.map(chapter => [chapter.number, chapter.title]);
  return createHash("sha256").update(JSON.stringify([titles, [...files].sort(([a],[b]) => a.localeCompare(b, "en"))])).digest("hex");
}

export async function replayChapterProjections(input: {
  projectRoot: string; bookDir: string; bookId: string; chapters: readonly ChapterMeta[]; first: number; allowNewHooks?: boolean; language: "en" | "zh";
  project: (chapter: ChapterMeta, baseline: RuntimeStateSnapshot) => Promise<RuntimeStateProjection>;
  signal?: AbortSignal;
}) {
  const range = input.chapters.filter(c => c.number >= input.first).sort((a,b) => a.number-b.number);
  if (!range.length || range.some((c,i) => c.number !== input.first+i)) {
    throw Object.assign(new Error("The chapter index does not contain a continuous range to rebuild."), {code:"STATE_PROJECTION_RANGE_INVALID",first:input.first});
  }
  const receipts = executionRecords(rebuiltEvent);
  const last = range[range.length - 1]!.number;
  const allowNewHooks = input.allowNewHooks ?? true;
  const matching = receipts?.filter(r => r.workId === input.bookId && r.allowNewHooks === allowNewHooks &&
    typeof r.first === "number" && r.first <= input.first && r.last === last);
  if (matching?.length && !range.some(chapter => chapter.pendingStateProjection)) {
    const fingerprint = await projectionFingerprint(input.projectRoot, input.bookId, input.chapters);
    if (matching.some(r => r.fingerprint === fingerprint)) {
      return { rebuiltChapters: [] as number[], reusedChapters: range.map(chapter => chapter.number) };
    }
  }
  let baseline = await loadRuntimeStateSnapshotAtChapter({bookDir:input.bookDir,chapterNumber:input.first-1,language:input.language}).catch(cause=>{
    throw Object.assign(new Error("The preceding state checkpoint is unavailable.",{cause}),{code:"STATE_PROJECTION_BASELINE_UNAVAILABLE",chapterNumber:input.first-1});
  });
  if (baseline.manifest.lastAppliedChapter !== input.first-1) {
    throw Object.assign(new Error("The selected checkpoint ends before the requested repair range."),{code:"STATE_PROJECTION_GAP",recovery:projectionRecovery(input.bookId,baseline.manifest.lastAppliedChapter+1)});
  }
  const writes: AtomicFileWrite[] = [];
  for (const chapter of range) {
    input.signal?.throwIfAborted();
    const projection = await input.project(chapter, baseline);
    if (projection.snapshot.manifest.lastAppliedChapter !== chapter.number) {
      throw Object.assign(new Error("The proposed projection did not reach its source chapter."), {code:"STATE_PROJECTION_INCOMPLETE",chapterNumber:chapter.number});
    }
    baseline = projection.snapshot;
    writes.push(...runtimeProjectionWrites(join("story","snapshots",String(chapter.number)), projection));
    if (chapter === range[range.length-1]) writes.push(...runtimeProjectionWrites("story",projection));
  }
  const updated = input.chapters.map(chapter => {
    if (chapter.number < input.first) return chapter;
    const {pendingStateProjection: _cleared, ...meta} = chapter;
    return {...meta, observations: meta.observations.filter(o => o.scope !== "state-projection" &&
      o.code !== "state-validation-unavailable" && o.code !== "state-sync-required" && o.code !== "upstream-revision" &&
      !(o.category === "execution" && (o.code.startsWith("state-reconciliation:") || o.code === "state-projection-review")))};
  });
  writes.push({relativePath:join("chapters","index.json"),content:JSON.stringify(updated,null,2)+"\n"});
  input.signal?.throwIfAborted();
  await syncWorkSourceArtifacts({projectRoot:input.projectRoot,workId:input.bookId,accept:true,
    writes:writes.map(write=>({...write,relativePath:join("works",input.bookId,"source",write.relativePath)}))});
  if (receipts) {
    recordExecutionEvidence(rebuiltEvent, {workId: input.bookId, first: input.first, last, allowNewHooks,
      fingerprint: await projectionFingerprint(input.projectRoot, input.bookId, updated)});
  }
  return {rebuiltChapters: range.map(c => c.number), reusedChapters: [] as number[]};
}
