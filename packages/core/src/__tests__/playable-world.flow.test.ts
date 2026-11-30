import {mkdtemp,readFile,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import JSZip from 'jszip';
import {it,expect} from 'vitest';
import {PlayStore} from '../play/play-store.js';
import {createPlayDB} from '../play/play-db-factory.js';
import {createPlayPresentation} from '../play/play-presentation.js';
import {createExportPlayableWorldTool} from '../harness/tools/playable-world-export.js';
import {captureWorkSourceState,syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {resolveOperationEvidence} from '../harness/operation-receipts.js';
import {RequestDeliveryLedger} from '../agent/request-delivery.js';
import {loadWorkManifest} from '../harness/work-store.js';

it('requires a playable receipt and reopens the exported graph, choices and scene in a separate project',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-play-package-'));
  try{
    const store=new PlayStore(root),run='main',id='map-room';
    await store.createWorld({id,title:'Map Room',premise:'At the table.',worldContract:'Keep possessions.',visualContract:'',mode:'guided',choiceCount:2,language:'en'});
    await store.ensureRun(id,run);
    const db=createPlayDB(store.runDir(id,run));
    db.upsertEntity({id:'actor_player',type:'actor',label:'Rowan',summary:'At the table',status:'',createdEventId:'evt-0',updatedEventId:'evt-0'});
    const originalGraph=db.snapshot();db.close!();
    await store.saveCurrentState(id,run,{turn:0,worldId:id,runId:run,mode:'guided'});
    const presentation=createPlayPresentation(0,'The map is open.',['Read the map','Fold the map']);
    await store.savePresentation(id,run,presentation);
    await store.appendTranscriptTurn(id,run,{role:'assistant',content:presentation.sceneText,suggestedActions:presentation.suggestedActions!,timestamp:1});
    const runPaths=[...(await captureWorkSourceState(root,id)).keys()].filter(p=>p.startsWith('source/runs/'));
    const work=await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,acceptPaths:runPaths});
    const world=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/world.json'))!;
    expect(world.currentRevisionId).toBeNull();
    const scene=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/runs/main/projections/scene.md'))!;
    const request='Export the playable version.',ledger=new RequestDeliveryLedger(request);
    ledger.initialize({reviewQuote:null,exportQuote:request,playableExportQuote:request});
    const target={workId:id,artifactId:scene.id};
    await ledger.bind(root,{steps:[{id:'export',targets:[target]}]});
    await ledger.record(root,[{operation:'export',sources:[{...target,revisionId:scene.currentRevisionId!}]}]);
    await expect(ledger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
    const tool=createExportPlayableWorldTool(root,id);
    await expect(tool.execute('conflicting-opening',{runId:run})).rejects.toMatchObject({code:'PLAY_OPENING_RECOVERY_CONFLICT'});
    expect((await loadWorkManifest(root,id)).artifacts.find(a=>a.id===world.id)!.currentRevisionId).toBeNull();
    await store.saveCurrentState(id,run,{turn:0,worldId:id,runId:run,mode:'guided',premise:'At the table.',worldContract:'Keep possessions.',visualContract:''});
    await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true,acceptPaths:['source/runs/main/state/current.json']});
    const result=await tool.execute('export',{runId:run});
    expect(result.details).toMatchObject({recoveredWorld:{artifactId:world.id,revisionId:world.revisions[0]!.id}});
    const evidence=await resolveOperationEvidence(root,result.details,[]);
    await ledger.record(root,evidence.operationReceipts);
    await ledger.validate(root);
    const file=join(store.worldDir(id),'exports','playable-main.zip'),bytes=await readFile(file);
    await tool.execute('repeat',{runId:run});
    expect(await readFile(file)).toEqual(bytes);
    const unpacked=join(root,'unpacked'),zip=await JSZip.loadAsync(bytes);
    for(const file of Object.values(zip.files)){
      const path=join(unpacked,file.name);
      await mkdir(dirname(path),{recursive:true});await writeFile(path,await file.async('nodebuffer'));
    }
    const portable=new PlayStore(unpacked);
    expect((await loadWorkManifest(unpacked,id)).artifacts.every(a=>a.currentRevisionId)).toBe(true);
    expect(await portable.readPresentation(id,run)).toEqual(presentation);
    expect(await portable.readTranscript(id,run)).toEqual(await store.readTranscript(id,run));
    expect(await portable.loadCurrentState(id,run)).toEqual(await store.loadCurrentState(id,run));
    const reopened=createPlayDB(portable.runDir(id,run));try{expect(reopened.snapshot()).toEqual(originalGraph);}finally{reopened.close!();}
    await store.savePresentation(id,run,createPlayPresentation(0,'A different view.',['Read','Fold']));
    await syncWorkSourceArtifacts({projectRoot:root,workId:id,accept:true});
    await expect(ledger.validate(root)).rejects.toMatchObject({code:'REQUEST_DELIVERY_INCOMPLETE'});
  }finally{await rm(root,{recursive:true,force:true});}
});
