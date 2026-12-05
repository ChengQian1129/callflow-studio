/** Established description study implementation; see baseline-manifest.json. */
import {wrapPreviewText,type PreviewTextMeasure} from '../previewLayout';
import type {MeasuredGeometry} from './scene';
import {assignNotes,intersects,selectCandidateFamilies,type Box,type Candidate} from './page31-layout';
import {descriptionInterval} from './description-margin';
import {routeCallout,type Point} from './description-callout-routing';
import {calloutShapeCost,calloutLaneCost,calloutAssignmentQuality} from './description-callout-quality';
import {fitDescriptionTopics} from '../descriptionEntryTopics';
export {calloutPath} from './description-callout-routing';

type Note={id:string;title:string;lane:string;after:string|null;before:string|null;topicTitles?:string[];hideOwnerHeading?:boolean};
export type Callout=Body&{points:Point[];port:string;bodyChoice:string;crowding:number};
export type CalloutContext={boundaries?:Box[];headerHeight?:number};
const titleFont='400 12px "Callflow Sans",sans-serif',ownerFont='500 11px "Callflow Sans",sans-serif';
type Body=Candidate&{id:string;owner:string;lines:string[];hideOwnerHeading?:boolean};

function boundaryPressure(box:Box,boundaries:Box[]){
 return boundaries.reduce((score,o)=>{
  const horizontal=o.width>o.height;
  const overlap=horizontal?Math.min(box.x+box.width,o.x+o.width)-Math.max(box.x,o.x):Math.min(box.y+box.height,o.y+o.height)-Math.max(box.y,o.y);
  if(overlap<=0)return score;
  const distance=horizontal?Math.max(o.y-box.y-box.height,box.y-o.y-o.height,0):Math.max(o.x-box.x-box.width,box.x-o.x-o.width,0);
  return score+Math.max(0,1-distance/16)**2*18;
 },0);
}

