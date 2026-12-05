/** Established description study implementation; see baseline-manifest.json. */
import {wrapPreviewText} from '../previewLayout';
import type {Page31Scene} from './page31-plan';
import {intersects,type Box} from './page31-layout';
import {resolveBinding,type DescriptionBinding} from './description-binding';
import {routeCallout,type CalloutRoute} from './description-callout-routing';
import {descriptionRangePalette as relationshipRangePalette} from '../descriptionRangePalette';
import {descriptionGapMark} from './description-gap-mark';
import {descriptionEntryTopics,fitDescriptionTopics} from '../descriptionEntryTopics';
import {descriptionRangeRail,descriptionRangeSegments,descriptionRangeCaps} from '../descriptionRangeGeometry';

export type RelationshipDescription={id:string;title:string;text:string;origin:'source'|'synthetic'|'authored';binding:DescriptionBinding};
export type RelationshipRange=Box&{id:string;track:number;color:number;first:number;last:number;title:Box&{naturalWidth:number;previewWidth:number};titleHidden?:true;titleAnchored?:true};
export type RelationshipGap=Box&{key:string;ids:string[];label:string;lines:string[];topicTitles?:string[];truncated?:true;route:CalloutRoute;interval:{start:number;end:number};participant?:string};
const font='500 12px "Callflow Sans",sans-serif';
const scaleBox=(b:Box,z:number):Box=>({x:b.x*z,y:b.y*z,width:b.width*z,height:b.height*z});
const rangeTrackWidth=12;
export const descriptionEntryWidth=22;
/** Screen-space gutter: tracks are independent of frame indentation and native zoom. */
export const relationshipFrameLeft=(trackCount:number)=>6+trackCount*rangeTrackWidth;
export const relationshipRailBox=(range:Box&{track:number}):Box=>descriptionRangeRail(range,7+range.track*rangeTrackWidth);

function rangeHorizontalSegments(range:RelationshipRange,ranges:RelationshipRange[],y:number,left:number,right:number):Box[]{
 return descriptionRangeSegments(range.id,ranges.map(other=>({id:other.id,rail:relationshipRailBox(other)})),y,left,right);
}

/** Offset titles still belong visibly to their rail, never to a preceding label. */
export function relationshipRangeTitleLink(range:RelationshipRange,ranges:RelationshipRange[],scrollX=0){
 if(range.titleHidden)return {paths:[] as string[],boxes:[] as Box[]};
 const rail=relationshipRailBox(range),y=range.title.y+range.title.height/2;
 const right=range.x+range.width;
 if(range.title.x>=right){
  const box={x:right+scrollX,y:y-.5,width:range.title.x-right,height:1};
  return {boxes:[box],paths:[`M ${box.x} ${y} H ${box.x+box.width}`]};
 }
 if(Math.abs(y-range.y)<1)return {paths:[] as string[],boxes:[] as Box[]};
 const boxes=rangeHorizontalSegments(range,ranges,y,rail.x+rail.width/2,range.title.x+scrollX);
 return {boxes,paths:boxes.map(b=>`M ${b.x} ${y} H ${b.x+b.width}`)};
}

/** Join each rail to its own top/bottom edge; leave other rails uninterrupted. */
export function relationshipRangeCaps(range:RelationshipRange,ranges:RelationshipRange[]){
 return descriptionRangeCaps(range,relationshipRailBox(range),ranges.map(other=>({id:other.id,rail:relationshipRailBox(other)})));
}

/** The rail replaces the old duplicate left edge. Keep reservations in sync. */
export function relationshipRangeBoundaries(range:RelationshipRange,ranges:RelationshipRange[]):Box[]{
 return [{x:range.x,y:range.y,width:range.width,height:1},
  {x:range.x+range.width-1,y:range.y,width:1,height:range.height},
  {x:range.x,y:range.y+range.height-1,width:range.width,height:1},
  ...relationshipRangeCaps(range,ranges).boxes,...relationshipRangeTitleLink(range,ranges).boxes];
}

