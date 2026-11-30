import {createHash} from "node:crypto";
import {Type} from "@sinclair/typebox";
import type {ImageContent} from "@mariozechner/pi-ai";
import {prepareWorkerMessages, type AgentContext} from "../../agents/base.js";
import {runWorkerAgentTool} from "../../agent/worker-agent.js";
import {rasterMimeType} from "../../utils/raster-format.js";
import {readArtifactRevision} from "../artifact-reader.js";
import {currentExecutionAuthorRequest} from "../execution-evidence.js";
import {numberReviewSource,resolveObservationSources} from "../../models/observation.js";
import {persistArtifactReview} from "./review-report.js";

type Source = Awaited<ReturnType<typeof readArtifactRevision>>;
const Region = Type.Object({
  left: Type.Integer({minimum:0}), top: Type.Integer({minimum:0}),
  width: Type.Integer({minimum:1}), height: Type.Integer({minimum:1}),
}, {additionalProperties:false});
type Rectangle = {left: number; top: number; width: number; height: number};

export async function reviewImageArtifact(root: string, reader: AgentContext, target: Source,
  referenceIds: readonly string[], instruction: string, signal?: AbortSignal) {
  const {artifact, revision, work, bytes} = target;
  const mimeType = rasterMimeType(bytes);
  if (!mimeType) throw Object.assign(new Error("This raster format cannot be reviewed."), {code:"ARTIFACT_IMAGE_FORMAT_UNSUPPORTED"});
  const {default:sharp} = await import("sharp");
  let original: Buffer, displayedMime: string, width: number, height: number, thumb: Buffer;
  try {
    const metadata = await sharp(bytes).metadata();
    const rotate = metadata.orientation !== undefined && metadata.orientation !== 1;
    if (rotate) {
      const upright = await sharp(bytes).autoOrient().png().toBuffer({resolveWithObject:true});
      original = upright.data; displayedMime = "image/png"; width = upright.info.width; height = upright.info.height;
    } else {
      original = bytes; displayedMime = mimeType; width = metadata.width; height = metadata.height;
    }
    thumb = await sharp(original).resize({width:225,height:300,fit:"inside",withoutEnlargement:true}).png().toBuffer();
  } catch (cause) {
    throw Object.assign(new Error("The registered raster image could not be decoded.",{cause}),{code:"ARTIFACT_IMAGE_UNREADABLE"});
  }
  const image = (buffer: Buffer, mime: string): ImageContent => ({type:"image",mimeType:mime,data:buffer.toString("base64")});
  const pixels = [image(thumb,"image/png"), image(original,displayedMime)];
  const sources = new Map<string,string>();
  const references = [];
  const inputs = [];
  for (const id of new Set(referenceIds)) {
    if (id === artifact.id) continue;
    const ref = await readArtifactRevision({projectRoot:root,workId:work.id,artifactId:id});
    const pin = {artifactId:id,revisionId:ref.revision.id,checksum:ref.revision.checksum};
    references.push(pin);
    if (ref.revision.contentType.startsWith("text/") || ref.revision.contentType === "application/json") {
      const text = ref.bytes.toString("utf8");
      sources.set(id,text);
      inputs.push({...pin,sourceId:id,path:ref.revision.path,numberedText:numberReviewSource(text)});
    } else {
      const mime = rasterMimeType(ref.bytes);
      if (!mime) throw Object.assign(new Error("This comparison reference requires a text or supported image artifact."), {code:"ARTIFACT_REVIEW_REFERENCE_UNSUPPORTED",artifactId:id});
      pixels.push(image(ref.bytes,mime));
      inputs.push({...pin,path:ref.revision.path,imageNumber:pixels.length});
    }
  }

  const regions: Array<{id:string;rect:Rectangle;checksum:string}> = [];
  const scope = currentExecutionAuthorRequest() ?? instruction;
  const maxTokens = Math.min(4096,reader.client.defaults.maxTokens);
  let cited: Array<Array<{sourceId:string;quote:string}>> = [];
  const messages = await prepareWorkerMessages(reader, [
    {role:"system",content:"Review the actual registered artwork against the author's request. The first image is the thumbnail, the second the original. The coordinator's focus is a question, not a claim to confirm. Inspect any consequential detail you cannot resolve at whole-image scale using inspect_image_region. Report observable agreement, contradictions or uncertainty. A source document establishes what was requested; only the pixels establish what was drawn. For a claim about a cited text, select its sourceId and inclusive numbered lines. The host retrieves the exact words. A review can identify material issues and still be a completed review."},
    {role:"user",content:JSON.stringify({authorRequest:scope,reviewFocus:instruction,target:{artifactId:artifact.id,revisionId:revision.id,width,height},references:inputs})},
  ], maxTokens, "registered-image-review");
  const review = await runWorkerAgentTool(reader.client,reader.model,messages,{
    name:"submit_image_review",label:"Review the registered image",description:"Submit findings with the observed view and any text sources used.",
    parameters:Type.Object({
      summary:Type.String({minLength:1}), findings:Type.Array(Type.Object({
        assessment:Type.Union([Type.Literal("issue"),Type.Literal("observation"),Type.Literal("unavailable")]),
        finding:Type.String({minLength:1}),view:Type.String({description:"thumbnail, original or an inspected detail ID"}),
        references:Type.Array(Type.Object({sourceId:Type.String({description:"The sourceId of a supplied numbered text"}),startLine:Type.Integer({minimum:1}),endLine:Type.Integer({minimum:1})},{additionalProperties:false})),
      },{additionalProperties:false}),{minItems:1}),
    },{additionalProperties:false}),maxTurns:8,
    supportingTools:[{
      name:"inspect_image_region",label:"Inspect original image detail",description:"Open a rectangle of the original image in its native pixels. Coordinates use the original pixel width and height.",parameters:Region,
      execute:async(_id,input)=>{
        const rect = input as Rectangle;
        if(rect.left+rect.width>width || rect.top+rect.height>height) throw Object.assign(
          new Error("The selected region extends outside the original image."),{code:"ARTIFACT_IMAGE_REGION_OUT_OF_RANGE",width,height});
        const crop = await sharp(original).extract(rect).png().toBuffer();
        const detail = {id:"detail-"+(regions.length+1),rect,checksum:"sha256:"+createHash("sha256").update(crop).digest("hex")};
        regions.push(detail);
        return {content:[{type:"text",text:JSON.stringify(detail)},image(crop,"image/png")],details:detail};
      },
    }],
    validate:result=>{
      for (const finding of result.findings) {
        if (!["thumbnail","original"].includes(finding.view) && !regions.some(r=>r.id===finding.view))
          throw Object.assign(new Error("Use the name of a supplied view or an inspected detail."),{code:"ARTIFACT_IMAGE_VIEW_UNKNOWN"});
      }
      cited = result.findings.map(f => f.references.length ? resolveObservationSources([{
        code:"IMAGE_REFERENCE",summary:f.finding,evidence:[f.view],sourceRefs:f.references,
      }],sources)[0]!.sourceRefs : []);
      return result;
    },
  },{signal,maxTokens,inputImages:pixels});
  const pin = {workId:work.id,artifactId:artifact.id,revisionId:revision.id};
  const observations = review.findings.map((f,i)=>({code:"VISUAL-"+(i+1),assessment:f.assessment,category:"quality" as const,
    scope,target:pin,targetHash:revision.checksum,summary:f.finding,evidence:[f.view],sourceRefs:cited[i]!}));
  const thumbMetadata = await sharp(thumb).metadata();
  const imageEvidence = {width,height,thumbnail:{width:thumbMetadata.width,height:thumbMetadata.height},regions};
  const path = await persistArtifactReview(root,work.id,{...pin,targetHash:revision.checksum,scope,coordinatorInstruction:instruction,
    imageEvidence,references,summary:review.summary,observations});
  return {content:[{type:"text" as const,text:review.summary}],details:{kind:"artifact_reviewed",...pin,
    targetHash:revision.checksum,reviewedReferences:references,imageEvidence,path,observations}};
}