// Text and genuine empty pockets provide the dimensions. There is no reserved
// left column, uniform card width or case-specific placement coordinate.
function candidates(note:Note,g:MeasuredGeometry,obstacles:Box[],ink:Box[],measure:PreviewTextMeasure,prior:Candidate|undefined,boundaries:Box[],headerHeight:number){
 const interval=descriptionInterval(note,g);if(!interval)return {candidates:[],bodies:0,bodySearchPruned:false};
 const owner=g.lanes[note.lane],anchorY=interval.target.y+8;
 const adjacent=g.rows.filter(row=>row.id===note.after||row.id===note.before);
 const drift=Math.min(...adjacent.map(row=>row.h*.6),52);
 const ownerWidth=note.hideOwnerHeading?0:measure(note.lane,ownerFont),natural=Math.ceil(Math.max(ownerWidth,...(note.topicTitles??[note.title]).map(title=>measure(title,titleFont))))+20;
 const lanes=Object.values(g.lanes),laneXs=[...lanes].sort((a,b)=>a-b);
 const words=note.topicTitles?[]:note.title.trim().split(/\s+/),widths=note.topicTitles?[natural,...[260,200,160,120].map(width=>Math.min(natural,width))]:[natural];
 // Balanced two/three-line shapes come from actual word partitions, rather
 // than scaling an arbitrary card width until a phrase happens to wrap.
 const addWidth=(parts:string[])=>widths.push(Math.ceil(Math.max(ownerWidth,...parts.map(part=>measure(part,titleFont))))+20);
 for(let i=1;i<words.length;i++){
  addWidth([words.slice(0,i).join(' '),words.slice(i).join(' ')]);
  for(let j=i+1;j<words.length;j++)addWidth([words.slice(0,i).join(' '),words.slice(i,j).join(' '),words.slice(j).join(' ')]);
 }
 const local=obstacles.filter(o=>o.y<anchorY+drift+70&&o.y+o.height>anchorY-drift-70);
 const lineLayouts=new Map<number,{lines:string[];fit:number;height:number;shapeCost:number;topicLoss:number}|null>();
 const layoutText=(width:number)=>{
  if(lineLayouts.has(width))return lineLayouts.get(width)!;
  const lines=note.topicTitles?fitDescriptionTopics(note.topicTitles,width-20,titleFont,measure).lines:wrapPreviewText(note.title,width-20,titleFont,measure,1000).lines;
  if(!lines.length||lines.length>3||lines.some(line=>measure(line,titleFont)>width-20)){
   lineLayouts.set(width,null);
   return null;
  }
  const lineWidths=lines.map(line=>measure(line,titleFont));
  const fit=Math.ceil(Math.max(ownerWidth,...lineWidths))+20;
  const height=(note.hideOwnerHeading?10:26)+lines.length*18;
  const shapeCost=calloutShapeCost(fit,height,lineWidths);
  const topicLoss=note.topicTitles?lines.reduce((cost,line,i)=>cost+(line===note.topicTitles![i]?0:40+30*(1-Math.min(1,measure(line.replace(/…$/u,''),titleFont)/Math.max(1,measure(note.topicTitles![i],titleFont))))),0):0;
  const layout={lines,fit,height,shapeCost,topicLoss};
  lineLayouts.set(width,layout);
  return layout;
 };
 const bodies:Body[]=[];
 for(const side of ['left','right'] as const){
  const edges=[owner+(side==='left'?-16:16),owner+(side==='left'?-24:24),
   ...local.flatMap(o=>[8,16,24].map(gap=>side==='left'?o.x-gap:o.x+o.width+gap))];
  for(const edge of [...new Set(edges)]){
   const clearance=Math.abs(edge-owner);
   if((side==='left'?edge>=owner:edge<=owner)||clearance<12||clearance>360)continue;
   if(laneXs.some(x=>x>Math.min(edge,owner)+1&&x<Math.max(edge,owner)-1))continue;
   const capacity=side==='left'?edge-28:g.width-28-edge;
   const shapes=new Set<string>();
   for(const width of [...new Set([...widths,capacity].map(w=>Math.floor(Math.min(w,capacity))))]){
    if(width<ownerWidth+20||width>Math.min(natural,360)||width<=20)continue;
    const textLayout=layoutText(width);
    if(!textLayout)continue;
    // Trim the allocation to its actual wrapped ink, rather than retaining an
    // arbitrary width just because it was used to find these line breaks.
    const {lines,fit,height,shapeCost,topicLoss}=textLayout;
    const shape=JSON.stringify([fit,lines]);
    if(shapes.has(shape))continue;
    shapes.add(shape);
    const x=side==='left'?edge-fit:edge;
    // Preserve the owner's lifeline and connection side. An unrelated passive
    // lifeline is a soft visual cost: forbidding every crossing makes readable
    // notes impossible in a dense, many-participant flow even in empty space.
    if(owner>x-4&&owner<x+fit+4)continue;
    const laneCost=calloutLaneCost({x,y:0,width:fit,height},g.lanes,note.lane);
    const naturalY=anchorY-30;
    // Small centered alternatives let joint spacing repair a crowded group;
    // native obstacle edges alone cannot describe whitespace between notes.
    const ys=[naturalY,...[0,-8,8,-16,16].map(dy=>anchorY-height/2+dy),...local.flatMap(o=>[8,16,24].flatMap(gap=>[o.y-height-gap,o.y+o.height+gap]))];
    for(const y of [...new Set(ys)]){
     const box={x,y,width:fit,height};
     const centerDrift=Math.abs(y+height/2-anchorY);
     if(centerDrift>drift||y<headerHeight+8||x<28||x+fit>g.width-28||y+height>g.height-8||local.some(o=>intersects(box,o,6)))continue;
     // Compare positions relative to their owner/time anchor. Opening an
     // Inspector must not be mistaken for moving the note across the diagram.
     const stability=prior?.attachment?(prior.side===side?0:12)+Math.min(14,
      Math.abs((prior.x-prior.attachment.x)-(x-owner))*.16+
      Math.abs((prior.y-prior.attachment.y)-(y-anchorY))*.1+
      Math.abs(prior.width-fit)*.08):0;
     const zone=y+height<=anchorY-4?'above':y>=anchorY+4?'below':'along';
     const centerPhase=y+height/2<anchorY-4?'earlier':y+height/2>anchorY+4?'later':'centered';
     // Reserve centered/earlier/later alternatives even while the box still
     // straddles its anchor. Otherwise local pruning discards the very options
     // that joint whitespace scoring needs to improve a group.
     bodies.push({...box,id:note.id,owner:note.lane,lines,hideOwnerHeading:note.hideOwnerHeading,side,family:`${side}:${lines.length}:${zone}:${centerPhase}`,
      choiceKey:`${side}:${clearance.toFixed(2)}:${fit}:${(y-naturalY).toFixed(2)}`,
      cost:centerDrift*.35+Math.abs(y-naturalY)*.08+shapeCost+laneCost+stability+boundaryPressure(box,boundaries)+topicLoss});
    }
   }
  }
 }
 const priorChoice=(prior as Callout|undefined)?.bodyChoice;
 const priorBody=priorChoice?{...prior!,choiceKey:priorChoice}:prior;
 const primary=selectCandidateFamilies(bodies,48,priorBody);
 const reserve=selectCandidateFamilies(bodies,192,priorBody);
 // Keep the first routing tranche diverse as well. Globally re-sorting a
 // larger reserve before slicing would silently discard its above/below slots.
 const selected=[...primary.candidates,...reserve.candidates.filter(c=>!primary.candidates.includes(c))] as Body[];
 const intervalBounds={start:note.after||interval.groupLead?interval.start:anchorY-10,end:note.before?interval.end:anchorY+10};
 const result:Callout[]=[];let examined=0;
 for(const [index,body] of selected.entries()){
  // Route lazily. A cheap body ranking cannot prove a pocket has a legal exit;
  // widen the bounded search when the first tranche has too few usable routes.
  if(index>=48&&index%48===0&&result.length>=24)break;
  examined++;
  for(const route of routeCallout(body,owner,intervalBounds,ink,boundaries,lanes)){
   const priorRoute=prior as Callout|undefined;
   const routeStability=priorRoute?.port&&priorRoute.port!==route.port?3:0;
   result.push({...body,...route,bodyChoice:body.choiceKey!,choiceKey:`${body.choiceKey}:${route.port}:${route.turns}:${(route.attachment.y-anchorY).toFixed(2)}`,
    family:`${body.family}:${route.port}:${route.turns}:${route.attachment.y.toFixed(2)}`,cost:body.cost+route.cost+routeStability});
  }
 }
 return {candidates:result,bodies:bodies.length,bodySearchPruned:reserve.pruned||examined<selected.length};
}

