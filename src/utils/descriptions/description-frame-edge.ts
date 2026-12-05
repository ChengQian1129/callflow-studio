/** Established description study implementation; see baseline-manifest.json. */
import {intersects,type Box} from './page31-layout';
import {routeSegment,type Point} from './description-callout-routing';

/** Only a perpendicular passage through the middle of a plain frame edge.
 * Titles, rails, caps and native ink never enter this allowlist. Keep rounded
 * bends and endpoints away from the crossing, and reject repeated passages.
 */
export function frameEdgeCrossings(points:Point[],edges:Box[],zoom=1):Point[]|null{
 const crossings:Point[]=[];
 for(const edge of edges){
  const horizontal=edge.width>edge.height,axis=horizontal?edge.y+edge.height/2:edge.x+edge.width/2;
  let count=0;
  for(let i=1;i<points.length;i++){
   const a=points[i-1],b=points[i],segmentHorizontal=a.y===b.y;
   if(a.x!==b.x&&a.y!==b.y)return null;
   const segment=routeSegment(a,b);
   if(segmentHorizontal===horizontal){
    if(intersects(segment,edge,4*zoom))return null;
    continue;
   }
   if(!intersects(segment,edge,0))continue;
   const from=horizontal?a.y:a.x,to=horizontal?b.y:b.x,along=horizontal?a.x:a.y;
   const edgeStart=horizontal?edge.x:edge.y,edgeEnd=edgeStart+(horizontal?edge.width:edge.height);
   if(axis<=Math.min(from,to)||axis>=Math.max(from,to)
    ||Math.min(Math.abs(from-axis),Math.abs(to-axis))<8*zoom
    ||along<edgeStart+8*zoom||along>edgeEnd-8*zoom||++count>1)return null;
   crossings.push(horizontal?{x:along,y:axis}:{x:axis,y:along});
  }
 }
 return crossings.length<=2?crossings:null;
}
