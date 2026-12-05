/** Established description study implementation; see baseline-manifest.json. */
import type {Page31Scene} from './page31-plan';
import {connectionBoxes,type Box,type Candidate} from './page31-layout';
import {groupExactBindings} from './description-binding';
import {descriptionEntryWidth,planRelationshipRanges,planRelationshipGap,planRelationshipTitles,relationshipRailBox,relationshipRangeBoundaries,type RelationshipGap} from './description-relations-plan';
import {planComposition} from './composition-layout';
import {planProcedureReferences} from './description-procedure-reference';
import {planNodeReading} from './description-node-reading-plan';
import type {MixedDescription} from './scene';
import {descriptionGapMark} from './description-gap-mark';

export const gapReservations=(gap:RelationshipGap,z:number):Box[]=>[gap,...gap.route.connections,descriptionGapMark(gap,z).box];

/** Use the same subpixel precision for layout and its scene identity. Scroll
 * measurement can add ~0.0001px noise; hashing it away while solving the raw
 * coordinates makes an unchanged border alternate across a collision test.
 * This copies only the description planner's input; native geometry is intact.
 */
export function stableMeasuredScene(scene:Page31Scene):Page31Scene{
 const round=(n:number)=>Math.round(n*1000)/1000;
 const box=(b:Box):Box=>({x:round(b.x),y:round(b.y),width:round(b.width),height:round(b.height)});
 const g=scene.geometry;
 return {...scene,geometry:{...g,width:round(g.width),height:round(g.height),
  lanes:Object.fromEntries(Object.entries(g.lanes).map(([name,x])=>[name,round(x)])),
  rows:g.rows.map(r=>({...r,y:round(r.y),h:round(r.h),left:round(r.left),right:round(r.right),caption:box(r.caption),content:box(r.content),
    groupHeaderTop:r.groupHeaderTop===undefined?undefined:round(r.groupHeaderTop)}))},
  obstacles:scene.obstacles.map(box),ink:scene.ink.map(box),
  arrowY:Object.fromEntries(Object.entries(scene.arrowY).map(([id,y])=>[id,round(y)])),
  headerHeight:scene.headerHeight===undefined?undefined:round(scene.headerHeight)};
}

/** One measured scene for every description type; native geometry is read only. */
export function planMixedDescriptions(scene:Page31Scene,notes:MixedDescription[],measure:(text:string,font:string)=>number,previous:Record<string,Candidate>={},compactEntries=false){
 const g=scene.geometry,z=g.zoom||1,ids=g.rows.map(row=>row.id);
 const authoredRanges=new Set(notes.filter(n=>n.presentation==='range'&&n.origin==='authored').map(n=>n.id));
 // Title clearance must be evaluated after the final member/source extent.
 // An interim frame can otherwise discard a valid original range prematurely.
 const ranges=planRelationshipRanges(scene,notes.filter(n=>n.presentation==='range'),measure,false);
 // Exact authored ranges reuse the original member-midpoint extent. Caption
 // capacity must not change which part of the flow their paper covers.
 // Historical source artwork retains its original content/header extent.
 ranges.ranges=ranges.ranges.map(range=>{
  const note=notes.find(n=>n.id===range.id)!;
  const right=Math.min(g.width-14,Math.max(...g.rows.slice(range.first,range.last+1).map(r=>r.content.x+r.content.width))+14*z);
  const memberFrame={...range,width:right-range.x};
  if(note.origin==='source'&&note.binding.kind==='range'){
   const scope=planComposition(scene,measure,{}, {notes:[],targets:[...note.binding.targets],scopeTitle:note.title}).layout.scope;
   if(scope){
    return {...range,width:scope.x+scope.width-range.x,y:scope.y,height:scope.height,title:{...range.title,y:scope.y-10}};
   }
  }
  return memberFrame;
 });
 // Refit titles after the actual source/member extent is known.
 const titled=planRelationshipTitles(scene,compactEntries?ranges.ranges.map(range=>({...range,title:{...range.title,naturalWidth:descriptionEntryWidth,previewWidth:descriptionEntryWidth}})):ranges.ranges,true,authoredRanges,compactEntries);
 ranges.ranges=titled.ranges;ranges.missing.push(...titled.missing);
 const titles:Box[]=ranges.ranges.filter(r=>!r.titleHidden).map(r=>r.title);
 const boundarySets=ranges.ranges.map(r=>relationshipRangeBoundaries(r,ranges.ranges));
 const boundaries=boundarySets.flat(),frameEdges=boundarySets.flatMap(edges=>edges.slice(0,3)),rails=ranges.ranges.map(relationshipRailBox);
 const reserved:Box[]=[...boundaries,...titles,...rails];
 const withReservations=():Page31Scene=>({...scene,obstacles:[...scene.obstacles,...reserved],ink:[...scene.ink,...reserved]});
 const referenceNotes=notes.filter(n=>n.presentation==='reference'&&n.sourceNote).map(n=>n.sourceNote!);
 const references=planProcedureReferences(withReservations(),referenceNotes,measure,previous);
 reserved.push(...references.placed.flatMap(c=>[c,...connectionBoxes(c)]));
 const gaps:RelationshipGap[]=[],missing=[...ranges.missing,...references.missing],fallbackNotes:MixedDescription[]=[],fallbacks:string[]=[];
 const groups=groupExactBindings(notes.filter(n=>n.presentation==='gap'),ids,n=>n.binding);
 for(const group of groups){
  const gap=planRelationshipGap(withReservations(),group,measure);
  if(gap){gaps.push(gap);reserved.push(...gapReservations(gap,z));}
  else if(group.length===1&&group[0].sourceNote?.kind==='note'){
   // A source node note may borrow compact gap presentation only while it has
   // clear space. Preserve its original participant and interval on fallback.
   fallbackNotes.push(group[0]);fallbacks.push(group[0].id);
  }else missing.push(...group.map(n=>n.id));
 }
 const nodeNotes=[...notes.filter(n=>n.presentation==='node'&&n.sourceNote),...fallbackNotes].map(n=>n.sourceNote!);
 const callouts=planNodeReading(g,nodeNotes,[...scene.obstacles,...reserved],[...scene.ink,...reserved],measure,previous,{boundaries,frameEdges,headerHeight:scene.headerHeight});
 missing.push(...callouts.missing);
 return {ranges,gaps,references:references.placed,callouts:callouts.placed,missing:[...new Set(missing)],fallbacks,boundaries,
  previous:{...references.previous,...callouts.previous}};
}