export function planCallouts(geometry:MeasuredGeometry,notes:Note[],obstacles:Box[],ink:Box[],measure:PreviewTextMeasure,previous:Record<string,Candidate>={},context:CalloutContext={}){
 const z=geometry.zoom||1,scale=(b:Box,factor:number):Box=>({x:b.x*factor,y:b.y*factor,width:b.width*factor,height:b.height*factor});
 const g:MeasuredGeometry={...geometry,width:geometry.width/z,height:geometry.height/z,zoom:1,
  lanes:Object.fromEntries(Object.entries(geometry.lanes).map(([name,x])=>[name,x/z])),
  rows:geometry.rows.map(row=>({...row,y:row.y/z,h:row.h/z,left:row.left/z,right:row.right/z,caption:scale(row.caption,1/z),content:scale(row.content,1/z)}))};
 const bodies=obstacles.map(b=>scale(b,1/z)),marks=ink.map(b=>scale(b,1/z));
 const boundaries=(context.boundaries??[]).map(b=>scale(b,1/z)),diagnostics:Record<string,{bodies:number;routes:number;pruned:boolean}>={};
 const items=notes.map(note=>{
  const options=candidates(note,g,bodies,marks,measure,previous[note.id],boundaries,context.headerHeight===undefined?72:context.headerHeight/z);
  const selected=selectCandidateFamilies(options.candidates,48,previous[note.id]);
  const pruned=selected.pruned||options.bodySearchPruned;
  diagnostics[note.id]={bodies:options.bodies,routes:options.candidates.length,pruned};
  return {id:note.id,candidates:selected.candidates,candidatesPruned:pruned,...(!descriptionInterval(note,g)?{deferredReason:'anchor-unresolved' as const}:{})};
 });
 // Reuse the existing joint assignment: one note cannot consume a pocket or
 // route that is necessary to another. Stability is a bounded score, not a lock.
 const top=(context.headerHeight===undefined?72:context.headerHeight/z)+8;
 const result=assignNotes(items,bodies,{x:28,y:top,width:g.width-56,height:g.height-top-8},128,marks,{},calloutAssignmentQuality(notes));
 const logical=result.placed as Record<string,Callout>;
 // Rendering order also owns keyboard order: follow authored time, then the
 // left-to-right owner position, never an internal fixture identifier.
 const placed=Object.values(logical).sort((a,b)=>(a.attachment!.y-b.attachment!.y)||(g.lanes[a.owner]-g.lanes[b.owner])||a.id.localeCompare(b.id)).map(c=>({...c,...scale(c,z),
  connections:c.connections?.map(b=>scale(b,z)),attachment:c.attachment?{x:c.attachment.x*z,y:c.attachment.y*z}:undefined,
  points:c.points.map(p=>({x:p.x*z,y:p.y*z}))}));
 return {placed,previous:logical,missing:result.missing,search:result.search,diagnostics,dispositions:result.dispositions};
}
