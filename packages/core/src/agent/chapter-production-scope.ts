import { Type } from "@sinclair/typebox";
import type { WorkManifest, RequestDeliveryState } from "../harness/contracts.js";
import type { LLMClient } from "../llm/provider.js";
import { runWithAgentTrajectoryRole } from "../llm/agent-trajectory.js";
import { runWorkerAgentTool } from "./worker-agent.js";

type Scope = NonNullable<RequestDeliveryState["chapterProductionScopes"]>[number];
const ordinal = Type.Integer({minimum:1,maximum:Number.MAX_SAFE_INTEGER-1});
const schema = Type.Object({
  authorQuote: Type.String({description:"Exact author passage specifying the chapter prose to produce. Use an empty string when no definite writing range is requested."}),
  ranges: Type.Array(Type.Tuple([ordinal,ordinal]), {description:"Inclusive first and last chapter numbers for each requested writing range, in order. Empty when no definite range applies."}),
}, {additionalProperties:false});

export function registeredChapterNumbers(work: WorkManifest) {
  const numbers = new Set<number>();
  for (const artifact of work.artifacts) {
    if (artifact.kind !== "chapter") continue;
    const revision = artifact.revisions.find(r=>r.id===artifact.currentRevisionId);
    const match = revision && /^source\/chapters\/(\d+)_.*\.md$/u.exec(revision.path);
    if (match) numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a,b)=>a-b);
}

export async function readChapterProductionScope(client: LLMClient, authorRequest: string, work: WorkManifest,
  baseline: WorkManifest | undefined, signal?: AbortSignal): Promise<Scope> {
  const existing=baseline?.id===work.id ? registeredChapterNumbers(baseline) : [];
  const decision=await runWithAgentTrajectoryRole("workflow",()=>runWorkerAgentTool(client,client._piModel!.id,[
    {role:"system",content:"Identify exactly which complete chapters of NEW PROSE the author requires for the named work in this request. Outline counts, volume counts, chapters to preserve, source chapters for another work, reviews, exports and edits of existing prose have separate purposes. Distinguish a request to write chapters from a plan to write them later, an example or an optional suggestion. Resolve a relative writing count against the registered chapters at the start of this request. For a minimum, include the minimum required range; an upper limit alone does not require filling it. Cite the original passage. If no definite production range applies, submit an empty quote and list."},
    {role:"user",content:JSON.stringify({work:work.title,registeredChaptersAtRequestStart:existing,authorRequest})},
  ],{name:"identify_requested_chapter_prose",label:"Identify requested prose chapters",description:"Locate author-specified manuscript ranges.",
    parameters:schema,validate:r=>{
      if(Boolean(r.ranges.length)!==Boolean(r.authorQuote.trim()) || !authorRequest.includes(r.authorQuote) || r.ranges.some(([first,last])=>last<first)){
        throw Object.assign(new Error("Provide ordered chapter intervals supported by the original request."),{code:"CHAPTER_REQUIREMENT_SOURCE_INVALID"});
      }
      return r;
    }},{signal,maxTokens:2048}));
  return {workId:work.id,...decision};
}

export function assertChapterProductionScope(scope: Scope, work: WorkManifest) {
  const numbers=registeredChapterNumbers(work);
  const missing: Array<[number,number]> = [];
  for (const [first,last] of scope.ranges) {
    let next=first;
    for(const number of numbers){
      if(number<next)continue;
      if(number>last)break;
      if(number>next)missing.push([next,number-1]);
      next=number+1;
    }
    if(next<=last)missing.push([next,last]);
  }
  if(!missing.length)return;
  const details={code:"REQUEST_DELIVERY_INCOMPLETE",missing:[{operation:"write_chapters",reason:"requested_chapters_missing",
    workId:work.id,authorQuote:scope.authorQuote,required:scope.ranges,missingRanges:missing,registeredChapters:numbers}],
    instruction:"Complete the missing manuscript chapters under the original author request, or report the blocker."};
  throw Object.assign(new Error(JSON.stringify(details)),details);
}
