/** Established description study implementation; see baseline-manifest.json. */
import {wrapPreviewText,type PreviewTextMeasure} from '../previewLayout';
import type {MeasuredGeometry} from './scene';
import {connectionBoxes,type Box,type Candidate} from './page31-layout';
import {groupExactBindings,resolveBinding} from './description-binding';
import {planCallouts,type Callout,type CalloutContext} from './description-callout-layout';
import {frameEdgeCrossings} from './description-frame-edge';
import type {Point} from './description-callout-routing';
import {descriptionEntryTopics} from '../descriptionEntryTopics';

type Note={id:string;title:string;text?:string;inlineProse?:boolean;discovery?:boolean;lane:string;after:string|null;before:string|null;allowNonAdjacent?:boolean;sourceKey?:string};
export type NodeReadingCallout=Callout&{ids?:string[];bindingKey?:string;label?:string;topicTitles?:string[];inlineProse?:boolean;discovery?:boolean;truncated?:true;frameCrossings?:Point[]};
type NodeReadingContext=CalloutContext&{frameEdges?:Box[]};
const font='400 12px "Callflow Sans",sans-serif';
const binding=(note:Note)=>({kind:'point' as const,after:note.after,before:note.before,participant:note.lane,...(note.allowNonAdjacent?{allowNonAdjacent:true}: {}),...(note.sourceKey?{sourceKey:note.sourceKey}:{})});
function previewTitles(title:string,measure:PreviewTextMeasure){
 const previews=new Set<string>();
 for(const width of [320,240,160]){
  const wrapped=wrapPreviewText(title,width,font,measure,1);if(!wrapped.truncated)continue;
  let line=wrapped.lines[0],boundary=line.lastIndexOf(' ');
  if(boundary>0){const whole=`${line.slice(0,boundary).trimEnd()}…`;if(measure(whole,font)>=width*.6)line=whole;}
  line=line.replace(/[\s,;:，；：]+…$/u,'…');if(line&&line!=='…')previews.add(line);
 }
 return [...previews];
}

/** Mixed-study reading policy, kept separate from the accepted source planner.
 * One exact participant/interval may share an entry, never authored content.
 * Full labels retain priority; previews cannot bypass any geometry checks.
 */
