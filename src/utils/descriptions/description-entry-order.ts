/** Established description study implementation; see baseline-manifest.json. */
import {resolveBinding} from './description-binding';
import type {MixedDescription} from './scene';
import type {NodeReadingCallout} from './description-node-reading-plan';
import type {ProcedureReference} from './description-procedure-reference';
import type {RelationshipGap} from './description-relations-plan';

export type DescriptionEntry=
 | {kind:'node';key:string;value:NodeReadingCallout}
 | {kind:'reference';key:string;value:ProcedureReference}
 | {kind:'gap';key:string;value:RelationshipGap};
type Placements={callouts:NodeReadingCallout[];references:ProcedureReference[];gaps:RelationshipGap[]};

/** DOM reading order follows authored time across point-entry families.
 * Rendering geometry and exact-binding groups are consumed, never replanned.
 * At the same interval, read left to right; retain a stable identity tie-break.
 */
export function orderDescriptionEntries(placed:Placements,notes:readonly MixedDescription[],steps:readonly string[]):DescriptionEntry[]{
 const byId=new Map(notes.map(note=>[note.id,note]));
 const entries:DescriptionEntry[]=[
  ...placed.callouts.map(value=>({kind:'node' as const,key:`node:${value.id}`,value})),
  ...placed.references.map(value=>({kind:'reference' as const,key:`reference:${value.id}`,value})),
  ...placed.gaps.map(value=>({kind:'gap' as const,key:`gap:${value.key}`,value})),
 ];
 const position=(entry:DescriptionEntry)=>{
  const id=entry.kind==='gap'?entry.value.ids[0]:entry.value.id,note=byId.get(id);
  return note?resolveBinding(note.binding,steps)?.position??Infinity:Infinity;
 };
 return entries.sort((a,b)=>position(a)-position(b)
  ||a.value.x+a.value.width/2-b.value.x-b.value.width/2||a.key.localeCompare(b.key));
}
