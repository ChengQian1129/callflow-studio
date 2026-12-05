/** Established description study implementation; see baseline-manifest.json. */
type Span={start:number;end:number};
type Reveal={scroll:number;size:number;maxScroll:number;leading?:number;padding?:number;target:Span;context?:Span;whenOutside?:'nearest'|'center'};

// Coordinates are measured scroll-content pixels, including native zoom once.
// The description takes priority; include adjacent signaling only when it fits.
export function revealDescriptionAxis({scroll,size,maxScroll,leading=0,padding=20,target,context,whenOutside='nearest'}:Reveal){
 const available=Math.max(1,size-leading-padding*2);
 const combined=context?{start:Math.min(target.start,context.start),end:Math.max(target.end,context.end)}:target;
 const span=combined.end-combined.start<=available?combined:target;
 const low=scroll+leading+padding,high=scroll+size-padding;
 let next=scroll;
 if(span.end-span.start>available||span.start<low)next=span.start-leading-padding;
 else if(span.end>high)next=span.end-size+padding;
 if(next!==scroll&&whenOutside==='center'&&span.end-span.start<=available)
  next=(span.start+span.end)/2-leading-padding-available/2;
 return Math.max(0,Math.min(maxScroll,next));
}
