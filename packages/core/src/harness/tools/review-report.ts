import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {syncWorkSourceArtifacts} from "../source-sync.js";

export async function persistArtifactReview(root:string, workId:string, report:Record<string,unknown>) {
  const path = `source/reviews/${randomUUID()}.json`;
  await syncWorkSourceArtifacts({projectRoot:root,workId,accept:true,writes:[{
    relativePath:join("works",workId,path),content:JSON.stringify(report,null,2),
  }]});
  return path;
}
