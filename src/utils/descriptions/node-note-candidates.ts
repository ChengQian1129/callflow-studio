/** Established description study implementation; see baseline-manifest.json. */
import {wrapPreviewText,type PreviewTextMeasure} from '../previewLayout';
import type {MeasuredGeometry} from './scene';
import {intersects,type Box,type Candidate} from './page31-layout';

// Shared by measurement and the allocated renderer; borders are overlaid ink.
export const nodeNoteMetrics={paddingX:8,paddingY:4,ownerLine:14,titleLine:18,gap:2,
  ownerFont:'500 11px "Callflow Sans",sans-serif',titleFont:'400 12px "Callflow Sans",sans-serif'};
export type NodeNoteText={ownerLines:string[];titleLines:string[];titleAxis:number};
type NodeInput={lane:string;title:string;after:string|null;before:string|null};
type Context={geometry:MeasuredGeometry;arrowY:Record<string,number>;headerHeight?:number;obstacles:Box[];ink?:Box[]};

export function measureNodeNote(owner:string,title:string,width:number,measure:PreviewTextMeasure,m=nodeNoteMetrics){
  const available=width-m.paddingX*2;
  if(available<=0)return null;
  const wrap=(text:string,font:string)=>text.replace(/\u2028/g,'\n').split('\n')
    .flatMap(part=>wrapPreviewText(part,available,font,measure,1000).lines);
  const ownerLines=wrap(owner,m.ownerFont),titleLines=wrap(title,m.titleFont);
  // No ellipsis or font reduction: oversized entries retain the full reader path.
  if(ownerLines.length>2||titleLines.length>3||[...ownerLines].some(line=>measure(line,m.ownerFont)>available)
    ||titleLines.some(line=>measure(line,m.titleFont)>available))return null;
  return {ownerLines,titleLines,titleAxis:m.paddingY+ownerLines.length*m.ownerLine+m.gap+m.titleLine/2,
    height:m.paddingY*2+ownerLines.length*m.ownerLine+m.gap+titleLines.length*m.titleLine};
}

/** Resolve editorial flow position once; text width and candidate side are not inputs. */
export function resolveNodeAttachment(note:NodeInput,scene:Context){
  const {geometry:g,arrowY}=scene,afterIndex=g.rows.findIndex(row=>row.id===note.after),beforeIndex=g.rows.findIndex(row=>row.id===note.before);
  if(g.lanes[note.lane]===undefined||(note.after&&afterIndex<0)||(note.before&&beforeIndex<0))return null;
  if(afterIndex>=0&&beforeIndex>=0&&beforeIndex!==afterIndex+1)return null;
  if(afterIndex<0&&beforeIndex<0)return null;
  const after=g.rows[afterIndex],before=g.rows[beforeIndex],top=(scene.headerHeight??72)+8;
  const lower=after?(arrowY[after.id]??after.content.y+after.content.height)+6:top;
  const upper=before?(arrowY[before.id]??before.content.y)-6:g.height-8;
  if(lower>upper)return null;
  const inkBottom=after?after.content.y+after.content.height:top;
  const inkTop=before?before.content.y:g.height-8;
  const preferred=after&&before?(inkBottom+inkTop)/2:before?inkTop-8:inkBottom+12;
  const preferredY=Math.max(lower,Math.min(upper,preferred));
  const clearYs=[preferredY,...(scene.ink??[]).flatMap(o=>[o.y-4,o.y+o.height+4])]
    .filter(y=>y>=lower&&y<=upper&&!(scene.ink??[]).some(o=>intersects({x:g.lanes[note.lane],y,width:1,height:1},o,3)))
    .sort((a,b)=>Math.abs(a-preferredY)-Math.abs(b-preferredY)||a-b);
  if(!clearYs.length)return null;
  const y=clearYs[0];
  const spacing=after&&before?before.y-after.y:before?before.h:after.h;
  return {x:g.lanes[note.lane],y,lower,upper,displacement:Math.min(20,spacing*.3)};
}

/** A bounded lateral composition, independent of the signaling renderer and other note kinds. */
export function buildNodeNoteCandidates(note:NodeInput,scene:Context,measure:PreviewTextMeasure,m=nodeNoteMetrics):Candidate[]{
  const point=resolveNodeAttachment(note,scene);if(!point)return [];
  const {geometry:g,obstacles}=scene,top=(scene.headerHeight??72)+8;
  const titleWidth=measure(note.title,m.titleFont),ownerWidth=measure(note.lane,m.ownerFont);
  const natural=Math.ceil(Math.max(titleWidth,ownerWidth))+m.paddingX*2;
  const words=note.title.split(/(?<=\s)/),balanced=words.slice(1).map((_,i)=>Math.max(
    measure(words.slice(0,i+1).join(''),m.titleFont),measure(words.slice(i+1).join(''),m.titleFont),ownerWidth)+m.paddingX*2);
  const balancedWidth=balanced.length?Math.ceil(Math.min(...balanced)):natural;
  const candidates:Candidate[]=[];
  for(const side of ['left','right'] as const)for(const clearance of [16,24]){
    const edge=point.x+(side==='left'?-clearance:clearance);
    // The connection may not travel through another owner's lifeline.
    if(Object.values(g.lanes).some(x=>x>Math.min(edge,point.x)&&x<Math.max(edge,point.x)))continue;
    const capacity=Math.min(320,side==='left'?edge-8:g.width-8-edge);
    const pockets=obstacles.filter(o=>o.y<point.y+38&&o.y+o.height>point.y-30).map(o=>
      side==='left'?edge-(o.x+o.width)-6:o.x-edge-6).filter(width=>width>0&&width<=capacity);
    const widths=[...new Set([Math.min(natural,capacity),Math.min(balancedWidth,capacity),...pockets].map(Math.floor))];
    for(const width of widths){
      const text=measureNodeNote(note.lane,note.title,width,measure,m);if(!text)continue;
      const preferredY=point.y-text.titleAxis;
      const headerShift=Math.max(0,top-preferredY);
      // Include exact block-clearance boundaries, rather than broad vertical roaming.
      const boundaryOffsets=obstacles.flatMap(o=>[o.y-6-text.height-preferredY,o.y+o.height+6-preferredY]);
      const offsets=[...new Set([0,headerShift,-point.displacement,point.displacement,...boundaryOffsets])];
      for(const dy of offsets){
        if(Math.abs(dy)>point.displacement)continue;
        const y=preferredY+dy,titleAxis=y+text.titleAxis;
        if(titleAxis<point.lower||titleAxis>point.upper)continue;
        const x=side==='left'?edge-width:edge;
        candidates.push({x,y,width,height:text.height,side,family:`${side}:${width}`,
          choiceKey:`node:${side}:${clearance}:${width}:${dy===0?'axis':dy===headerShift?'header':dy.toFixed(3)}`,
          attachment:{x:point.x,y:point.y},nodeText:text,
          leader:{x:Math.min(edge,point.x),y:point.y,width:clearance,height:1},
          ...(dy!==0?{join:{x:edge,y:Math.min(point.y,titleAxis),width:1,height:Math.abs(dy)+1}}:{}),
          cost:Math.abs(dy)*2+(clearance-16)*.5+(text.titleLines.length-1)*7+(text.ownerLines.length-1)*10+width*.015});
      }
    }
  }
  return candidates;
}
