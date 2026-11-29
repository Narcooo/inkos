import {RetainedLineOperationSchema} from './author-edit-scope.js';
import { Type, type TSchema } from "@sinclair/typebox";

export function shortOutlineToolSchema(chapterCount:number,title?:string) {
  return Type.Object({
    storyTitle:title?.trim()?Type.Literal(title.trim()):Type.String({minLength:1}),
    planMarkdown:Type.String({minLength:1,description:"Shared premise, protagonist and central conflict. Do not repeat the chapter plans here."}),
    ...Object.fromEntries(Array.from({length:chapterCount},(_,index)=>[`chapter_${index+1}_plan`,Type.String({minLength:1,description:`Chapter ${index+1}: a concise complete scene plan, about 150–250 Chinese characters or 80–120 English words. State the action, conflict, causal evidence, payoff and transition; keep later chapters' events in their own plans.`})])),
  },{additionalProperties:false});
}

export const ShortDraftBatchToolSchema = Type.Object({
  storyTitle: Type.String({ minLength: 1 }),
  openingHook: Type.Optional(Type.String()),
  chapters: Type.Array(Type.Object({
    number: Type.Integer({ minimum: 1 }),
    title: Type.String({ minLength: 1, description: "Chapter title only; do not include a chapter number or heading prefix." }),
    content: Type.String({ minLength: 1 }),
  })),
});

export const ShortDraftChapterToolSchema = Type.Object({
  storyTitle: Type.String({ minLength: 1 }),
  number: Type.Integer({ minimum: 1 }),
  title: Type.String({ minLength: 1, description: "Chapter title without a number or heading prefix." }),
  content: Type.String({ minLength: 1, description: "Complete prose of the requested chapter." }),
}, { additionalProperties: false });

export const ShortRevisionChapterToolSchema = Type.Object({
  title: ShortDraftChapterToolSchema.properties.title,
  content: ShortDraftChapterToolSchema.properties.content,
}, { additionalProperties: false });

/** Long chapter prose is submitted once as flat strings, never nested JSON strings. */
export function shortDraftBatchToolSchema(chapterNumbers: readonly number[], title?:string) {
  return Type.Object({
    storyTitle: title?.trim()?Type.Literal(title.trim()):Type.String({ minLength: 1 }),
    ...Object.fromEntries(chapterNumbers.flatMap(number => [
      [`chapter_${number}_title`, Type.String({ minLength: 1, description: `Chapter ${number} title, without numbering.` })],
      [`chapter_${number}_content`, Type.String({ minLength: 1, description: `Complete chapter ${number} prose. Submit the text directly, not a JSON document.` })],
    ])),
  }, { additionalProperties: false });
}

export const ShortPackageToolSchema = Type.Object({
  title: Type.String({ minLength: 1 }),
  intro: Type.String({ minLength: 1 }),
  sellingPoints: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  coverPrompt: Type.String({ minLength: 1 }),
});

export const ShortRevisionPlanSchema = Type.Object({
  storyTitle: Type.Optional(Type.String({minLength:1,description:'Revised book title grounded in the current manuscript, only when explicitly authorized by the author. Omit to preserve it.'})),
  retainedOperations:Type.Optional(Type.Array(Type.Object({chapter:Type.Integer({minimum:1}),receipt:RetainedLineOperationSchema},{additionalProperties:false}))),
  passageOutcomes:Type.Optional(Type.Record(Type.String(),Type.String({minLength:1}))),
  revisionBrief: Type.String({minLength:1,description:"Resolve shared facts and event order once for the selected revision. State the chosen corrections that all affected chapters must follow, rather than repeating unresolved alternatives. Preserve author constraints and facts outside the requested change."}),
  outlineMarkdown: Type.Optional(Type.String({minLength:1,description:"Update the complete outline when it contradicts the chosen, authorized corrections. Omit when it remains valid, including local prose edits. Preserve unrelated events and structure."})),
  openingInstruction: Type.Optional(Type.String({minLength:1})),
  openingHook: Type.Optional(Type.String({description:"The complete authorized opening. For a local correction, preserve surrounding wording and change only the affected passage; ground any handling of objects in the finished chapters."})),
  chapters: Type.Array(Type.Object({
    number:Type.Integer({minimum:1}),
    sourceNumber:Type.Optional(Type.Integer({minimum:0})),
    bodyLines:Type.Optional(Type.Array(Type.Integer({minimum:1}),{minItems:1,uniqueItems:true})),
    instruction:Type.Optional(Type.String({minLength:1})),
  })),
});

