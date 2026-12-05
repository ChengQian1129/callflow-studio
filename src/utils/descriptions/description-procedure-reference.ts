/** Established description study implementation; see baseline-manifest.json. */
import {wrapPreviewText} from '../previewLayout';
import {assignNotes,intersects,selectCandidateFamilies,type Box,type Candidate,type PlacementItem} from './page31-layout';
import type {Page31Scene,StudyNote} from './page31-plan';
import {descriptionInterval} from './description-margin';

export type ProcedureReference=Candidate&{id:string;lines:string[];span:{start:number;end:number};axis:number};
export type ProcedureReferenceTreatment='bridge'|'caption';

/** Caption arms use only the existing bridge's reserved span and end caps. */
export function procedureReferenceArmPath(r:ProcedureReference,z:number,treatment:ProcedureReferenceTreatment='bridge'){
 if(treatment==='bridge')return `M ${r.span.start} ${r.axis-2*z} V ${r.axis+2*z} M ${r.span.start} ${r.axis} H ${r.x} M ${r.x+r.width} ${r.axis} H ${r.span.end} M ${r.span.end} ${r.axis-2*z} V ${r.axis+2*z}`;
 const leftEnd=Math.max(r.span.start,r.x-6*z),rightStart=Math.min(r.span.end,r.x+r.width+6*z);
 const leftTurn=Math.min(2*z,leftEnd-r.span.start),rightTurn=Math.min(2*z,r.span.end-rightStart);
 return `M ${r.span.start} ${r.axis-leftTurn} Q ${r.span.start} ${r.axis} ${r.span.start+leftTurn} ${r.axis} H ${leftEnd} M ${rightStart} ${r.axis} H ${r.span.end-rightTurn} Q ${r.span.end} ${r.axis} ${r.span.end} ${r.axis-rightTurn}`;
}
const font='500 12px "Callflow Sans",sans-serif';
const scaleBox=(b:Box,z:number):Box=>({x:b.x*z,y:b.y*z,width:b.width*z,height:b.height*z});

// The title is a compact clickable entry; two capped, arrowless arms show the
// authored participant span. Reserve exactly that visible geometry, not a fake
// full-width card or an unmodelled extra line added after placement.
export function planProcedureReferences(scene:Page31Scene,notes:StudyNote[],measure:(text:string,font:string)=>number,previous:Record<string,Candidate>={}){
 const z=scene.geometry.zoom||1;
 const g={...scene.geometry,zoom:1,width:scene.geometry.width/z,height:scene.geometry.height/z,
  lanes:Object.fromEntries(Object.entries(scene.geometry.lanes).map(([id,x])=>[id,x/z])),
  rows:scene.geometry.rows.map(row=>({...row,y:row.y/z,h:row.h/z,left:row.left/z,right:row.right/z,caption:scaleBox(row.caption,1/z),content:scaleBox(row.content,1/z)}))};
 const obstacles=scene.obstacles.map(b=>scaleBox(b,1/z)),ink=scene.ink.map(b=>scaleBox(b,1/z));
 const items:PlacementItem[]=notes.map(note=>{
  const interval=descriptionInterval(note,g),end=g.lanes[note.endLane??''];
  if(!interval||!Number.isFinite(end))return {id:note.id,candidates:[],deferredReason:'anchor-unresolved'};
  const start=g.lanes[note.lane],left=Math.min(start,end),right=Math.max(start,end),span=right-left;
  if(span<60)return {id:note.id,candidates:[]};
  const widths=[Math.ceil(measure(note.title,font))+46,span-32];
  const after=g.rows.find(r=>r.id===note.after),before=g.rows.find(r=>r.id===note.before);
  const lower=after?after.content.y+after.content.height:interval.target.y+8-10;
  const upper=before?before.content.y:lower+20;
  const local=obstacles.filter(o=>o.y<upper+6&&o.y+o.height>lower-6);
  const candidates:ProcedureReference[]=[];
  for(const allocation of [...new Set(widths.map(w=>Math.min(w,span-32)))]){
   if(allocation<=46)continue;
   const lines=wrapPreviewText(note.title,allocation-46,font,measure,1000).lines;
   if(!lines.length||lines.length>2||lines.some(line=>measure(line,font)>allocation-46))continue;
   const width=Math.ceil(Math.max(...lines.map(line=>measure(line,font))))+46,height=lines.length*18+2;
   const xs=[(left+right-width)/2,left+16,right-16-width,...local.flatMap(o=>[o.x-width-8,o.x+o.width+8])];
   const ys=[(lower+upper-height)/2,lower+5-height/2,upper-5-height/2,...local.flatMap(o=>[o.y-height-5,o.y+o.height+5])];
   for(const x of [...new Set(xs)])for(const y of [...new Set(ys)])for(const offset of [0,-2,2,-4,4]){
    const box={x,y,width,height},axis=y+height/2+offset;
    // Bind the bridge's axis to the authored gap. Its label can use genuine
    // whitespace beside a message; requiring the whole label inside the gap
    // incorrectly removes readable references after native text reflows.
    if(x<left+8||x+width>right-8||axis<lower+5||axis>upper-5||axis<y+4||axis>y+height-4||obstacles.some(o=>intersects(box,o,5)))continue;
    const connections=[{x:left,y:axis,width:x-left,height:.5},{x:x+width,y:axis,width:right-x-width,height:.5},
     {x:left,y:axis-2,width:.5,height:4},{x:right-.5,y:axis-2,width:.5,height:4}];
    if(connections.some(line=>ink.some(o=>intersects(line,o,3))))continue;
    candidates.push({...box,id:note.id,lines,span:{start:left,end:right},axis,connections,side:'gap',
     choiceKey:`reference:${(x-left).toFixed(2)}:${width}:${(y-lower).toFixed(2)}:${offset}`,
     cost:Math.abs(x+width/2-(left+right)/2)*.08+Math.abs(axis-(lower+upper)/2)*.3+Math.abs(offset)*.8+(lines.length-1)*8});
   }
  }
  const selected=selectCandidateFamilies(candidates,24,previous[note.id]);
  return {id:note.id,candidates:selected.candidates,candidatesPruned:selected.pruned};
 });
 const headerHeight=scene.headerHeight===undefined?72:scene.headerHeight/z;
 const assignment=assignNotes(items,obstacles,{x:8,y:headerHeight+8,width:g.width-16,height:g.height-headerHeight-16},128,ink,previous);
 const logical=assignment.placed as Record<string,ProcedureReference>;
 const placed=Object.values(logical).map(c=>({...c,...scaleBox(c,z),axis:c.axis*z,span:{start:c.span.start*z,end:c.span.end*z},connections:c.connections!.map(b=>scaleBox(b,z))}));
 return {placed,previous:logical,missing:assignment.missing,search:assignment.search,dispositions:assignment.dispositions};
}
