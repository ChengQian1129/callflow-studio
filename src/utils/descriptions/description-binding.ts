/** Established description study implementation; see baseline-manifest.json. */
/** Output-only description identity. Geometry never invents a parent or owner. */
export type DescriptionBinding =
 | {kind:'range';targets:readonly string[]}
 | {kind:'point';after:string|null;before:string|null;participant?:string;allowNonAdjacent?:boolean;sourceKey?:string}
 | {kind:'context';owner:string};
export type ResolvedBinding={key:string;position:number;first:number;last:number;kind:DescriptionBinding['kind']};

export function resolveBinding(binding:DescriptionBinding,steps:readonly string[]):ResolvedBinding|null{
 if(new Set(steps).size!==steps.length)return null;
 if(binding.kind==='context')return {key:JSON.stringify(['context',binding.owner]),position:-1,first:-1,last:-1,kind:binding.kind};
 if(binding.kind==='range'){
  if(!binding.targets.length||new Set(binding.targets).size!==binding.targets.length)return null;
  const indices=binding.targets.map(id=>steps.indexOf(id)).sort((a,b)=>a-b);
  if(indices[0]<0||indices.some((n,i)=>i>0&&n!==indices[i-1]+1))return null;
  return {kind:binding.kind,first:indices[0],last:indices.at(-1)!,position:indices[0],
   key:JSON.stringify(['range',indices.map(i=>steps[i])])};
 }
 const after=binding.after===null?-1:steps.indexOf(binding.after),before=binding.before===null?-1:steps.indexOf(binding.before);
 if((binding.after!==null&&after<0)||(binding.before!==null&&before<0)||(after<0&&before<0)
  ||(after>=0&&before>=0&&(before<=after||(!binding.allowNonAdjacent&&before!==after+1))))return null;
 return {kind:binding.kind,first:after>=0?after:before,last:before>=0?before:after,
  position:after>=0?after+.5:before-.5,
  key:JSON.stringify(['point',binding.after,binding.before,binding.participant??null,...(binding.sourceKey?[binding.sourceKey]:[])])};
}

/** Reader/index context comes from the authored binding, not its visual style. */
export function descriptionBindingLabel(binding:DescriptionBinding,steps:readonly string[]):string{
 const anchor=resolveBinding(binding,steps);if(!anchor)return 'Unresolved position';
 if(binding.kind==='context')return 'Procedure context';
 if(binding.kind==='range')return anchor.first===anchor.last?`Message ${anchor.first+1}`:`Messages ${anchor.first+1}–${anchor.last+1}`;
 const position=binding.after!==null&&binding.before!==null?`Between messages ${anchor.first+1}–${anchor.last+1}`
  :binding.after!==null?`After message ${anchor.first+1}`:`Before message ${anchor.last+1}`;
 return binding.participant?`${binding.participant} · ${position}`:position;
}

/** Source/editor order is preserved at equal positions; unresolved entries stay reachable. */
export function orderDescriptions<T>(items:readonly T[],steps:readonly string[],binding:(item:T)=>DescriptionBinding):T[]{
 return items.map((item,index)=>({item,index,position:resolveBinding(binding(item),steps)?.position??Infinity}))
  .sort((a,b)=>a.position-b.position||a.index-b.index).map(entry=>entry.item);
}

export function groupExactBindings<T>(items:readonly T[],steps:readonly string[],binding:(item:T)=>DescriptionBinding):T[][]{
 const groups=new Map<string,T[]>();
 items.forEach((item,index)=>{
  const key=resolveBinding(binding(item),steps)?.key??`unresolved:${index}`;
  const group=groups.get(key);if(group)group.push(item);else groups.set(key,[item]);
 });
 return [...groups.values()];
}
