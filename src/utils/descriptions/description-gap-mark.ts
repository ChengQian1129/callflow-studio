/** Established description study implementation; see baseline-manifest.json. */
import type {Box} from './page31-layout';
import type {Point} from './description-callout-routing';

/** One caption-facing mark for rendering and clearance; callers add stroke clearance.
 * Ownerless gaps use a thin interval bracket; participant-bound gaps retain the
 * original point-facing hook so the two meanings remain visually distinct.
 */
export function descriptionGapMark(gap:{x:number;width:number;route:{attachment:Point};interval?:{start:number;end:number};participant?:string},zoom:number,minimumInkExtent=1){
 const {x,y}=gap.route.attachment,side=gap.x+gap.width/2<x?'left':'right',sign=side==='left'?-1:1;
 if(gap.participant===undefined&&gap.interval){
  // Native ink bounds retain a minimum CSS pixel when the diagram shrinks.
  // Preserve the same three scaled pixels of clearance at the bracket ends.
  // Normalized candidate callers supply 1 / zoom for the same physical pixel.
  const inset=3*zoom+Math.max(minimumInkExtent,zoom),top=gap.interval.start+inset,bottom=gap.interval.end-inset;
  // Keep the short-gap fallback identical at equivalent fractional zooms.
  if(bottom-top>4*zoom+1e-6*zoom){
   const tip=x+sign*5*zoom;
   return {side,kind:'interval' as const,box:{x:Math.min(x,tip),y:top,width:Math.abs(tip-x),height:bottom-top},path:`M ${tip} ${top} H ${x} V ${bottom} H ${tip}`};
  }
 }
 const tip=x+sign*3*zoom,corner=x+sign*zoom,top=y-4*zoom,bottom=y+4*zoom;
 const box:Box={x:Math.min(x,tip),y:top,width:3*zoom,height:8*zoom};
 return {side,kind:'point' as const,box,path:`M ${tip} ${top} H ${corner} Q ${x} ${top} ${x} ${top+zoom} V ${bottom-zoom} Q ${x} ${bottom} ${corner} ${bottom} H ${tip}`};
}
