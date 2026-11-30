import {createHash,randomUUID} from 'node:crypto';
import {recordExecutionEvidence} from '../harness/execution-evidence.js';
import type {AgentModelCallTrace} from './agent-trajectory.js';

type UsageFormat = 'chat' | 'responses' | 'anthropic' | 'pi';
type UsageField = 'inputIncludingCache' | 'uncachedInput' | 'cacheRead' | 'cacheWrite' | 'output';
type Usage = Partial<Record<UsageField,number>>;

/** Text transports return different usage shapes. An absent counter stays unknown. */
export class TextModelAttempt {
  readonly usage: Usage = {};
  private readonly invalid = new Set<UsageField>();
  private invalidPayload = false;
  private responseStatus?: number;
  constructor(readonly number:number, private readonly modelCallId:string) {}

  observeUsage(format:UsageFormat, raw:unknown) {
    if (raw === undefined || raw === null) return;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      this.invalidPayload = true;
      return;
    }
    const u=raw as Record<string,unknown>;
    const set=(key:UsageField,value:unknown)=>{
      if (value===undefined) return;
      if (typeof value==='number' && Number.isSafeInteger(value) && value>=0) {
        this.usage[key]=value;
        this.invalid.delete(key);
      } else {
        delete this.usage[key];
        this.invalid.add(key);
      }
    };
    if (format==='chat' || format==='responses') {
      const chat=format==='chat';
      set('inputIncludingCache',chat?u.prompt_tokens:u.input_tokens);
      set('output',chat?u.completion_tokens:u.output_tokens);
      const details=chat?u.prompt_tokens_details:u.input_tokens_details;
      if (details && typeof details==='object' && 'cached_tokens' in details) set('cacheRead',details.cached_tokens);
    } else {
      const pi=format==='pi';
      // Pi constructs an all-zero usage object even when the upstream omits usage.
      if(pi && u.input===0 && u.output===0 && u.cacheRead===0 && u.cacheWrite===0) return;
      set('uncachedInput',pi?u.input:u.input_tokens);
      set('cacheRead',pi?u.cacheRead:u.cache_read_input_tokens);
      set('cacheWrite',pi?u.cacheWrite:u.cache_creation_input_tokens);
      set('output',pi?u.output:u.output_tokens);
      const {uncachedInput,cacheRead,cacheWrite}=this.usage;
      if(uncachedInput!==undefined && cacheRead!==undefined && cacheWrite!==undefined)
        this.usage.inputIncludingCache=uncachedInput+cacheRead+cacheWrite;
      else delete this.usage.inputIncludingCache;
    }
  }

  serializedRequest(payload:unknown, kind:'http_body'|'sdk_payload'):string {
    const body=JSON.stringify(payload);
    recordExecutionEvidence('text-model-request-prepared',{modelCallId:this.modelCallId,clientAttempt:this.number,kind,
      bytes:Buffer.byteLength(body),sha256:createHash('sha256').update(body).digest('hex')});
    return body;
  }

  receivedHttpResponse(status:number) { this.responseStatus = status; }

  systemRoleRetry(httpStatus:number) {
    recordExecutionEvidence('model-request-format-retry',{modelCallId:this.modelCallId,clientAttempt:this.number,
      reason:'system_role_unsupported',httpStatus});
    this.responseStatus = undefined;
  }

  finish(status:'done'|'error', failure?:{code:string;httpStatus?:number}) {
    recordExecutionEvidence('model-attempt-completed',{modelCallId:this.modelCallId,clientAttempt:this.number,status,
      reportedUsage:{...this.usage},...(this.responseStatus!==undefined?{responseStatus:this.responseStatus}:{}),
      ...(this.invalidPayload?{invalidUsagePayload:true}:{}),...(this.invalid.size?{invalidUsageFields:[...this.invalid]}:{}),...failure});
  }
}

export class TextModelCall {
  private readonly id:string;
  private attempts=0;
  constructor(private readonly trace:AgentModelCallTrace|undefined, private readonly model:string, private readonly maxTokens:number) {
    this.id=trace?.modelCallId??randomUUID();
  }
  start() {
    this.attempts++;
    if(this.attempts===1) recordExecutionEvidence('model-call-started',{
      modelCallId:this.id,trace:this.trace,model:this.model,maxTokens:this.maxTokens,modality:'text',transport:'text-completion',
    });
    recordExecutionEvidence('model-attempt-started',{modelCallId:this.id,clientAttempt:this.attempts});
    return new TextModelAttempt(this.attempts,this.id);
  }
  finish(status:'done'|'error',failure?:{code:string;httpStatus?:number}) {
    if(this.attempts)recordExecutionEvidence('model-call-completed',{modelCallId:this.id,status,attempts:this.attempts,
      response:{stopReason:status==='done'?'stop':'error'},...failure});
  }
}
