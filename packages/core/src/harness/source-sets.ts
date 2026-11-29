import type {WorkManifest} from './contracts.js';

/** Recovery files are registered for historical reads. Their newest stored
 * revision still represents an earlier state of the domain's working source. */
export function registeredWorkSources(work: WorkManifest) {
  const sources = work.artifacts.flatMap(artifact => {
    const revision = artifact.revisions.find(item => item.id === artifact.currentRevisionId);
    return revision ? [{workId:work.id, artifactId:artifact.id, revisionId:revision.id, path:revision.path, kind:artifact.kind}] : [];
  });
  const paths = new Set(sources.map(source => source.path));
  const film = paths.has("source/story-graph.json") && paths.has("source/authoring-state.json");
  const novel = paths.has("source/book.json");
  return sources.map(source => ({
    ...source,
    recoveryCheckpoint: (film && /^source\/snapshots\/\d+\.json$/.test(source.path)) ||
      (novel && /^source\/story\/snapshots\/\d+\//.test(source.path)),
  }));
}

/** Canonical text collections expose ready-to-use references. */
export function currentWorkSourceSets(work:WorkManifest) {
  const current = registeredWorkSources(work).filter(source => !source.recoveryCheckpoint);
  const definitions=[
    {id:'novel-manuscript',label:'All available novel chapters in reading order',match:(source:typeof current[number])=>source.kind==='chapter'},
    {id:'short-manuscript',label:'Complete short-fiction manuscript, including opening and chapters',match:(source:typeof current[number])=>source.path==='source/final/full.md'},
    {id:'script',label:'Script text',match:(source:typeof current[number])=>source.kind==='script'},
    {id:'storyboard',label:'Storyboard text',match:(source:typeof current[number])=>source.kind==='storyboard'},
    {id:'interactive-story',label:'Interactive story graph with all scenes and choices',match:(source:typeof current[number])=>source.kind==='story-graph'},
    {id:'translated-manuscript',label:'Translated chapters in reading order',match:(source:typeof current[number])=>source.kind==='translation-chapter'},
  ];
  return definitions.flatMap(definition=>{
    const members=current.filter(source=>definition.match(source)).sort((a,b)=>a.path.localeCompare(b.path,undefined,{numeric:true}));
    return members.length?[{id:definition.id,label:definition.label,sources:members.map(({workId,artifactId,revisionId})=>({workId,artifactId,revisionId}))}]:[];
  });
}
