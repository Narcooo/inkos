import {createHash} from 'node:crypto';

/** The path and digest of the bytes handed to the export writer. */
export function exportOutput(path:string, bytes:string | Uint8Array) {
  return {path, checksum:'sha256:'+createHash('sha256').update(bytes).digest('hex')};
}
