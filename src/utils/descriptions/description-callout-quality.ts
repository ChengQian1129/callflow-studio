/** Established description study implementation; see baseline-manifest.json. */
import type {Box,Candidate,PlacementItem,AssignmentQuality} from './page31-layout';
import {routeCrowding,type Point} from './description-callout-routing';

/** Shape preferences are soft costs in logical units, independent of topology.
 * Content and available space decide dimensions; no uniform card size is imposed.
 */
export function calloutShapeCost(width:number,height:number,lineWidths:number[]){
 const aspect=width/height,max=Math.max(1,...lineWidths),last=lineWidths.at(-1)??0;
 const silhouette=Math.max(0,aspect-3.4)**2*4+Math.max(0,1.8-aspect)**2*12;
 const raggedness=lineWidths.reduce((sum,w)=>sum+((max-w)/max)**2,0)*4;
 const orphan=lineWidths.length>1&&last<max*.28?8:0;
 return silhouette+width*height/1200+(lineWidths.length-1)*5+raggedness+orphan;
}

/** A border almost coincident with a passive lifeline reads as an attachment.
 * Keep this soft: dense diagrams still need readable notes across passive lanes.
 * Inputs are logical coordinates, so the preference is unchanged by zoom.
 */
export function calloutLaneCost(box:Box,lanes:Record<string,number>,owner:string){
 return Object.entries(lanes).reduce((cost,[name,x])=>{
  if(name===owner)return cost;
  const crossed=x>box.x-4&&x<box.x+box.width+4;
  const edgeDistance=Math.min(Math.abs(x-box.x),Math.abs(x-box.x-box.width));
  return cost+(crossed?4:0)+Math.max(0,1-edgeDistance/12)**2*12;
 },0);
}

const separation=(a:Box,b:Box)=>Math.hypot(Math.max(0,a.x-b.x-b.width,b.x-a.x-a.width),Math.max(0,a.y-b.y-b.height,b.y-a.y-a.height));
type Routed=Candidate&{points?:Point[]};

// A visual near-miss is not an occlusion. Keep clearance soft so a crowded
// scene can retain every readable note instead of dropping one to meet padding.
export function calloutPairCost(a:Routed,b:Routed,sameInterval=false){
 const breathing=Math.max(0,1-separation(a,b)/24)**2*28;
 const alignment=sameInterval?Math.min(5,Math.min(Math.abs(a.y-b.y),Math.abs(a.y+a.height/2-b.y-b.height/2))*.16):0;
 return breathing+alignment+(a.points?routeCrowding(a.points,[b],14,.12):0)+(b.points?routeCrowding(b.points,[a],14,.12):0);
}

export function calloutAssignmentQuality(notes:{id:string;after:string|null;before:string|null}[]):AssignmentQuality{
 const byId=new Map(notes.map(note=>[note.id,note]));
 const same=(a:string,b:string)=>{const x=byId.get(a),y=byId.get(b);return !!x&&!!y&&x.after===y.after&&x.before===y.before;};
 const envelope=(item:PlacementItem):Box|null=>{
  if(!item.candidates.length)return null;
  const boxes=item.candidates.flatMap(c=>[c,...(c.connections??[])]);
  const x=Math.min(...boxes.map(b=>b.x)),y=Math.min(...boxes.map(b=>b.y));
  return {x,y,width:Math.max(...boxes.map(b=>b.x+b.width))-x,height:Math.max(...boxes.map(b=>b.y+b.height))-y};
 };
 const envelopes=new Map<PlacementItem,Box|null>();
 const extent=(item:PlacementItem)=>{if(!envelopes.has(item))envelopes.set(item,envelope(item));return envelopes.get(item)!;};
 return {
  related:(a,b)=>{const x=extent(a),y=extent(b);return !!x&&!!y&&(same(a.id,b.id)||separation(x,y)<24);},
  pairCost:(a,b,aId,bId)=>calloutPairCost(a,b,same(aId,bId)),
 };
}