export function planNodeReading(geometry:MeasuredGeometry,notes:Note[],obstacles:Box[],ink:Box[],measure:PreviewTextMeasure,previous:Record<string,Candidate>={},context:NodeReadingContext={}){
 const steps=geometry.rows.map(row=>row.id),groups=groupExactBindings(notes,steps,binding);
 const representatives=groups.map(group=>{if(group.length===1)return group[0];const summary=descriptionEntryTopics(group);return {...group[0],title:summary.label,topicTitles:summary.topics};});
 const metadata=new Map(groups.map((group,i)=>[group[0].id,{ids:group.map(n=>n.id),bindingKey:resolveBinding(binding(group[0]),steps)?.key,label:representatives[i].title,discovery:group.every(note=>note.discovery===true)||undefined,
  ...(group.length>1?{topicTitles:descriptionEntryTopics(group).topics}:{})}]));
 const result=planCallouts(geometry,representatives,obstacles,ink,measure,previous,context);
 const decorated=(c:Callout):NodeReadingCallout=>{const data=metadata.get(c.id)!;return {...c,...data,...(data.topicTitles&&(c.lines.length<data.topicTitles.length||c.lines.some((line,i)=>line!==data.topicTitles![i]))?{truncated:true as const}:{})};};
 const placed:NodeReadingCallout[]=result.placed.map(decorated);
 const logical:Record<string,Candidate>={...result.previous};
 for(const note of representatives){
  if(!note.inlineProse||metadata.get(note.id)!.ids.length!==1)continue;
  const prose=note.text?.trim().replace(/\s+/gu,' ');
  if(!prose||measure(prose,font)>680)continue;
  const hideOwnerHeading=prose.startsWith(`${note.lane} `);
  const index=placed.findIndex(callout=>callout.id===note.id);
  const reserved=placed.filter(callout=>callout.id!==note.id).flatMap(callout=>[callout,...connectionBoxes(callout)]);
  const candidate=prose===note.title&&index>=0&&!hideOwnerHeading?undefined:planCallouts(geometry,[{...note,title:prose,hideOwnerHeading}],[...obstacles,...reserved],[...ink,...reserved],measure,previous,context);
  const callout=candidate?candidate.placed[0]:placed[index];
  if(!callout)continue;
  const inline:NodeReadingCallout={...decorated(callout),label:prose,inlineProse:true};
  if(index>=0)placed[index]=inline;else placed.push(inline);
  if(candidate)logical[note.id]=candidate.previous[note.id];
 }
 // Keep two visible topics when space allows. A tight pocket may retain the
 // first real topic plus the total count, rather than lose the entire entry.
 for(const note of representatives.filter(n=>result.missing.includes(n.id))){
  const data=metadata.get(note.id)!;if(!data.topicTitles)continue;
  const reserved=placed.flatMap(c=>[c,...connectionBoxes(c)]);
  const candidate=planCallouts(geometry,[{...note,topicTitles:data.topicTitles.slice(0,1)}],[...obstacles,...reserved],[...ink,...reserved],measure,previous,context);
  if(candidate.placed[0]){placed.push(decorated(candidate.placed[0]));logical[note.id]=candidate.previous[note.id];}
 }
 for(const note of representatives.filter(n=>!placed.some(c=>c.id===n.id))){
  // A missing short title may have no legal route. Do not shorten it merely
  // to force a body into the diagram or move it across a range boundary.
  const previews=note.inlineProse||metadata.get(note.id)!.topicTitles?[]:previewTitles(note.title,measure);
  const reserved=placed.flatMap(c=>[c,...connectionBoxes(c)]);
  const longest=Math.max(0,...[...previews].map(title=>measure(title,font)));
  let best:{callout:Callout;logical:Candidate;score:number}|undefined;
  for(const title of previews){
   const candidate=planCallouts(geometry,[{...note,title}],[...obstacles,...reserved],[...ink,...reserved],measure,previous,context);
   const callout=candidate.placed[0];if(!callout)continue;
   // Reward useful preview content independently of the original paragraph's
   // length, while keeping real route/shape costs in the same comparison.
   const score=callout.cost+Math.max(0,longest-measure(title,font))*.16;
   if(!best||score<best.score)best={callout,logical:candidate.previous[note.id],score};
  }
  if(best){placed.push({...best.callout,...metadata.get(note.id)!,truncated:true});logical[note.id]=best.logical;}
 }
 // A plain annotation-frame edge is not native message ink. Missing entries
 // may cross only these explicitly supplied objects; their bodies still avoid
 // every frame edge. Existing placements keep their accepted positions.
 const edges=context.frameEdges??[],passable=new Set(edges);
 if(edges.length)for(const note of representatives.filter(n=>!placed.some(c=>c.id===n.id))){
  const reserved=placed.flatMap(c=>[c,...connectionBoxes(c)]),routeInk=ink.filter(b=>!passable.has(b));
  const previews=note.inlineProse||metadata.get(note.id)!.topicTitles?[]:previewTitles(note.title,measure),longest=Math.max(0,...previews.map(title=>measure(title,font)));
  let best:{callout:Callout;logical:Candidate;crossings:Point[];truncated:boolean;score:number}|undefined;
  const topics=metadata.get(note.id)!.topicTitles;
  const variants=topics?[{...note,topicTitles:topics},{...note,topicTitles:topics.slice(0,1)}]:[note.title,...previews].map(title=>({...note,title}));
  for(const variant of variants){
   const title=variant.title;
   const candidate=planCallouts(geometry,[variant],[...obstacles,...reserved],[...routeInk,...reserved],measure,previous,context);
   const callout=candidate.placed[0];if(!callout)continue;
   const crossings=frameEdgeCrossings(callout.points,edges,geometry.zoom||1);
   const length=connectionBoxes(callout).reduce((sum,b)=>sum+Math.max(b.width,b.height),0)/(geometry.zoom||1);
   if(!crossings?.length||length>160)continue;
   const truncated=title!==note.title,score=callout.cost+(truncated?Math.max(0,longest-measure(title,font))*.16:0);
   if(!best||score<best.score)best={callout,logical:candidate.previous[note.id],crossings,truncated,score};
   if(!truncated)break;
  }
  if(best){placed.push({...decorated(best.callout),frameCrossings:best.crossings,...(best.truncated?{truncated:true as const}:{})});logical[note.id]=best.logical;}
 }
 placed.sort((a,b)=>a.attachment!.y-b.attachment!.y||geometry.lanes[a.owner]-geometry.lanes[b.owner]||a.id.localeCompare(b.id));
 const missing=representatives.filter(n=>!placed.some(c=>c.id===n.id)).flatMap(n=>metadata.get(n.id)!.ids);
 return {placed,previous:logical,missing};
}