/** Fit a readable one-line preview; the unchanged full title remains in the reader. */
export function planRelationshipTitles(scene:Page31Scene,ranges:RelationshipRange[],retainRanges=false,boundaryPocketIds?:ReadonlySet<string>,compactEntries=false){
 const placed:RelationshipRange[]=[],missing:string[]=[],titles:Box[]=[];
 for(const range of ranges){
  const x=range.x+12,height=20,natural=range.title.naturalWidth,baseY=range.y-10;
  const blockers=[...scene.obstacles,...titles],ys=[...new Set([baseY,...blockers.map(o=>o.y+o.height+4)])]
   .filter(y=>y>=baseY&&y+height<=range.y+range.height).sort((a,b)=>a-b);
  const at=(left:number,y:number,right=range.x+range.width-16):RelationshipRange['title']|undefined=>{
   let width=Math.min(natural,range.title.previewWidth,right-left);let blocked=false;
   for(const o of blockers){
    if(y>=o.y+o.height+4||y+height<=o.y-4)continue;
    if(o.x+o.width+4<=left)continue;
    if(o.x-4<=left){blocked=true;break;}
    width=Math.min(width,o.x-left-4);
   }
   if(!blocked&&width>=Math.min(natural,64))return {x:left,y,width,height,naturalWidth:natural,previewWidth:range.title.previewWidth};
  };
  let title:RelationshipRange['title']|undefined,titleAnchored: true|undefined;
  if(compactEntries){
   const row=scene.geometry.rows[range.first],content=row.content;
   const middle=scene.arrowY[row.id]??content.y+content.height/2;
   const limit=scene.geometry.width-8;
   for(const left of [content.x+content.width+6,content.x-natural-6]){
    if(left<range.x+6||left+natural>limit)continue;
    title=at(left,middle-height/2,limit);
    if(title){titleAnchored=true;break;}
   }
  }
  if(!title&&boundaryPocketIds?.has(range.id)&&baseY+height<=range.y+range.height){
   // Preserve a clear original left caption. Only authored ranges may use
   // another measured pocket on the same top boundary before moving down.
   // This does not enlarge the frame or change its exact message membership.
   const xs=[...new Set([x,...blockers.filter(o=>baseY<o.y+o.height+4&&baseY+height>o.y-4).map(o=>o.x+o.width+4)])]
    .filter(left=>left>=x&&left+Math.min(natural,64)<=range.x+range.width-16).sort((a,b)=>a-b);
   for(const left of xs){title=at(left,baseY);if(title)break;}
  }
  if(!title)for(const y of ys){
   title=at(x,y);
   if(title)break;
  }
  if(!title&&boundaryPocketIds?.has(range.id)){
   // A narrow exact scope need not lose its name while adjacent canvas is
   // empty. Keep the accepted in-frame placements first, then reuse the same
   // caption on its right flank with a short horizontal boundary connection.
   // Labels avoid full hit areas; the fine leader avoids actual signaling ink.
   const right=range.x+range.width,rightLimit=scene.geometry.width-12;
   for(const y of ys){
    const xs=[...new Set([right+12,...blockers.filter(o=>y<o.y+o.height+4&&y+height>o.y-4).map(o=>o.x+o.width+4)])]
     .filter(left=>left>=right+12&&left-right<=160&&left+Math.min(natural,64)<=rightLimit).sort((a,b)=>a-b);
    for(const left of xs){
     const candidate=at(left,y,rightLimit);if(!candidate)continue;
     const leader={x:right,y:y+height/2-.5,width:left-right,height:1};
     if([...scene.ink,...titles].some(o=>intersects(leader,o,3)))continue;
     title=candidate;break;
    }
    if(title)break;
   }
  }
  if(title){
   titles.push(title);
   const {titleHidden:_hidden,...visible}=range;
   placed.push({...visible,title,titleAnchored});
  }else if(retainRanges){
   // A caption's capacity is not the validity of its exact message scope.
   // Keep the original frame, paper and interactive gutter rail; never paint
   // or reserve an invented title in an occupied native message hit area.
   placed.push({...range,titleHidden:true});
  }else missing.push(range.id);
 }
 return {ranges:placed,missing};
}

