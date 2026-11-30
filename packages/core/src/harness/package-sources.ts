import {createHash} from "node:crypto";
import JSZip from "jszip";
import {z} from "zod";
import {HarnessIdSchema, RelativeArtifactPathSchema, WorkResourceIdSchema, WorkManifestSchema, type WorkManifest} from "./contracts.js";

const PackageManifest = z.object({
  version:z.literal(1), workId:WorkResourceIdSchema,
  format:z.literal("inkos-playable-world").optional(), runId:WorkResourceIdSchema.optional(),
  sources:z.array(z.object({
    artifactId:WorkResourceIdSchema, revisionId:HarnessIdSchema, path:RelativeArtifactPathSchema,
    entry:RelativeArtifactPathSchema, checksum:z.string().min(1), byteLength:z.number().int().nonnegative(),
  })).min(1),
});

/** Paths reserved by the two native ZIP exporters. */
export function isWorkPackagePath(path: string): boolean {
  return path === "source/exports/delivery.zip" || /^source\/exports\/playable-[^/]+\.zip$/.test(path);
}

function invalid(code:string, item:string):never {
  throw Object.assign(new Error(`Invalid package member: ${item}`),{code,item});
}

/** Verify the actual archive members against the named registered revisions
 * before comparing those revisions to the Work's current edition. */
export async function inspectPackageSources(work: WorkManifest, bytes: Uint8Array) {
  try {
    const zip=await JSZip.loadAsync(bytes,{checkCRC32:true});
    const expected=new Set<string>();
    function member(path:string) {
      const entry=zip.file(path);
      if (!entry || expected.has(path)) return invalid("PACKAGE_MEMBER_MISSING_OR_DUPLICATE",path);
      expected.add(path);
      return entry;
    }
    const manifest=PackageManifest.parse(JSON.parse(await member("inkos-package.json").async("string")));
    if (manifest.workId!==work.id) invalid("PACKAGE_WORK_MISMATCH",manifest.workId);
    const playable=manifest.format==="inkos-playable-world";
    if (playable!==Boolean(manifest.runId)) invalid("PACKAGE_FORMAT_MISMATCH","inkos-package.json");
    const prefix=`works/${work.id}/`;
    const portable=playable ? WorkManifestSchema.parse(JSON.parse(await member(prefix+"work.json").async("string"))) : undefined;
    if (portable) {
      if (portable.id!==work.id || portable.artifacts.length!==manifest.sources.length) invalid("PACKAGE_WORK_MISMATCH",prefix+"work.json");
      member("README.txt");
    }
    const ids=new Set<string>();
    const sources=[];
    for (const source of manifest.sources) {
      if (ids.has(source.artifactId)) invalid("PACKAGE_SOURCE_DUPLICATE",source.artifactId);
      ids.add(source.artifactId);
      const artifact=work.artifacts.find(item=>item.id===source.artifactId);
      const revision=artifact?.revisions.find(item=>item.id===source.revisionId);
      if (!artifact || !revision) return invalid("PACKAGE_REVISION_UNKNOWN",source.artifactId);
      const expectedPath=playable?prefix+revision.path:revision.path.slice("source/".length);
      if (!revision.path.startsWith("source/") || source.path!==revision.path || source.entry!==expectedPath ||
          source.checksum!==revision.checksum || source.byteLength!==revision.byteLength) invalid("PACKAGE_SOURCE_MISMATCH",source.entry);
      const data=await member(source.entry).async("nodebuffer");
      if (data.length!==revision.byteLength || "sha256:"+createHash("sha256").update(data).digest("hex")!==revision.checksum)
        invalid("PACKAGE_BYTES_MISMATCH",source.entry);
      if (portable) {
        const item=portable.artifacts.find(a=>a.id===source.artifactId);
        const pinned=item?.revisions.find(r=>r.id===item.currentRevisionId);
        if (!pinned?.snapshotPath || pinned.id!==revision.id || pinned.path!==revision.path ||
            pinned.checksum!==revision.checksum || pinned.byteLength!==revision.byteLength)
          return invalid("PACKAGE_SNAPSHOT_MISMATCH",source.artifactId);
        if (!(await member(prefix+pinned.snapshotPath).async("nodebuffer")).equals(data))
          invalid("PACKAGE_SNAPSHOT_MISMATCH",pinned.snapshotPath);
      }
      sources.push({artifactId:source.artifactId,revisionId:revision.id,path:source.path,currentRevisionId:artifact.currentRevisionId});
    }
    const extra=Object.values(zip.files).find(file=>!file.dir&&!expected.has(file.name));
    if (extra) invalid("PACKAGE_UNLISTED_MEMBER",extra.name);
    return {runId:manifest.runId,status:sources.every(s=>s.revisionId===s.currentRevisionId)?"current" as const:"stale" as const,sources};
  } catch (cause) {
    throw Object.assign(new Error("Cannot verify the registered delivery archive.", {cause}), {code:"DELIVERY_ARCHIVE_INVALID"});
  }
}
