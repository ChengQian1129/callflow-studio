/** Established description study implementation; see baseline-manifest.json. */
import {wrapPreviewText,type PreviewTextMeasure} from '../previewLayout';
import type {MeasuredGeometry} from './scene';
import {intersects,type Box} from './page31-layout';

type LocalDescription={id:string;title:string;lane:string;after:string|null;before:string|null;allowNonAdjacent?:boolean};
export type MarginEntry=Box&{id:string;owner:string;lines:string[];compact?:true};

// Scope headings belong to the fixed-size host overlay, unlike native message
// labels. Their obstacle must keep the actual 12px/20px typography under zoom.
export function scopeTitleBox(y:number,depth:number,title:string,measure:PreviewTextMeasure):Box{
 return {x:16+depth*14,y:y-10,width:measure(title,'500 12px "Callflow Sans",sans-serif')+12,height:20};
}

// Bind to the note's own adjacent messages even when no note box can be placed.
// A missing or non-adjacent binding never inherits a different note's position.
export function descriptionInterval(note:LocalDescription,g:MeasuredGeometry){
 const ai=g.rows.findIndex(row=>row.id===note.after),bi=g.rows.findIndex(row=>row.id===note.before);
 if(!Number.isFinite(g.lanes[note.lane])||(note.after&&ai<0)||(note.before&&bi<0)
  ||(ai<0&&bi<0)||(ai>=0&&bi>=0&&(bi<=ai||(!note.allowNonAdjacent&&bi!==ai+1))))return null;
 const after=g.rows[ai],before=g.rows[bi],z=g.zoom||1;
 const groupLead=before?.descriptionLeadHeight && before.groupHeaderTop!==undefined ? before.groupHeaderTop-before.descriptionLeadHeight : undefined;
 const start=after?after.content.y+after.content.height:groupLead??before.content.y-20*z;
 const end=before?groupLead===undefined?before.content.y:before.groupHeaderTop!:start+20*z;
 const y=(start+end)/2,x=g.lanes[note.lane];
 const rows=[after,before].filter(Boolean),left=Math.min(x,...rows.map(r=>r.content.x));
 const top=Math.min(...rows.map(r=>r.content.y)),right=Math.max(x,...rows.map(r=>r.content.x+r.content.width));
 const bottom=Math.max(...rows.map(r=>r.content.y+r.content.height));
 return {start,end,groupLead:groupLead!==undefined,target:{x:x-8*z,y:y-8*z,width:16*z,height:16*z},
  context:{x:left,y:top,width:right-left,height:bottom-top},
  mark:end-start>=8*z?{x:x+6*z,y:start+3*z,width:3*z,height:end-start-6*z}:null};
}

// Keep the selected interval on its own lifeline. A scope boundary can shorten
// the mark, but cannot move it to a different interval or through a title.
export function safeDescriptionMark(mark:Box|null,obstacles:Box[],zoom=1):Box|null{
 if(!mark)return null;
 let segments=[{start:mark.y,end:mark.y+mark.height}];
 for(const obstacle of obstacles){
  if(mark.x>=obstacle.x+obstacle.width+2*zoom||obstacle.x>=mark.x+mark.width+2*zoom)continue;
  const start=obstacle.y-2*zoom,end=obstacle.y+obstacle.height+2*zoom;
  segments=segments.flatMap(s=>end<=s.start||start>=s.end?[s]:[
   {start:s.start,end:Math.min(s.end,start)},
   {start:Math.max(s.start,end),end:s.end},
  ]).filter(s=>s.end-s.start>=6*zoom);
 }
 const segment=segments.sort((a,b)=>(b.end-b.start)-(a.end-a.start)
  ||Math.abs((a.start+a.end)/2-mark.y-mark.height/2)-Math.abs((b.start+b.end)/2-mark.y-mark.height/2))[0];
 return segment&&segment.end-segment.start>=6*zoom?{...mark,y:segment.start,height:segment.end-segment.start}:null;
}