/** Tracks encode collisions only. They do not create parent/child semantics. */
export function planRelationshipRanges(scene:Page31Scene,notes:RelationshipDescription[],measure:(text:string,font:string)=>number,fitTitles=true){
 const g=scene.geometry,z=g.zoom||1,steps=g.rows.map(r=>r.id),ends:number[]=[],ranges:RelationshipRange[]=[],missing:string[]=[];
 const resolved=notes.map((note,index)=>({note,index,anchor:resolveBinding(note.binding,steps)}))
  .sort((a,b)=>(a.anchor?.position??Infinity)-(b.anchor?.position??Infinity)||a.index-b.index);
 for(const {note,index,anchor} of resolved){
  if(note.binding.kind!=='range')continue;
  if(!anchor){missing.push(note.id);continue;}
  let track=ends.findIndex(end=>end<anchor.first);if(track<0)track=ends.length;ends[track]=anchor.last;
  const first=g.rows[anchor.first],last=g.rows[anchor.last],prev=g.rows[anchor.first-1],next=g.rows[anchor.last+1];
  const firstTop=first.groupHeaderTop===undefined?first.content.y:first.groupHeaderTop-(first.descriptionLeadHeight??0);
  const y=prev?Math.min(firstTop,(prev.content.y+prev.content.height+firstTop)/2):Math.max((scene.headerHeight??72*z)+14,firstTop-30*z);
  const nextTop=next?.groupHeaderTop===undefined?next?.content.y:next.groupHeaderTop-(next.descriptionLeadHeight??0);
  const lastBottom=last.content.y+last.content.height;
  const bottom=nextTop===undefined?lastBottom+18*z:Math.min(nextTop,(lastBottom+nextTop)/2);
  if(bottom<=y){missing.push(note.id);continue;}
  const used=ranges.filter(r=>r.first<=anchor.last&&r.last>=anchor.first).map(r=>r.color);
  const preferred=index%relationshipRangePalette.length;
  const color=[preferred,...relationshipRangePalette.map((_,i)=>i)].find(c=>!used.includes(c))??preferred;
  const naturalWidth=measure(note.title,font)+12;
  const previewWidth=Math.min(naturalWidth,measure('0'.repeat(60),font)+12);
  ranges.push({id:note.id,track,color,first:anchor.first,last:anchor.last,x:6,y,width:g.width-20,height:bottom-y,
   title:{x:0,y:y-10,width:naturalWidth,naturalWidth,previewWidth,height:20}});
 }
 const frameLeft=relationshipFrameLeft(ends.length);
 const framed=ranges.map(r=>({...r,x:frameLeft,width:r.x+r.width-frameLeft}));
 const titled=fitTitles?planRelationshipTitles(scene,framed):{ranges:framed,missing:[] as string[]};
 return {ranges:titled.ranges,missing:[...missing,...titled.missing],trackCount:ends.length};
}

/** A single opaque wash per band avoids additive overlap colors. Selection changes wash only. */
export function relationshipBands(ranges:RelationshipRange[],activeId:string|null){
 const edges=[...new Set(ranges.flatMap(r=>[r.y,r.y+r.height]))].sort((a,b)=>a-b);
 return edges.slice(1).flatMap((end,index)=>{
  const start=edges[index],covering=ranges.filter(r=>r.y<=start&&r.y+r.height>=end);
  if(!covering.length)return [];
  const xs=[...new Set(covering.flatMap(r=>[r.x,r.x+r.width]))].sort((a,b)=>a-b);
  return xs.slice(1).flatMap((right,i)=>{
   const left=xs[i],atX=covering.filter(r=>r.x<=left&&r.x+r.width>=right);
   if(!atX.length)return [];
   const chosen=atX.find(r=>r.id===activeId)??atX[0];
   return [{x:left,width:right-left,y:start,height:end-start,color:chosen.color,members:atX.map(r=>r.id)}];
  });
 });
}

