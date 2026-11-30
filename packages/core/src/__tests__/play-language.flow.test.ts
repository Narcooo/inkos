import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {createPlayStartTool} from '../agent/agent-tools.js';
import {executeExplicitCapabilityTool} from '../harness/explicit-action.js';
import {createExportPlayableWorldTool} from '../harness/tools/playable-world-export.js';
import {PlayStore} from '../play/play-store.js';
import {PlayRunner} from '../play/play-runner.js';
import {seedPlayGraph} from '../play/play-reducer.js';
import {PlayMutationSchema} from '../models/play.js';
import {loadWorkManifest,createWorkManifest,saveWorkManifest} from '../harness/work-store.js';
import {syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {createBuiltInWorkProfileRegistry} from '../harness/builtin-profiles.js';

it('persists the requested world language over the project default and uses it on later turns',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-play-language-'));
  try{
    const pipeline={runWithAgentContext:async(_options:unknown,fn:()=>unknown)=>fn(),createAgentContext:()=>({})};
    const empty={entities:{upsert:[]},edges:{upsert:[],expire:[]},stateSlots:{upsert:[]},evidence:{transitions:[]},blocked:false,blockedReason:'',notes:[]};
    const seed=PlayMutationSchema.parse({...empty,turn:0,eventId:'evt-0',actionKind:'look',summary:'Opening',entities:{upsert:[
      {id:'actor_player',type:'actor',label:'Player',summary:'An adult visitor',createdEventId:'evt-0',updatedEventId:'evt-0'},
      {id:'room',type:'location',label:'Room',summary:'A quiet room',createdEventId:'evt-0',updatedEventId:'evt-0'},
    ]}});
    await createPlayStartTool(pipeline as never,root,'english','open',{language:'zh',runnerFactory:({db})=>({seedOpening:async()=>{seedPlayGraph({db,mutation:seed});return{mutation:seed};}})}).execute('start',{title:'A quiet room',language:'en',initialScene:'A window is open.'});
    const store=new PlayStore(root);
    expect((await store.loadWorld('english'))?.language).toBe('en');
    expect((await loadWorkManifest(root,'english')).language).toBe('en');
    let receivedLanguage:string|undefined;
    const contextHistory=(await store.readTranscript('english','main')).map(({role,content})=>({role,content}));
    const runner=new PlayRunner({projectRoot:root,worldId:'english',runId:'main',store,agents:{openingState:{extract:async()=>seed},turn:{run:async input=>{
      receivedLanguage=input.language;
      expect(contextHistory).not.toHaveLength(0);
      expect(input.context).toContain(JSON.stringify(contextHistory));
      return{action:{actionKind:'wait',intent:'Wait',manner:'',risk:'',ambiguity:'',secondaryActions:[]},mutation:PlayMutationSchema.parse({...empty,turn:1,eventId:'evt-1',actionKind:'wait',summary:'The breeze passes.'}),sceneText:'A breeze passes through the window.',suggestedActions:[]};
    }}}});
    try{await runner.step('Wait.');}finally{runner.close();}
    expect(receivedLanguage).toBe('en');
    expect((await store.loadCurrentState('english','main'))?.turn).toBe(1);
    await mkdir(join(root,'.inkos/profiles'),{recursive:true});
    const profile={...createBuiltInWorkProfileRegistry().require('interactive-world'),id:'composed-world',capabilityIds:['workspace','interactive-world','longform']};
    await writeFile(join(root,'.inkos/profiles/composed-world.json'),JSON.stringify(profile));
    await saveWorkManifest(root,createWorkManifest({id:'composed',title:'Established title',profileId:profile.id,language:'en',metadata:{intent:'Preserve the saved brief'},lineage:[{relation:'derived-from',sourceWorkId:'reference'}]}));
    await mkdir(join(root,'works/composed/source'),{recursive:true});
    const before=await syncWorkSourceArtifacts({projectRoot:root,workId:'composed',accept:true,writes:[{relativePath:'works/composed/source/brief.md',content:'The established creation request.'}]});
    await store.createWorld({id:'composed',title:before.title,language:'en',mode:'open',premise:'A gallery',worldContract:'',visualContract:''});
    const after=await loadWorkManifest(root,'composed');
    expect(after).toMatchObject({title:before.title,profileId:before.profileId,language:before.language,createdAt:before.createdAt,metadata:before.metadata,lineage:before.lineage});
    expect(after.artifacts.find(artifact=>artifact.id===before.artifacts[0].id)).toEqual(before.artifacts[0]);
  }finally{await rm(root,{recursive:true,force:true});}
});

