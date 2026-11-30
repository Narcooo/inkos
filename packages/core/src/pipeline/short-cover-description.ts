import { Type } from "@sinclair/typebox";
import { runWorkerAgentTool } from "../agent/worker-agent.js";
import { prepareWorkerMessages, resolveWorkerMethod, type AgentContext } from "../agents/base.js";
import { readArtifactRevision } from "../harness/artifact-reader.js";
import { recordExecutionEvidence } from "../harness/execution-evidence.js";
import type {Observation} from "../models/observation.js";
import { rasterMimeType } from "../utils/raster-format.js";

export interface CoverDrawingMethod {
  readonly id:string;
  readonly status:"applied"|"not_provided"|"disabled";
  readonly references:ReadonlyArray<{readonly path:string;readonly body:string}>;
}

export async function resolveCoverDrawingMethod(projectRoot:string,disabled=false):Promise<CoverDrawingMethod>{
  const id="inkos-story-cover";
  if(disabled)return {id,status:"disabled",references:[]};
  const method=await resolveWorkerMethod({projectRoot},id);
  const references=method.resources.filter(r=>r.path==="references/illustration.md").map(r=>({path:r.path,body:r.body}));
  return {id,status:references.length?"applied":"not_provided",references};
}

export async function describeRegisteredShortCover(
  root: string,
  workId: string,
  selection: { artifactId: string; revisionId: string; reader: AgentContext; mode?: "revise" | "rewrite" },
  edit: { language: "zh" | "en"; authorRequest: string; previousDescription: string; title: string; synopsis: string;
    drawingPassages: readonly { reference: {artifactId: string; revisionId: string; checksum: string; startLine: number; endLine: number}; content: string; current: boolean }[];
    findings?: readonly Observation[] },
  signal?: AbortSignal,
) {
  const { artifact, revision, bytes } = await readArtifactRevision({
    projectRoot: root, workId, artifactId: selection.artifactId,
  });
  if (revision.id !== selection.revisionId) {
    throw Object.assign(new Error("The selected cover changed. Read the current revision before describing it."), {
      code: "ARTIFACT_REVISION_CONFLICT", artifactId: artifact.id,
      expectedRevisionId: selection.revisionId, currentRevisionId: revision.id,
    });
  }
  const mimeType = rasterMimeType(bytes);
  if (!mimeType || !["source/final/cover.png", "source/final/cover.jpg"].includes(revision.path)) {
    throw Object.assign(new Error("Select the registered final cover image of this short story."), {
      code: "SHORT_PACKAGE_COVER_NOT_IMAGE",
    });
  }

  const { default: sharp } = await import("sharp");
  const thumbnailBox = { width: 225, height: 300 };
  let thumbnail: Buffer;
  try {
    thumbnail = await sharp(bytes).resize({ ...thumbnailBox, fit: "inside", withoutEnlargement: true }).png().toBuffer();
  } catch (cause) {
    throw Object.assign(new Error("The registered image could not be rendered at phone size.", { cause }), {
      code: "SHORT_PACKAGE_COVER_UNREADABLE",
    });
  }
  const reader = selection.reader;
  const maxTokens = Math.min(2048, reader.client.defaults.maxTokens);
  const method = await resolveWorkerMethod(reader, "inkos-story-cover");
  const rewrite = selection.mode === "rewrite";
  const instruction = rewrite
    ? edit.language === "en" ? "Write a new English delivery caption from these finished cover pixels." : "请根据所给成品图，重新写一份交给发行美术的中文封面说明。"
    : edit.language === "en" ? "Review the existing English sales description against the supplied finished cover. Return the corrected description." : "请对照所给成品书封校准现有销售说明，用中文提交校准后的说明。";
  const feedback = edit.findings?.length ? edit.findings : undefined;
  const passageGuidance = edit.drawingPassages.length
    ? " The supplied passages identify story details in the registered drawing brief. Compare them with the visible artwork. Use only details supported by the pixels. A historical passage describes a previous version of the story."
    : "";
  const messages = await prepareWorkerMessages(reader, [
    {role:"system",content:feedback
      ? instruction+" Verify the cited discrepancy against the supplied image. Correct the description where the pixels support that correction. If a requested story detail is absent from the artwork, describe what is actually there." + passageGuidance
      : instruction + passageGuidance},
    {role:"user",content:JSON.stringify({authorRequest:edit.authorRequest,
      ...(feedback ? {storyTitle:edit.title,previousDescription:edit.previousDescription,
        reviewFindings:feedback.map(o=>({code:o.code,finding:o.summary,references:o.sourceRefs}))}
        : rewrite ? {storyTitle:edit.title,synopsis:edit.synopsis} : {previousDescription:edit.previousDescription}),
      ...(edit.drawingPassages.length ? { drawingPassages: edit.drawingPassages } : {}),
      images:["phoneThumbnail","registeredOriginal"],
    })},
  ],maxTokens,"registered-cover-description",{method});
  const result = await runWorkerAgentTool(reader.client, reader.model, messages, {
    name: "submit_registered_cover_description",
    label: "Describe the registered cover",
    description: "Submit the observed cover description.",
    parameters: Type.Object({ description: Type.String({ minLength: 1, pattern: "\\S" }) }, { additionalProperties: false }),
  }, {
    signal, maxTokens,recoverOutputLimit:true,
    inputImages: [
      { type: "image", mimeType: "image/png", data: thumbnail.toString("base64") },
      { type: "image", mimeType, data: bytes.toString("base64") },
    ],
  });
  const source = { workId, artifactId: artifact.id, revisionId: revision.id, checksum: revision.checksum };
  recordExecutionEvidence("short-cover-described", { source, model: reader.model, thumbnailBox, mode: rewrite ? "rewrite" : "revise",
    ...(edit.drawingPassages.length ? {drawingPassages: edit.drawingPassages.map(({reference,current}) => ({...reference,current}))} : {}),
    ...(feedback?{reviewFindings:feedback.map(o=>({code:o.code,target:o.target,targetHash:o.targetHash}))}:{}) });
  return { source, description: result.description };
}