/** Reuse only a fully identical measured composition, including every text
 * measurement used to solve it. Changed inputs still use the normal planner;
 * prior candidates are preferences, never permission to bypass collisions.
 * Keep this bounded and instance-local; nothing is saved in the Case.
 */
export function createMixedDescriptionPlanner(compactEntries=false){
 type Measurement={text:string;font:string;width:number};
 type Remembered={plan:ReturnType<typeof planMixedDescriptions>;measurements:Measurement[]};
 const history=new Map<string,Remembered>();
 let previous:Record<string,Candidate>={};
 return (scene:Page31Scene,notes:MixedDescription[],measure:(text:string,font:string)=>number)=>{
  const measurements=new Map<string,Measurement>();
  const measuredText=(text:string,font:string)=>{
   const key=JSON.stringify([text,font]),known=measurements.get(key);if(known)return known.width;
   const width=measure(text,font);measurements.set(key,{text,font,width});return width;
  };
  const fonts=['400 12px "Callflow Sans",sans-serif','500 12px "Callflow Sans",sans-serif','500 11px "Callflow Sans",sans-serif'];
  const content=notes.map(n=>[n.id,n.title,n.presentation,n.origin,n.binding,n.sourceNote&&[n.sourceNote.title,n.sourceNote.lane,n.sourceNote.after,n.sourceNote.before],
   fonts.map(font=>measuredText(n.title,font)),n.sourceNote?measuredText(n.sourceNote.lane,fonts[2]):null]);
  const measured=stableMeasuredScene(scene);
  const key=JSON.stringify([measured.geometry,measured.obstacles,measured.ink,measured.arrowY,measured.headerHeight,content,notes]);
  const known=history.get(key);
  if(known&&known.measurements.every(m=>measuredText(m.text,m.font)===m.width)){
   previous=known.plan.previous;history.delete(key);history.set(key,known);
   return structuredClone(known.plan);
  }
  const plan=planMixedDescriptions(measured,notes,measuredText,known?.plan.previous??previous,compactEntries);
  const remembered={plan:structuredClone(plan),measurements:[...measurements.values()]};
  previous=remembered.plan.previous;history.delete(key);history.set(key,remembered);
  if(history.size>12)history.delete(history.keys().next().value!);
  return plan;
 };
}
