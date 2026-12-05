/** Established description study implementation; see baseline-manifest.json. */
import {planPage31,type Page31Scene,type DescriptionPlanContent} from './page31-plan';
import type {Box,Candidate} from './page31-layout';

// Native diagram zoom changes coordinates and text together. Place descriptions
// in the same logical units, then project the result back into canvas pixels.
export function planComposition(scene:Page31Scene,measure:(text:string,font:string)=>number,previous:Record<string,Candidate>,content:DescriptionPlanContent){
 const scale=scene.geometry.zoom||1;
 const box=(b:Box,factor:number):Box=>({x:b.x*factor,y:b.y*factor,width:b.width*factor,height:b.height*factor});
 const logical:Page31Scene={
  ...scene,headerHeight:scene.headerHeight===undefined?undefined:scene.headerHeight/scale,
  geometry:{...scene.geometry,width:scene.geometry.width/scale,height:scene.geometry.height/scale,zoom:1,
   lanes:Object.fromEntries(Object.entries(scene.geometry.lanes).map(([id,x])=>[id,x/scale])),
   rows:scene.geometry.rows.map(row=>({...row,y:row.y/scale,h:row.h/scale,left:row.left/scale,right:row.right/scale,caption:box(row.caption,1/scale),content:box(row.content,1/scale)}))},
  obstacles:scene.obstacles.map(b=>box(b,1/scale)),ink:scene.ink.map(b=>box(b,1/scale)),
  arrowY:Object.fromEntries(Object.entries(scene.arrowY).map(([id,y])=>[id,y/scale])),
 };
 const logicalLayout=planPage31(logical,measure,previous,'anchored',content);
 const candidate=(c:Candidate):Candidate=>({...c,...box(c,scale),
  ...(c.leader?{leader:box(c.leader,scale)}:{}),...(c.join?{join:box(c.join,scale)}:{}),
  ...(c.attachment?{attachment:{x:c.attachment.x*scale,y:c.attachment.y*scale}}:{}),
  ...(c.nodeText?{nodeText:{...c.nodeText,titleAxis:c.nodeText.titleAxis*scale}}:{}),
 });
 const layout={...logicalLayout,placed:Object.fromEntries(Object.entries(logicalLayout.placed).map(([id,c])=>[id,candidate(c)])),
  scope:logicalLayout.scope?{...box(logicalLayout.scope,scale),title:box(logicalLayout.scope.title,scale)}:undefined};
 return {layout,logicalPlaced:logicalLayout.placed,scale};
}
