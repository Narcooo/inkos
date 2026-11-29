import {Type} from '@sinclair/typebox';
import type {AgentTool} from '@mariozechner/pi-agent-core';
import {createHash} from 'node:crypto';
import {posix} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {safeChildPath} from '../../utils/path-safety.js';
import JSZip from 'jszip';
import {loadWorkManifest,workDirectory} from '../work-store.js';
import {readArtifactRevision} from '../artifact-reader.js';
import {syncWorkSourceArtifacts} from '../source-sync.js';
import {WorkManifestSchema,WorkResourceIdSchema,type ArtifactManifest} from '../contracts.js';
import {PlayPresentationSchema,legacyPresentation} from '../../play/play-presentation.js';
import {PlayStore, PlayWorldSchema} from '../../play/play-store.js';
import {PlayCurrentStateSchema,PlayEventSchema} from '../../models/play.js';

const Parameters = Type.Object({runId:Type.String({minLength:1,description:'Exact saved run, normally main.'})},{additionalProperties:false});
const zipOptions={date:new Date(1980,0,1),createFolders:false,unixPermissions:0o644};
const incomplete=(path:string)=>Object.assign(new Error(`No coherent playable run at ${path}.`),{code:'PLAYABLE_RUN_INCOMPLETE',path});

/** A portable Work opens in a configured Studio project and retains immutable source snapshots after the next move. */
export function createExportPlayableWorldTool(projectRoot:string, workId:string):AgentTool<typeof Parameters> & {artifactsCommitted:true} {
  return {name:'export_playable_world',label:'Export playable world',parameters:Parameters,artifactsCommitted:true,
    description:'Export the current interactive-world run as a downloadable InkOS Work ZIP. Includes its database, state, transcript, scene, choices and registered run assets. Extract into an empty InkOS project with a configured model and continue playing from the saved turn. Use export_work for a text-only scene.',
    async execute(_id,{runId}){
      const prefix='source/runs/'+WorkResourceIdSchema.parse(runId)+'/';
      let work=await loadWorkManifest(projectRoot,workId);
      const definition=work.artifacts.find(a=>a.revisions.some(r=>r.path==='source/world.json'));
      let recoveredWorld: {artifactId:string; revisionId:string} | undefined;
      if (definition && !definition.currentRevisionId) {
        const store = new PlayStore(projectRoot);
        const [world,state,presentation] = await Promise.all([
          store.loadWorld(workId),store.loadCurrentState(workId,runId),store.readPresentation(workId,runId),
        ]);
        if (!world || !state || !presentation || world.id!==workId || state.turn!==presentation.turn) throw incomplete('source/world.json');
        await store.registerPlayedWorld(world,runId,state,presentation);
        work=await loadWorkManifest(projectRoot,workId);
        const restored=work.artifacts.find(a=>a.id===definition.id)!;
        recoveredWorld={artifactId:restored.id,revisionId:restored.currentRevisionId!};
      }
      const zip=new JSZip(),artifacts:ArtifactManifest[]=[],sources=[];
      const files=new Map<string,Buffer>();
      for(const artifact of [...work.artifacts].sort((a,b)=>a.id.localeCompare(b.id,'en'))){
        const revision=artifact.revisions.find(r=>r.id===artifact.currentRevisionId);
        if(!revision || !(revision.path==='source/world.json'||revision.path.startsWith(prefix)))continue;
        const {bytes}=await readArtifactRevision({projectRoot,workId,artifactId:artifact.id,revisionId:revision.id});
        const path=revision.path;
        if(path!==posix.normalize(path)||path.includes('\\')||files.has(path))throw Object.assign(new Error('Run contains colliding or noncanonical source paths.'),{code:'WORK_PACKAGE_ENTRY_CONFLICT',path});
        files.set(path,bytes);
        const snapshotPath=`revisions/${artifact.id}/${revision.id}${posix.extname(path)}`;
        const entry=`works/${workId}/${path}`;
        zip.file(entry,bytes,zipOptions);
        zip.file(`works/${workId}/${snapshotPath}`,bytes,zipOptions);
        artifacts.push({...artifact,revisions:[{...revision,parentRevisionId:null,snapshotPath}]});
        sources.push({artifactId:artifact.id,revisionId:revision.id,path,entry,checksum:revision.checksum,byteLength:bytes.length});
      }
      const requireFile=(path:string)=>{const file=files.get(path);if(!file)throw incomplete(path);return file;};
      const world=PlayWorldSchema.parse(JSON.parse(requireFile('source/world.json').toString('utf8')));
      if(world.id!==workId)throw incomplete('source/world.json');
      requireFile(prefix+'play.db');
      const transcript=requireFile(prefix+'transcript.jsonl').toString('utf8');
      const state=PlayCurrentStateSchema.parse(JSON.parse(requireFile(prefix+'state/current.json').toString('utf8')));
      const savedPresentation=files.get(prefix+'presentation.json');
      const presentation=savedPresentation ? PlayPresentationSchema.parse(JSON.parse(savedPresentation.toString('utf8'))) :
        legacyPresentation(state.turn,requireFile(prefix+'projections/scene.md').toString('utf8').trim(),transcript);
      if(presentation.turn!==state.turn || (world.mode==='guided' && presentation.suggestedActions===null))throw incomplete(prefix+'presentation.json');
      const eventsFile=files.get(prefix+'events.jsonl');
      const events=eventsFile?.length ? eventsFile.toString('utf8').trimEnd().split('\n').map(line=>PlayEventSchema.parse(JSON.parse(line))) : [];
      if(events.length!==state.turn || (events.at(-1)?.id??null)!==state.lastEventId)throw incomplete(prefix+'events.jsonl');

      // Immutable mode reads only the registered database file. A WAL on the
      // producing host cannot make an incomplete portable snapshot look valid.
      const graphArtifact=work.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId && r.path===prefix+'play.db'))!;
      const graphRevision=graphArtifact.revisions.find(r=>r.id===graphArtifact.currentRevisionId)!;
      const graphFile=safeChildPath(workDirectory(projectRoot,workId),graphRevision.snapshotPath??graphRevision.path);
      try {
        using db=new DatabaseSync(pathToFileURL(graphFile).href+'?immutable=1',{readOnly:true});
        const turns=db.prepare('SELECT id, turn FROM events ORDER BY turn').all();
        if(!db.prepare("SELECT id FROM entities WHERE id='actor_player'").get() || turns.length!==events.length ||
          turns.some((row,i)=>row.id!==events[i]!.id || row.turn!==events[i]!.turn))throw incomplete(prefix+'play.db');
      } catch(cause) {
        throw Object.assign(new Error('The saved world graph cannot reproduce the registered event timeline.',{cause}),{code:'PLAYABLE_GRAPH_INCONSISTENT'});
      }
      const portable=WorkManifestSchema.parse({...work,artifacts,updatedAt:artifacts.map(a=>a.revisions[0]!.createdAt).sort().at(-1)!});
      zip.file(`works/${workId}/work.json`,JSON.stringify(portable,null,2)+'\n',zipOptions);
      const manifestEntry='inkos-package.json';
      zip.file(manifestEntry,JSON.stringify({version:1,format:'inkos-playable-world',workId,runId,turn:state.turn,sources},null,2)+'\n',zipOptions);
      zip.file('README.txt','Extract the works folder into a separate InkOS project. Open the Work in Studio to continue this run using that project\'s configured model.\n',zipOptions);
      const bytes=await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE',compressionOptions:{level:6},platform:'UNIX'});
      const path=`source/exports/playable-${runId}.zip`;
      await syncWorkSourceArtifacts({projectRoot,workId,accept:true,acceptPaths:[path],writes:[{relativePath:`works/${workId}/${path}`,content:bytes}]});
      return {content:[{type:'text',text:`Exported playable InkOS Work: ${work.title}, run ${runId}, turn ${state.turn}. ZIP: works/${workId}/${path}`}],
        details:{kind:'work_package_exported',format:'inkos-playable-world',workId,runId,turn:state.turn,...(recoveredWorld?{recoveredWorld}:{}),path,manifestEntry,includedSources:sources,exportSourcePaths:sources.map(s=>s.path),checksum:'sha256:'+createHash('sha256').update(bytes).digest('hex'),byteLength:bytes.length}};
    }};
}