/** Plan one caption for a verified shared gap; all source descriptions retain identity. */
export function planRelationshipGap(scene:Page31Scene,notes:RelationshipDescription[],measure:(text:string,font:string)=>number):RelationshipGap|null{
 if(!notes.length)return null;
 const g=scene.geometry,z=g.zoom||1,steps=g.rows.map(r=>r.id),binding=notes[0].binding,anchor=resolveBinding(binding,steps);
 if(!anchor||binding.kind!=='point'||!binding.after||!binding.before||notes.some(n=>resolveBinding(n.binding,steps)?.key!==anchor.key))return null;
 const after=g.rows[anchor.first],before=g.rows[anchor.last];
 const interval={start:(after.content.y+after.content.height)/z,end:before.content.y/z};
 if(interval.end-interval.start<12)return null;
 const participant=binding.participant;
 if(participant!==undefined&&!Number.isFinite(g.lanes[participant]))return null;
 const spans=[after,before].flatMap(r=>[r.left/z,r.right/z]);
 const naturalX=participant!==undefined?g.lanes[participant]/z:(Math.min(...spans)+Math.max(...spans))/2;
 const summary=notes.length>1?descriptionEntryTopics(notes):undefined;
 const label=summary?.label??notes[0].title,topicTitles=summary?.topics;
 const countWidth=notes.length>1?Math.max(22,Math.ceil(measure(String(notes.length),'400 11px "Callflow Sans",sans-serif'))+10):0;
 const naturalWidth=Math.ceil(topicTitles?Math.max(...topicTitles.map(title=>measure(title,font))):measure(label,font))+24+countWidth;
 const obstacles=scene.obstacles.map(b=>scaleBox(b,1/z)),ink=scene.ink.map(b=>scaleBox(b,1/z));
 const lanes=participant!==undefined?Object.values(g.lanes).map(x=>x/z):[];
 const middle=(interval.start+interval.end)/2;
 const targets=participant!==undefined?[naturalX]:[naturalX,naturalX-24,naturalX+24]
  .filter(x=>!Object.values(g.lanes).some(lane=>Math.abs(lane/z-x)<8));
 // A full-height bracket can be blocked by a range edge even when its
 // midpoint is clear. Only after the existing positions fail, try nearby
 // obstacle edges within the two messages' horizontal extent (+24px).
 const alternateTargets=participant!==undefined?[]:[...new Set(ink
  .filter(o=>o.y<interval.end-4&&o.y+o.height>interval.start+4)
  .flatMap(o=>[o.x-8,o.x+o.width+8]))]
  .filter(x=>x>=Math.max(12,Math.min(...spans)-24)&&x<=Math.min(g.width/z-12,Math.max(...spans)+24)
   &&!targets.includes(x)&&!Object.values(g.lanes).some(lane=>Math.abs(lane/z-x)<8))
  .sort((a,b)=>Math.abs(a-naturalX)-Math.abs(b-naturalX)||a-b).slice(0,12);
 type Shape={width:number;height:number;lines:string[];truncated?:true;previewCost:number};
 type Placement=RelationshipGap&{cost:number};
 // Different allocations often produce exactly the same measured shape.
 // Measure each shape once before considering positions or leader routes.
 const shapes=(allocations:number[],compact:boolean):Shape[]=>{
 const result:Shape[]=[],seen=new Set<string>();
 for(const maximumLines of topicTitles?(compact?[2,1]:[2]):compact?[2,1]:[1000])for(const allocation of [...new Set(allocations)]){
  const wrapped=topicTitles?fitDescriptionTopics(topicTitles.slice(0,maximumLines),allocation-24-countWidth,font,measure):wrapPreviewText(label,allocation-24-countWidth,font,measure,maximumLines),lines=wrapped.lines;
  if(topicTitles&&maximumLines<topicTitles.length)wrapped.truncated=true;
  if(compact&&!wrapped.truncated)continue;
  if(topicTitles&&!compact&&wrapped.truncated)continue;
  if(wrapped.truncated&&!topicTitles){
   const last=lines.at(-1)!,boundary=last.lastIndexOf(' '),wholeWord=`${last.slice(0,boundary).trimEnd()}…`;
   // Keep ordinary prose at a word boundary when that still fills the line.
   // Long unbroken identifiers retain the measured emergency-break fallback.
   if(boundary>0&&measure(wholeWord,font)>=(allocation-24-countWidth)*.6)lines[lines.length-1]=wholeWord;
  }
  if(!lines.length||lines.length>2||lines.some(line=>measure(line,font)>allocation-24-countWidth))continue;
  const width=Math.ceil(Math.max(...lines.map(line=>measure(line,font))))+24+countWidth,height=lines.length*18+10;
  const key=JSON.stringify([lines,width,height,wrapped.truncated]);if(seen.has(key))continue;seen.add(key);
  result.push({width,height,lines,...(wrapped.truncated?{truncated:true as const}:{}),previewCost:compact&&maximumLines===1?10:0});
 }
 return result;
 };
 const local=obstacles.filter(o=>o.y<interval.end+48&&o.y+o.height>interval.start-48);
 // Complete two-line titles need their measured word breaks, not just a few
 // preset widths. Limit the extra shapes to the difficult-entry refinement.
 const wordWidths=naturalWidth<=2*(230-24-countWidth)+24+countWidth?[...label.matchAll(/\s+/g)].map(match=>{
  // The shared wrapper keeps the separator on the previous line. Measure
  // that exact prefix so its own break opportunity fits the allocation.
  const end=match.index!+match[0].length;
  return Math.ceil(Math.max(measure(label.slice(0,end),font),measure(label.slice(end),font)))+24+countWidth;
 }).filter(width=>width>=80&&width<=230):[];
 // An ownerless interval may use existing adjacent gutter space, without
 // crossing the next participant. Distance scoring still favors the messages.
 const laneXs=Object.values(g.lanes).map(x=>x/z),leftSpan=Math.min(...spans),rightSpan=Math.max(...spans);
 const leftNeighbor=Math.max(0,...laneXs.filter(x=>x<leftSpan-1)),rightNeighbor=Math.min(g.width/z,...laneXs.filter(x=>x>rightSpan+1));
 const targetLeft=Math.max(12,leftNeighbor+8),targetRight=Math.min(g.width/z-12,rightNeighbor-8);
 const quality=(candidate:Placement)=>candidate.cost+Math.max(0,candidate.route.length-80)*.5+Math.max(0,candidate.route.turns-2)*4
  +(candidate.truncated?32+40*(1-Math.min(1,candidate.lines.join('').replace(/…$/,'').trimEnd().length/label.length)):0);
 const search=(variants:Shape[],anchors:number[],refining=false):Placement|undefined=>{
 let best:Placement|undefined;
 for(const shape of variants){
  const {width,height,lines}=shape;
  // Fit the caption and its short leader together beside an obstacle. Merely
  // moving a bracket to the obstacle edge can strand a readable title.
  const fittingTargets=refining&&participant===undefined?[...new Set(local.flatMap(o=>
   [o.x+o.width+8+width+20,o.x-8-width-20]))]
   .filter(x=>x>=targetLeft&&x<=targetRight&&!anchors.includes(x)&&!laneXs.some(lane=>Math.abs(lane-x)<8))
   // Do not spend the bounded candidate budget on anchors whose entire
   // interval is already obstructed, regardless of which side holds text.
   .filter(x=>[-1,1].some(side=>{
    const mark=descriptionGapMark({x:x+side,width:0,route:{attachment:{x,y:middle}},interval},1,1/z);
    return mark.kind!=='interval'||!ink.some(o=>intersects(mark.box,o,3));
   }))
   .sort((a,b)=>Math.abs(a-naturalX)-Math.abs(b-naturalX)||a-b).slice(0,6):[];
  for(const target of [...anchors,...fittingTargets]){
  const xs=[...new Set([target-width-24,target+24,...(refining?[target-width-20,target+20]:[]),...local.flatMap(o=>[o.x-width-8,o.x+o.width+8])])];
  const ys=[...new Set([0,-8,8,-16,16,-32,32].map(dy=>middle-height/2+dy).concat(local.flatMap(o=>[o.y-height-8,o.y+o.height+8])))];
  for(const x of xs)for(const y of ys){
   const dy=y-middle+height/2,box={x,y,width,height};
   if(Math.abs(dy)>64)continue;
   if(x<12||x+width>g.width/z-12||y<(scene.headerHeight??72*z)/z+8||y+height>g.height/z-8
    ||obstacles.some(o=>intersects(box,o,5)))continue;
   // The refinement stage only seeks nearby alternatives, never a second
   // distant placement. Existing legal fallbacks remain available below.
   const edge=target>x+width?x+width:x;
   if(refining&&(Math.abs(target-edge)<20-1e-6||Math.abs(target-edge)>120))continue;
   // Interval geometry is independent of the chosen route's target height.
   // Reject a blocked bracket before searching all possible leader routes.
   const intervalMark=descriptionGapMark({...box,route:{attachment:{x:target,y:middle}},interval,participant},1,1/z);
   if(intervalMark.kind==='interval'&&ink.some(o=>intersects(intervalMark.box,o,3)))continue;
   const routes=routeCallout(box,target,interval,ink,[],lanes);
   for(const route of routes){
    // Validate the same interval/owner-dependent shape that will be rendered.
    const mark=descriptionGapMark({...box,route,interval,participant},1,1/z).box;
    if(ink.some(o=>intersects(mark,o,3)))continue;
    // A short route that doubles back can still form a distracting hairpin.
    // Refinement accepts only monotone routes; normal legal fallbacks remain.
    const doublesBack=(axis:'x'|'y')=>new Set(route.points.slice(1).map((p,i)=>Math.sign(p[axis]-route.points[i][axis])).filter(Boolean)).size>1;
    if(refining&&(route.length>120||doublesBack('x')||doublesBack('y')))continue;
    const candidate={...box,key:anchor.key,ids:notes.map(n=>n.id),label,lines,...(topicTitles?{topicTitles}:{}),...(shape.truncated?{truncated:true as const}:{}),route,interval,participant,
     cost:Math.abs(dy)*.8+Math.abs(target-naturalX)*.2+route.cost+(lines.length-1)*6+shape.previewCost};
    const score=refining?quality(candidate):candidate.cost,bestScore=best?(refining?quality(best):best.cost):Infinity;
    if(score<bestScore||(score===bestScore&&best&&(x<best.x||x===best.x&&y<best.y)))best=candidate;
   }
  }
 }
 }
 return best;
 };
 // Keep already concise entries at their accepted positions. Difficult entries
 // compare narrower complete titles and explicit previews in the same score.
 const ordinary=[Math.min(230,naturalWidth),160,200];
 let chosen:Placement|undefined;
 for(const compact of [false,true]){
  const variants=shapes(ordinary,compact);
  for(const anchors of [targets,alternateTargets]){chosen=search(variants,anchors);if(chosen)break;}
  if(chosen)break;
 }
 if(!chosen||chosen.truncated||chosen.route.length>96){
  const allocations=[...ordinary,...wordWidths,136,112,96,80],variants=[...shapes(allocations,false),...shapes(allocations,true)]
   .filter(shape=>!shape.truncated||shape.lines.join('').replace(/…$/,'').replace(/\s/g,'').length>=Math.min(8,label.replace(/\s/g,'').length));
  const refined=search(variants,[...targets,...alternateTargets],true);
  if(refined&&(!chosen||quality(refined)<quality(chosen)))chosen=refined;
 }
 if(!chosen)return null;
 return {...chosen,...scaleBox(chosen,z),interval:{start:interval.start*z,end:interval.end*z},route:{...chosen.route,
  points:chosen.route.points.map(p=>({x:p.x*z,y:p.y*z})),attachment:{x:chosen.route.attachment.x*z,y:chosen.route.attachment.y*z},
  connections:chosen.route.connections.map(b=>scaleBox(b,z))}};
}
