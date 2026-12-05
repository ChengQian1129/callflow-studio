import type {Page31Scene} from './page31-plan';
import type {Bounds} from './scene';

/** The old readPreview/readDescriptionScene DOM measurement, now shared with
 * native Preview. Full layout supplies only rows not yet mounted; measured
 * native ink/hit boxes take precedence and never modify signaling geometry. */
export function readDescriptionScene(canvas:HTMLElement,fallback:Page31Scene):Page31Scene {
 const base=canvas.getBoundingClientRect();
 const header=canvas.querySelector('[data-preview-lane]')?.parentElement?.getBoundingClientRect();
 const withHeader=header?.height&&header.height!==fallback.headerHeight?{...fallback,headerHeight:header.height}:fallback;
 if(!canvas.clientWidth||!base.width||!base.height||Math.abs(base.width-fallback.geometry.width)>1)return withHeader;
 const relative=(element:Element):Bounds=>{
  const r=element.getBoundingClientRect();
  return {x:r.left-base.left,y:r.top-base.top,width:Math.max(1,r.width),height:Math.max(1,r.height)};
 };
 const measured=new Map<string,Page31Scene['geometry']['rows'][number]>(),ink:Bounds[]=[],hits:Bounds[]=[],arrowY={...fallback.arrowY};
 const known=new Map(fallback.geometry.rows.map(row=>[row.id,row]));
 canvas.querySelectorAll<HTMLElement>('[data-preview-step-id]').forEach(element=>{
  const id=element.dataset.previewStepId!;
  if(!known.has(id)||!element.querySelector('.preview-message-hit-area'))return;
  const rect=relative(element),caption=element.querySelector('.preview-message-caption'),name=element.querySelector('.preview-message-name');
  const expected=known.get(id)!;
  // A transitioning row (or a non-layout test host) has no stable DOM receipt yet.
  if(Math.abs(rect.y-expected.y)>1||Math.abs(rect.height-expected.h)>1)return;
  const marks=[...element.querySelectorAll('.preview-message-caption,.preview-message-annotation,svg>line,svg>path')].map(relative);
  if(!marks.length)return;
  const left=Math.min(...marks.map(b=>b.x)),right=Math.max(...marks.map(b=>b.x+b.width));
  const top=Math.min(...marks.map(b=>b.y)),bottom=Math.max(...marks.map(b=>b.y+b.height));
  measured.set(id,{...expected,y:rect.y,h:rect.height,left,right,caption:relative(name??caption??element),content:{x:left,y:top,width:right-left,height:bottom-top}});
  element.querySelectorAll('.preview-message-hit-area').forEach(hit=>hits.push(relative(hit)));
  element.querySelectorAll('.preview-message-caption>div,svg>line,svg>path').forEach(mark=>ink.push(relative(mark)));
  element.querySelectorAll('.preview-message-annotation .preview-label-line').forEach(line=>{
   const range=document.createRange();range.selectNodeContents(line);
   for(const r of range.getClientRects())if(r.width&&r.height)ink.push({x:r.left-base.left-4*fallback.geometry.zoom,y:r.top-base.top,width:r.width+8*fallback.geometry.zoom,height:r.height});
  });
  const line=element.querySelector('svg>line');if(line)arrowY[id]=relative(line).y;
 });
 if(!measured.size)return withHeader;
 const rows=[...measured.values()];
 const unmounted=(box:Bounds)=>!rows.some(row=>box.y>=row.y-.001&&box.y<row.y+row.h-.001);
 const lanes={...fallback.geometry.lanes};
 canvas.querySelectorAll<HTMLElement>('[data-preview-lane]').forEach(element=>{
  if(!(element.dataset.previewLane! in lanes))return;
  const rect=relative(element);lanes[element.dataset.previewLane!]=rect.x+rect.width/2;
 });
 return {...fallback,geometry:{...fallback.geometry,width:base.width,height:base.height,lanes,
   rows:fallback.geometry.rows.map(row=>measured.get(row.id)??row)},
  arrowY,headerHeight:header?.height??fallback.headerHeight,
  ink:[...fallback.ink.filter(unmounted),...ink],obstacles:[...fallback.obstacles.filter(unmounted),...hits,...ink]};
}
