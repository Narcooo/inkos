import {isDeepStrictEqual} from "node:util";
import {Value} from "@sinclair/typebox/value";
import {makeShortSalesPackage, renderShortFictionSalesPackage} from "../agents/short-fiction.js";
import {ShortPackageToolSchema} from "../agents/short-fiction-tool.js";
import {readArtifactRevision} from "./artifact-reader.js";
import {existingSalesSource} from "./package-field-edits.js";
import type {OperationReceipt, WorkManifest} from "./contracts.js";

type Source = OperationReceipt["sources"][number];

function readSalesDocument(bytes: Buffer) {
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (!Value.Check(ShortPackageToolSchema, value)) throw Object.assign(new Error("The registered sales document is invalid."), {code: "SHORT_PACKAGE_SOURCE_INVALID"});
  return value;
}

/** Describing an existing rendering updates its brief. That measured caption
 * can coexist with the original drawing receipt if the rest of the input is
 * unchanged and the new description demonstrably belongs to the same image. */
export async function operationInputsAreCurrent(root: string, work: WorkManifest, receipt: OperationReceipt, target: Source, receipts: readonly OperationReceipt[]) {
  const isCurrent = (ref: Source) => ref.workId === work.id &&
    work.artifacts.some(artifact => artifact.id === ref.artifactId && artifact.currentRevisionId === ref.revisionId);
  const changed = receipt.sources.filter(source => !isCurrent(source));
  if (!changed.length) return true;
  if (receipt.operation !== "generate_cover" || changed.length !== 1) return false;
  const original = changed[0]!;
  const sales = existingSalesSource(work);
  if (!sales || original.workId !== work.id || original.artifactId !== sales.artifactId) return false;
  const markdown = work.artifacts.find(artifact => artifact.revisions.some(revision =>
    revision.id === artifact.currentRevisionId && revision.path === "source/final/sales-package.md"));
  if (!markdown) return false;
  const described = receipts.some(r => r.operation === "package" && r.sources.every(isCurrent) &&
    r.sources.some(s => s.artifactId === target.artifactId && s.revisionId === target.revisionId) &&
    r.sources.some(s => s.artifactId === markdown.id && s.revisionId === markdown.currentRevisionId));
  if (!described) return false;

  const [before, after, projection] = await Promise.all([
    readArtifactRevision({projectRoot: root, ...original}), readArtifactRevision({projectRoot: root, ...sales}),
    readArtifactRevision({projectRoot: root, workId: work.id, artifactId: markdown.id}),
  ]);
  const previous = readSalesDocument(before.bytes), current = readSalesDocument(after.bytes);
  if (previous.title !== current.title || previous.intro !== current.intro ||
    !isDeepStrictEqual(previous.sellingPoints, current.sellingPoints)) return false;
  const projected = renderShortFictionSalesPackage(makeShortSalesPackage(current), work.language === "en" ? "en" : "zh").trimEnd() + "\n";
  return projection.bytes.equals(Buffer.from(projected));
}