it('can retry an unbound guided opening, export its exact world, and reenter with one transcript entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inkos-opening-retry-'));
  const store = new PlayStore(root);
  const pipeline = {runWithAgentContext: async (_: unknown, action: () => unknown) => action(), createAgentContext: () => ({})};
  const params = {title:'Rehearsal', language:'en' as const, initialScene:'The stage door is open.', choiceCount:2,
    suggestedActions:['Ask the director','Find the understudy']};
  let seedCalls = 0;
  try {
    const start = createPlayStartTool(pipeline as never,root,'rehearsal','guided',{runnerFactory:({db})=>({seedOpening:async()=>{
      if (++seedCalls === 1) throw Object.assign(new Error('Opening service failed'),{code:'MODEL_EMPTY_RESPONSE'});
      const mutation = PlayMutationSchema.parse({turn:0,eventId:'opening',actionKind:'look',summary:'A rehearsal begins.',
        entities:{upsert:[
          {id:'actor_player',type:'actor',label:'Assistant',summary:'Backstage',createdEventId:'opening',updatedEventId:'opening'},
          {id:'stage',type:'location',label:'Stage',summary:'A rehearsal hall',createdEventId:'opening',updatedEventId:'opening'},
        ]},edges:{upsert:[],expire:[]},stateSlots:{upsert:[]},evidence:{transitions:[]},blocked:false,blockedReason:'',notes:[]});
      seedPlayGraph({db,mutation});return {mutation};
    }})});
    const execute = (parameters: typeof params) => executeExplicitCapabilityTool({projectRoot:root,
      authorRequest:'Start a guided rehearsal with two choices.',binding:{profileId:'interactive-world',capabilityId:'interactive-world',actionId:start.name,risk:'recoverable-write'},tool:start,parameters});
    await expect(execute({...params,suggestedActions:[]})).rejects.toMatchObject({code:'PLAY_CHOICE_COUNT_MISMATCH'});
    expect(await store.loadWorld('rehearsal')).toBeNull();
    await expect(execute(params)).rejects.toMatchObject({code:'MODEL_EMPTY_RESPONSE'});
    expect(await store.hasPlayableOpening('rehearsal','main')).toBe(false);
    await syncWorkSourceArtifacts({projectRoot:root,workId:'rehearsal',accept:false,writes:[
      {relativePath:'works/rehearsal/source/notes.md',content:'An unrelated draft'},
    ]});
    await execute(params);
    expect(await store.hasPlayableOpening('rehearsal','main')).toBe(true);
    const first = await loadWorkManifest(root,'rehearsal');
    const recorded = await store.readPresentation('rehearsal','main');
    const resume = await execute({...params,initialScene:'A different opening.',suggestedActions:[]});
    expect(resume.data).toMatchObject({sceneText:recorded!.sceneText,suggestedActions:params.suggestedActions});
    expect(await store.readTranscript('rehearsal','main')).toHaveLength(1);
    expect(seedCalls).toBe(2);
    expect((await loadWorkManifest(root,'rehearsal')).artifacts).toEqual(first.artifacts);
    expect(first.artifacts.find(a=>a.revisions.some(r=>r.path==='source/notes.md'))!.currentRevisionId).toBeNull();
    const exported=await createExportPlayableWorldTool(root,'rehearsal').execute('export',{runId:'main'});
    const world=first.artifacts.find(a=>a.revisions.some(r=>r.path==='source/world.json'))!;
    expect(exported.details).toMatchObject({turn:0,includedSources:expect.arrayContaining([expect.objectContaining({artifactId:world.id,revisionId:world.currentRevisionId})])});
  } finally {await rm(root,{recursive:true,force:true});}
});
