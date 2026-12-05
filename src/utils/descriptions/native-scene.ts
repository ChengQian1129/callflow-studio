import type {createPreviewLayout,PreviewTextMeasure} from '../previewLayout';
import type {Page31Scene} from './page31-plan';
import type {Bounds} from './scene';

/** All native rows, including virtualized rows. Description planning never
 * changes the signaling layout or depends on which rows happen to be mounted. */
export function nativeDescriptionScene(layout:ReturnType<typeof createPreviewLayout>,timelineTop:number,
 measure:PreviewTextMeasure,family='"Callflow Sans", sans-serif',laneIds?:readonly string[],endpoints?:Map<string,readonly [string,string]>,zoom=1):Page31Scene {
 const lanes:Record<string,number>={};
 laneIds?.forEach((id,i)=>{lanes[id]=layout.centers[i];});
 const ink:Bounds[]=[],obstacles:Bounds[]=[],arrowY:Record<string,number>={};
 const rows=layout.rows.map((r,i)=>{
  const pair=endpoints?.get(r.id);
  if(pair&&!laneIds){lanes[pair[0]]=r.source;lanes[pair[1]]=r.target;}
  const y=timelineTop+layout.offsets[i],titleWidth=Math.min(r.boxWidth,Math.max(...r.title.lines.map(t=>measure(t,`500 ${r.titleSize}px ${family}`)))+layout.numberGutter+12);
  const caption={x:r.boxLeft+(r.boxWidth-titleWidth)/2,y:y+8,width:titleWidth,height:r.title.lines.length*r.titleLineHeight};
  const left=Math.min(r.arrowLeft,r.boxLeft),right=Math.max(r.arrowLeft+r.arrowWidth,r.boxLeft+r.boxWidth);
  const bottom=r.annotationText?r.annotationTop+r.annotationText.lines.length*layout.annotationLineHeight:r.arrowY+(r.self?18:0);
  const content={x:left,y:y+8,width:right-left,height:Math.max(caption.height,bottom-8)};
  const hitLeft=Math.min(r.arrowLeft-8,r.boxLeft),hitRight=Math.max(r.arrowLeft+r.arrowWidth+8,r.boxLeft+r.boxWidth);
  const hit={x:hitLeft,y,width:hitRight-hitLeft,height:r.height-4};
  if(r.beforeHeight)obstacles.push({x:0,y:y-r.beforeHeight,width:layout.canvasWidth,height:r.beforeHeight});
  if(r.kind==='message-group'){
   const header={x:0,y,width:layout.canvasWidth,height:r.height};
   ink.push(header);obstacles.push(header);arrowY[r.id]=y+r.height/2;
   return {id:r.id,y,h:r.height,left,right,caption:content,content:{x:left,y:y+8,width:right-left,height:r.height-16},groupHeaderTop:y,descriptionLeadHeight:r.descriptionLeadHeight};
  }
  if(r.kind==='message') {
   ink.push(caption,{x:r.arrowLeft,y:y+r.arrowY-.75,width:Math.max(1,r.arrowWidth),height:r.self?19.5:1.5});
   if(r.annotationText)for(const [line,t] of r.annotationText.lines.entries()){
    const width=Math.min(r.boxWidth,measure(t,`400 ${layout.annotationSize}px ${family}`)+8*zoom);
    ink.push({x:r.boxLeft+(r.boxWidth-width)/2,y:y+r.annotationTop+line*layout.annotationLineHeight,width,height:layout.annotationLineHeight});
   }
  }else ink.push(hit);
  obstacles.push(hit);arrowY[r.id]=y+r.arrowY;
  return {id:r.id,y,h:r.height,left:r.arrowLeft,right:r.arrowLeft+r.arrowWidth,caption,content,groupHeaderTop:r.beforeHeight?y-r.beforeHeight:undefined,descriptionLeadHeight:r.descriptionLeadHeight};
 });
 return {geometry:{zoom,width:layout.canvasWidth,height:Math.max(timelineTop+layout.totalHeight+40*zoom,600),lanes,rows},
  ink,obstacles:[...obstacles,...ink],arrowY,headerHeight:layout.headerHeight};
}