// The margin is existing canvas whitespace, not a new column. Prefer complete
// titles; only then try a text-only owner/Note entry before retaining the index.
export function planMarginEntries(g:MeasuredGeometry,notes:LocalDescription[],obstacles:Box[],measure:PreviewTextMeasure){
 const z=g.zoom||1,placed:MarginEntry[]=[],firstLane=Math.min(...Object.values(g.lanes));
 const x=Math.max(36*z,Math.min(...g.rows.map(row=>row.content.x))-172*z);
 for(const note of [...notes].sort((a,b)=>a.id.localeCompare(b.id))){
  const interval=descriptionInterval(note,g);if(!interval)continue;
  const anchor=interval.target.y+8*z;
  const adjacent=g.rows.filter(row=>row.id===note.after||row.id===note.before);
  const displacement=Math.min(32*z,...adjacent.map(row=>row.h*.4));
  const capacity=Math.floor((firstLane-16*z-x)/z);
  let chosen:MarginEntry|undefined,bestCost=Infinity;
  for(const width of [...new Set([160,140,120,104,capacity])]){
   if(width<80||width>160)continue;
   if(x+width*z>firstLane-16*z)continue;
   const wrapped=wrapPreviewText(note.title,width-12,'400 12px "Callflow Sans",sans-serif',measure,1000).lines;
   if(wrapped.length>3||wrapped.some(line=>measure(line,'400 12px "Callflow Sans",sans-serif')>width-12))continue;
   const height=(14+2+wrapped.length*16+8)*z;
   const naturalY=anchor-height/2;
   // Sample exact pocket edges, not broad vertical roaming. The entry must
   // remain within less than half an adjacent message row of its interval.
   const ys=[naturalY,...[...obstacles,...placed].flatMap(o=>[o.y-height-4*z,o.y+o.height+4*z])];
   for(const y of ys){
    const offset=y-naturalY;if(Math.abs(offset)>displacement)continue;
    const box={x,y,width:width*z,height};
    if(box.y<80*z||box.y+height>g.height-8*z||box.x+box.width>g.width-8*z
      ||[...obstacles,...placed].some(o=>intersects(box,o,4*z)))continue;
    const cost=Math.abs(offset)/z+(wrapped.length-1)*4+(160-width)*.01;
    if(cost<bestCost){chosen={...box,id:note.id,owner:note.lane,lines:wrapped};bestCost=cost;}
   }
  }
  if(chosen)placed.push(chosen);
 }
 // Compact entries must not take space away from a complete title. They retain
 // the same interval, clearance and displacement limit; the reader owns prose.
 for(const note of [...notes].sort((a,b)=>a.id.localeCompare(b.id))){
  if(placed.some(entry=>entry.id===note.id))continue;
  const interval=descriptionInterval(note,g);if(!interval)continue;
  const adjacent=g.rows.filter(row=>row.id===note.after||row.id===note.before);
  const displacement=Math.min(32*z,...adjacent.map(row=>row.h*.4));
  const width=Math.max(80,Math.ceil(measure(`${note.lane} · Note`,'400 12px "Callflow Sans",sans-serif')+12))*z,height=24*z;
  if(x+width>firstLane-16*z)continue;
  const naturalY=interval.target.y+8*z-height/2;
  let chosen:MarginEntry|undefined,bestOffset=Infinity;
  const ys=[naturalY,...[...obstacles,...placed].flatMap(o=>[o.y-height-4*z,o.y+o.height+4*z])];
  for(const y of ys){
   const offset=Math.abs(y-naturalY),box={x,y,width,height};
   if(offset>displacement||offset>=bestOffset||y<80*z||y+height>g.height-8*z||x+width>g.width-8*z
    ||[...obstacles,...placed].some(o=>intersects(box,o,4*z)))continue;
   chosen={...box,id:note.id,owner:note.lane,lines:[],compact:true};bestOffset=offset;
  }
  if(chosen)placed.push(chosen);
 }
 return placed.sort((a,b)=>a.y-b.y||a.id.localeCompare(b.id));
}