const RevisionDecisionSchema = Type.Union([Type.Literal('keep'),Type.Literal('edit')], {
  description:'Keep the selected prose or edit it. Give the separate instruction only for an edit.',
});

export function shortRevisionPlanSubmissionSchema(
  chapterNumbers: readonly number[],
  sourceChapterCount: number,
  parts: { storyTitle: boolean; opening: boolean; outline: boolean },
  explicitChapterSelection: boolean,
  reviewedSources: readonly string[] = [],
  fixedLayoutLines?: ReadonlyMap<number,number>,
) {
  return Type.Object({
    ...(parts.storyTitle ? {storyTitle: ShortRevisionPlanSchema.properties.storyTitle} : {}),
    ...(reviewedSources.length && !fixedLayoutLines ? {passageOutcomes:Type.Object(Object.fromEntries(reviewedSources.map(id=>[id,
      Type.String({minLength:1,description:"State the concrete fact the reader will find here after your actual chapter edits, or the existing fact that stays true."})])),{additionalProperties:false})} : {}),
    revisionBrief: ShortRevisionPlanSchema.properties.revisionBrief,
    ...(parts.outline ? {outlineMarkdown: ShortRevisionPlanSchema.properties.outlineMarkdown} : {}),
    ...(parts.opening ? {
      openingDecision: Type.Optional(RevisionDecisionSchema),
      openingInstruction: Type.Optional(Type.String({minLength:1,description:'Describe how the existing opening must change to fit the revised manuscript. Give this only for edit.'})),
    } : {}),
    ...Object.fromEntries(chapterNumbers.flatMap<[string,TSchema]>(number => {
      if(fixedLayoutLines){
        const keep=Type.Object({action:Type.Literal('keep'),fact:Type.String({minLength:1,
          description:'The fact or scene that remains as written.'})},{additionalProperties:false});
        const edit=Type.Object({action:Type.Literal('edit'),instruction:Type.String({minLength:1,
          description:'The concrete correction to execute in these passages.'}),
          lines:Type.Array(Type.Integer({minimum:2,maximum:fixedLayoutLines.get(number)!}),{minItems:1,uniqueItems:true,
          description:'Line numbers from this numbered source. The chapter title is line 1; select only existing prose lines.'})},{additionalProperties:false});
        return [[`chapter_${number}_action`,Type.Union([keep,edit])]];
      }
      const decision = explicitChapterSelection ? RevisionDecisionSchema : Type.Optional(RevisionDecisionSchema);
      return [
        [`chapter_${number}_sourceNumber`,Type.Optional(Type.Integer({minimum:0,maximum:sourceChapterCount,description:`Original chapter to place in final slot ${number}. Omit to retain this slot. Use 0 with a writing instruction for a new scene. A source mapping alone copies its prose unchanged.`}))],
        [`chapter_${number}_decision`, decision],
        [`chapter_${number}_instruction`,Type.Optional(Type.String({minLength:1,pattern:'^[\\s\\S]*\\S[\\s\\S]*$',description:'Describe the actual change when this slot is marked edit. Omit for a kept chapter.'}))],
      ];
    })),
  }, {additionalProperties:false});
}

export { SourcedReviewToolSchema as ShortReviewToolSchema } from "./review-tool.js";
