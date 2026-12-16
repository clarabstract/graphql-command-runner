import { encodeId, newId } from '../../src/ids.ts';

/** A new ID in its wire form, as a token or a client carries it. */
export function newWireId(): string {
  return encodeId(newId())!;
}
