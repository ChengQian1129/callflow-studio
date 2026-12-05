/** Established description study implementation; see baseline-manifest.json. */
import {assignNotes,intersects,connectionBoxes,selectCandidateFamilies,type Box,type Candidate,type PlacementItem} from './page31-layout';
import {wrapPreviewText} from '../previewLayout';
import type {MeasuredGeometry} from './scene';
import {measureInlineNote,naturalInlineNoteWidth,type NoteTreatment,type NoteLine} from './page31-note-text';
import {buildNodeNoteCandidates,resolveNodeAttachment,nodeNoteMetrics} from './node-note-candidates';

export type {StudyNote} from './scene';
import type {StudyNote} from './scene';
export type DisplayNote=StudyNote&{display:string;long:boolean};
export type Page31Scene={geometry:MeasuredGeometry;obstacles:Box[];ink:Box[];arrowY:Record<string,number>;headerHeight?:number};
export type DescriptionPlanContent={notes:StudyNote[];targets:string[];scopeTitle?:string;nodeMetrics?:typeof nodeNoteMetrics};

export function planPage31(scene:Page31Scene,measure:(text:string,font:string)=>number,previous:Record<string,Candidate>={},treatment:NoteTreatment='stacked',content:DescriptionPlanContent={notes:[],targets:[]}){
  const {geometry:g,arrowY}=scene;
  const obstacles=[...scene.obstacles];
  // Noninteractive links protect visible ink; note buttons also protect hit areas.
  const leaderObstacles=[...scene.ink];
  const textHeight=(text:string,width:number,bold=false)=>text.replace(/\u2028/g,'\n').split('\n').reduce((n,p)=>n+wrapPreviewText(p,width,`${bold?'500':'400'} 12px "Callflow Sans",sans-serif`,measure,1000).lines.length,0)*18;
  const rows=new Map(g.rows.map(r=>[r.id,r]));
  const scopeRows=content.targets.map(id=>rows.get(id)).filter(r=>r!==undefined);
  let scope:(Box&{title:Box})|undefined;
  if(scopeRows.length>0&&scopeRows.length===content.targets.length){
    const x=Math.min(...scopeRows.map(r=>r.content.x))-14,right=Math.max(...scopeRows.map(r=>r.content.x+r.content.width))+14;
    const labelHeight=20;
    const y=Math.min(...scopeRows.map(r=>r.content.y))-labelHeight-14,bottom=Math.max(...scopeRows.map(r=>r.content.y+r.content.height))+10;
    const titleWidth=content.scopeTitle?Math.ceil(measure(content.scopeTitle,'500 12px "Callflow Sans",sans-serif'))+18:196;
    scope={x,y,width:right-x,height:bottom-y,title:{x:x+1,y:y+1,width:Math.min(titleWidth,right-x-2),height:labelHeight}};
    obstacles.push(scope.title,{x,y,width:1,height:bottom-y},{x:right-1,y,width:1,height:bottom-y},{x,y:bottom-1,width:right-x,height:1});
    leaderObstacles.push(scope.title);
  }
  const display:Record<string,DisplayNote>={};
  const items:PlacementItem[]=content.notes.map(note=>{
    const after=note.after?rows.get(note.after):undefined,before=note.before?rows.get(note.before):undefined;
    const long=note.text.length>150,displayText=note.title;
    display[note.id]={...note,display:displayText,long};
    const lane=g.lanes[note.lane];
    if(lane===undefined||(note.after&&!after)||(note.before&&!before)) return {id:note.id,candidates:[],deferredReason:'geometry-pending' as const};
    if(note.kind==='note'&&treatment==='anchored'){
      const perimeter=scope?[{x:scope.x,y:scope.y,width:1,height:scope.height},{x:scope.x+scope.width-1,y:scope.y,width:1,height:scope.height},
        {x:scope.x,y:scope.y+scope.height-1,width:scope.width,height:1},scope.title]:[];
      const nodeScene={...scene,obstacles,ink:[...leaderObstacles,...perimeter]};
      if(!resolveNodeAttachment(note,nodeScene))return {id:note.id,candidates:[],deferredReason:'anchor-unresolved' as const};
      const candidates=buildNodeNoteCandidates(note,nodeScene,measure,content.nodeMetrics)
        .filter(c=>c.x>=8&&c.y>=(scene.headerHeight??72)+8&&c.x+c.width<=g.width-8&&c.y+c.height<=g.height-8
          &&!obstacles.some(o=>intersects(c,o,5))&&!connectionBoxes(c).some(link=>nodeScene.ink.some(o=>intersects(link,o,3))));
      const selected=selectCandidateFamilies(candidates,24,previous[note.id]);
      return {id:note.id,candidates:selected.candidates,candidatesPruned:selected.pruned};
    }
    const anchorY=after?after.y+after.h-13:before?before.y+10:90;
    const inline=note.kind==='note'&&treatment==='inline';
    const natural=inline?naturalInlineNoteWidth(note.lane,displayText,measure):Math.min(240,Math.max(160,Math.ceil(measure(displayText,'500 12px "Callflow Sans",sans-serif'))+36));
    // A procedure reference has a gap anchor, not a lane-wide enclosing scope.
    // Size its entry from the unchanged title while respecting its authored span.
    const referenceEnd=g.lanes[note.endLane??'']??lane+420;
    const referenceSpan=Math.abs(referenceEnd-lane)-26;
    const widths=note.kind==='reference'
      ?[Math.min(referenceSpan,Math.max(220,Math.ceil(measure(displayText,'500 12px "Callflow Sans",sans-serif'))+36))]
      :inline?[natural,160,208,240,280]:[natural,208,240];
    const candidates:Candidate[]=[];
    for(const width of widths){
      const height=inline?measureInlineNote(note.lane,displayText,width,measure).height:textHeight(displayText,width-34,true)+(note.kind==='reference'?2:28);
      if(note.kind==='reference'){
        const afterArrowY=note.after?arrowY[note.after]:undefined;
        const floor=afterArrowY!==undefined?afterArrowY+6:anchorY;
        const ceiling=before?before.caption.y-5:floor+60;
        for(const [index,y] of [floor,ceiling-height].entries()) if(y>=floor&&y+height<=ceiling)
          candidates.push({x:Math.min(lane,referenceEnd)+8,y,width,height,cost:Math.abs(y-anchorY),side:'gap',choiceKey:`gap:${index}:${width}`});
        continue;
      }
      // Only lateral candidates tethered to the actual owner. Neighbouring
      // lanes are no longer interchangeable empty slots.
      const xs=(inline?[16,22,48,72]:[22,48,72]).flatMap(clearance=>[lane-width-clearance,lane+clearance]);
      const textAxis=inline?16:height/2;
      for(const x of xs) for(const dy of [-54,-36,-18,0,18,36,54,72]) for(const attach of [6,textAxis,height-6]){
        // Text in one authored interval shares its first-line axis. Wrapping
        // adds space below that line rather than staggering neighboring labels.
        const y=anchorY-textAxis+dy;
        const dx=Math.abs(x+width/2-lane);
        const edge=x<lane?x+width:lane;
        const leader={x:edge,y:y+attach,width:Math.abs((x<lane?lane:x)-edge),height:1};
        const side=x<lane?'left':'right',clearance=Math.round(x<lane?lane-x-width:x-lane);
        candidates.push({x:Math.round(x*2)/2,y:Math.round(y*2)/2,width,height,family:`${side}:${width}`,side,
          choiceKey:`${side}:${clearance}:${width}:${dy}:${attach}`,
          leader,cost:Math.abs(dy)*1.5+Math.abs(width-natural)*.15+dx*.03+Math.abs(attach-textAxis)*.05});
      }
    }
    const legal=candidates.filter(c=>c.x>=8&&c.y>=80&&c.x+c.width<=g.width-8&&c.y+c.height<=g.height-8&&!obstacles.some(o=>intersects(c,o,5))&&!(c.leader&&leaderObstacles.some(o=>intersects(c.leader!,o,3))))
      .sort((a,b)=>a.cost-b.cost||a.x-b.x||a.y-b.y);
    const selected=selectCandidateFamilies(legal,24,previous[note.id]);
    return {id:note.id,candidates:selected.candidates,candidatesPruned:selected.pruned};
  });
  const assignment=assignNotes(items,obstacles,{x:8,y:80,width:g.width-16,height:g.height-88},128,leaderObstacles,previous);
  const noteLines:Record<string,NoteLine[]>={};
  if(treatment==='inline')for(const [id,box] of Object.entries(assignment.placed))
    if(display[id].kind==='note')noteLines[id]=measureInlineNote(display[id].lane,display[id].display,box.width,measure).lines;
  return {...assignment,display,scope,obstacles,noteLines};
}
