import { Type, type Static } from "@sinclair/typebox";

const PlannedVolume = Type.Object({
  title: Type.String({minLength:1,pattern:"\\S"}),
  sections: Type.Array(Type.Object({
    firstChapter: Type.Integer({minimum:1}),
    lastChapter: Type.Integer({minimum:1}),
    heading: Type.Optional(Type.String({minLength:1,pattern:"\\S"})),
    direction: Type.String({minLength:1,pattern:"\\S",description:"A brief, readable plan for the selected chapter or span."}),
  }, {additionalProperties:false}), {minItems:1}),
}, {additionalProperties:false});

export const FoundationOutlineToolSchema = Type.Object({
  storyFrame: Type.String({minLength:1,pattern:"\\S",description:"Concise readable foundation: premise, central conflict, motives, constraints and causal resolution."}),
  volumes: Type.Array(PlannedVolume,{minItems:1,description:"All requested volumes in reading order. Cover the entire target span. Use one section per chapter for a requested chapter-by-chapter plan; broader consecutive spans are appropriate for a volume-level plan."}),
}, {additionalProperties:false});

type Volume = Static<typeof PlannedVolume>;

export function validateFoundationSpan(volumes:readonly Volume[],targetChapters:number) {
  let next=1;
  for(const volume of volumes) {
    for(const section of volume.sections) {
      if(section.firstChapter!==next || section.lastChapter<section.firstChapter || section.lastChapter>targetChapters) {
        const gap={code:'FOUNDATION_OUTLINE_RANGE_INVALID',expectedFirst:next,firstChapter:section.firstChapter,
          lastChapter:section.lastChapter,targetChapters};
        throw Object.assign(new Error(JSON.stringify(gap)),gap);
      }
      next=section.lastChapter+1;
    }
  }
  if(next<=targetChapters){
    const gap={code:'FOUNDATION_OUTLINE_INCOMPLETE',missingFrom:next,missingThrough:targetChapters};
    throw Object.assign(new Error(JSON.stringify(gap)),gap);
  }
}

export function renderFoundationVolumes(volumes:readonly Volume[],language:'zh'|'en'):string {
  return volumes.map((volume,i)=>{
    const label=language==='zh'?`第${i+1}卷`:`Volume ${i+1}`;
    const parts=[`## ${label} · ${volume.title.trim()}`];
    for(const {firstChapter,lastChapter,heading,direction} of volume.sections){
      const span=firstChapter===lastChapter?String(firstChapter):`${firstChapter}–${lastChapter}`;
      const chapters=language==='zh'?`第${span}章`:`${firstChapter===lastChapter?'Chapter':'Chapters'} ${span}`;
      parts.push(`### ${chapters}${heading?' · '+heading.trim():''}`,direction.trim());
    }
    return parts.join('\n\n');
  }).join('\n\n');
}

export const BookRulesDataToolSchema = Type.Object({
  protagonist: Type.Optional(Type.Object({
    name: Type.String(),
    personalityLock: Type.Array(Type.String()),
    behavioralConstraints: Type.Array(Type.String()),
  })),
  genreLock: Type.Optional(Type.Object({
    primary: Type.String(),
    forbidden: Type.Array(Type.String()),
  })),
  narrativePerson: Type.Optional(Type.String({ description: "Narrative person in the user's own terms." })),
  prohibitions: Type.Array(Type.String()),
  enableFullCastTracking: Type.Boolean(),
  fanficMode: Type.Optional(Type.String()),
  allowedDeviations: Type.Array(Type.String()),
});

export const FoundationDetailsToolSchema = Type.Object({
  bookRules: Type.String({ minLength: 1, description: "Readable book-rules Markdown." }),
  bookRulesData: BookRulesDataToolSchema,
  pendingHooks: Type.Array(Type.Object({
    hookId: Type.String({ minLength: 1 }),
    type: Type.String({ minLength: 1 }),
    expectedPayoff: Type.String({ minLength: 1 }),
    notes: Type.String(),
  })),
});

export const FoundationCastIndexToolSchema = Type.Object({
  roles: Type.Array(Type.Object({
    tier: Type.Union([Type.Literal("major"), Type.Literal("minor")]),
    name: Type.String({ minLength: 1 }),
  }), { minItems: 1 }),
});

export function foundationCastDocumentsToolSchema(roles:readonly {name:string}[]) {
  return Type.Object(Object.fromEntries(roles.map((role,index)=>[
    `role_${index+1}_content`,
    Type.String({minLength:1,description:`Concise Markdown card for ${role.name}: present motive, knowledge, relationship pressure and limits relevant to the opening. Submit text directly.`}),
  ])),{additionalProperties:false});
}
