/** Established description study implementation; see baseline-manifest.json. */
export type Box = {x:number;y:number;width:number;height:number};
export type Candidate = Box & {cost:number;leader?:Box;family?:string;choiceKey?:string;side?:'left'|'right'|'gap';
  join?:Box;connections?:Box[];attachment?:{x:number;y:number};nodeText?:{ownerLines:string[];titleLines:string[];titleAxis:number}};
export const connectionBoxes=(candidate:Candidate):Box[]=>candidate.connections??[...(candidate.leader?[candidate.leader]:[]),...(candidate.join?[candidate.join]:[])];
export type DeferredReason = 'anchor-unresolved'|'geometry-pending';
export type PlacementItem = {id:string;candidates:Candidate[];candidatesPruned?:boolean;deferredReason?:DeferredReason};
export type AssignmentQuality = {
  related:(a:PlacementItem,b:PlacementItem)=>boolean;
  pairCost:(a:Candidate,b:Candidate,aId:string,bId:string)=>number;
};
export const intersects = (a:Box,b:Box,gap=0) => a.x < b.x+b.width+gap && b.x < a.x+a.width+gap && a.y < b.y+b.height+gap && b.y < a.y+a.height+gap;

const candidateKey=(c:Candidate)=>JSON.stringify([c.x,c.y,c.width,c.height,c.leader??null,c.join??null,...(c.connections?[c.connections]:[])]);
/** Reserve alternatives across owner sides and widths before spending the remaining budget. */
export function selectCandidateFamilies(candidates:Candidate[],limit=24,previous?:Candidate){
  const keys=new Map<Candidate,string>();
  const key=(candidate:Candidate)=>{
    const known=keys.get(candidate);
    if(known!==undefined)return known;
    const value=candidateKey(candidate);
    keys.set(candidate,value);
    return value;
  };
  const compareCandidates=(a:Candidate,b:Candidate)=>a.cost-b.cost||key(a).localeCompare(key(b))||(a.family??'').localeCompare(b.family??'');
  const byGeometry=new Map<string,Candidate>();
  for(const candidate of candidates){
    const geometry=key(candidate),known=byGeometry.get(geometry);
    if(!known||compareCandidates(candidate,known)<0)byGeometry.set(geometry,candidate);
  }
  const unique=[...byGeometry.values()].sort(compareCandidates);
  const families=new Map<string,Candidate[]>();
  for(const candidate of unique){
    const key=candidate.family??'default',family=families.get(key)??[];
    family.push(candidate);families.set(key,family);
  }
  const groups=[...families.entries()].sort((a,b)=>compareCandidates(a[1][0],b[1][0])||a[0].localeCompare(b[0]));
  const selected:Candidate[]=[];
  // Reserve a newly measured equivalent of the prior choice, never its stale box.
  const retained=previous?.choiceKey?unique.find(c=>c.choiceKey===previous.choiceKey):undefined;
  if(retained&&limit>0)selected.push(retained);
  for(let rank=0;selected.length<Math.max(0,limit);rank++){
    let added=false;
    for(const [,family] of groups)if(family[rank]){
      added=true;
      if(family[rank]!==retained&&selected.length<limit)selected.push(family[rank]);
    }
    if(!added)break;
  }
  return {candidates:selected.sort(compareCandidates),pruned:selected.length<unique.length};
}

const conflicts=(a:Candidate,b:Candidate)=>intersects(a,b,8)||connectionBoxes(a).some(link=>intersects(link,b,3))||
  connectionBoxes(b).some(link=>intersects(link,a,3))||connectionBoxes(a).some(link=>connectionBoxes(b).some(other=>intersects(link,other,3)));
const compareItems=(a:PlacementItem,b:PlacementItem)=>a.candidates.length-b.candidates.length||a.id.localeCompare(b.id);
type State={placed:Record<string,Candidate>;missing:string[];cost:number;sideChanges:number;choiceChanges:number};

/** Connect legal candidates through hard conflicts or opt-in visual relations. */
function conflictComponents(items:PlacementItem[],quality?:AssignmentQuality):PlacementItem[][] {
  const extents=items.map(({candidates})=>{
    let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
    for(const candidate of candidates)for(const box of [candidate,...connectionBoxes(candidate)]){
      left=Math.min(left,box.x);top=Math.min(top,box.y);
      right=Math.max(right,box.x+box.width);bottom=Math.max(bottom,box.y+box.height);
    }
    return candidates.length?{x:left,y:top,width:right-left,height:bottom-top}:null;
  });
  const edges=items.map(()=>new Set<number>());
  for(let i=0;i<items.length;i++)for(let j=i+1;j<items.length;j++){
    const a=extents[i],b=extents[j];
    if(quality?.related(items[i],items[j])||(a&&b&&intersects(a,b,8)&&items[i].candidates.some(a=>items[j].candidates.some(b=>conflicts(a,b))))){
      edges[i].add(j);edges[j].add(i);
    }
  }
  const seen=new Set<number>(),components:PlacementItem[][]=[];
  for(let i=0;i<items.length;i++)if(!seen.has(i)){
    const pending=[i],component:PlacementItem[]=[];seen.add(i);
    for(let cursor=0;cursor<pending.length;cursor++){
      const index=pending[cursor];component.push(items[index]);
      for(const neighbour of edges[index])if(!seen.has(neighbour)){seen.add(neighbour);pending.push(neighbour);}
    }
    components.push(component.sort(compareItems));
  }
  return components;
}

function assignComponent(items:PlacementItem[],limit:number,previous:Record<string,Candidate>,quality?:AssignmentQuality){
  let beamPruned=false;
  const candidatesPruned=items.some(item=>item.candidatesPruned);
  const stateKeys=new WeakMap<Record<string,Candidate>,string>();
  const stateKey=(placed:Record<string,Candidate>)=>{
    const known=stateKeys.get(placed);
    if(known!==undefined)return known;
    const value=JSON.stringify(placed);
    stateKeys.set(placed,value);
    return value;
  };
  let states:State[]=[{placed:{},missing:[],cost:0,sideChanges:0,choiceChanges:0}];
  for(const item of items){
    const next:State[]=[];
    for(const state of states){
      for(const candidate of item.candidates) if(!Object.values(state.placed).some(p=>conflicts(p,candidate))){
        const prior=previous[item.id];
        const pairCost=quality?Object.entries(state.placed).reduce((sum,[id,other])=>sum+quality.pairCost(candidate,other,item.id,id),0):0;
        next.push({placed:{...state.placed,[item.id]:candidate},missing:state.missing,cost:state.cost+candidate.cost+pairCost,
          sideChanges:state.sideChanges+Number(!!prior?.side&&candidate.side!==prior.side),
          choiceChanges:state.choiceChanges+Number(!!prior&&(prior.choiceKey?candidate.choiceKey!==prior.choiceKey:candidateKey(candidate)!==candidateKey(prior)))});
      }
      next.push({...state,missing:[...state.missing,item.id]});
    }
    beamPruned ||= next.length>Math.max(1,limit);
    states=next.sort((a,b)=>a.missing.length-b.missing.length||a.sideChanges-b.sideChanges||a.choiceChanges-b.choiceChanges||a.cost-b.cost||stateKey(a.placed).localeCompare(stateKey(b.placed))).slice(0,Math.max(1,limit));
  }
  return {...states[0],search:{beamPruned,candidatesPruned,exhaustive:!beamPruned&&!candidatesPruned}};
}

/**
 * Bounded assignment per independent conflict component. Unrelated candidates
 * cannot consume one another's beam budget or capacity diagnosis. Exhaustive
 * here describes only the supplied discrete model, never continuous space.
 */
export function assignNotes(items:PlacementItem[], obstacles:Box[], bounds:Box, limit=128, leaderObstacles=obstacles,previous:Record<string,Candidate>={},quality?:AssignmentQuality) {
  const deferred=items.filter(item=>item.deferredReason).sort((a,b)=>a.id.localeCompare(b.id));
  const legal=items.filter(item=>!item.deferredReason).map(item=>({...item,candidates:item.candidates.filter(c=>c.x>=bounds.x&&c.y>=bounds.y&&c.x+c.width<=bounds.x+bounds.width&&c.y+c.height<=bounds.y+bounds.height&&!obstacles.some(o=>intersects(c,o,5))&&!connectionBoxes(c).some(link=>leaderObstacles.some(o=>intersects(link,o,3))))})).sort(compareItems);
  const best:State={placed:{},missing:[],cost:0,sideChanges:0,choiceChanges:0};
  const dispositions:Record<string,'placed'|DeferredReason|'search-incomplete'|'model-infeasible'>={};
  const components=conflictComponents(legal,quality).map(component=>{
    const result=assignComponent(component,limit,previous,quality);
    Object.assign(best.placed,result.placed);best.missing.push(...result.missing);
    best.cost+=result.cost;best.sideChanges+=result.sideChanges;best.choiceChanges+=result.choiceChanges;
    for(const id of Object.keys(result.placed))dispositions[id]='placed';
    for(const id of result.missing)dispositions[id]=result.search.exhaustive?'model-infeasible':'search-incomplete';
    return {ids:component.map(item=>item.id),...result.search};
  });
  for(const item of deferred)dispositions[item.id]=item.deferredReason!;
  const beamPruned=components.some(c=>c.beamPruned),candidatesPruned=components.some(c=>c.candidatesPruned);
  return {...best,missing:[...best.missing,...deferred.map(item=>item.id)],dispositions,
    search:{beamPruned,candidatesPruned,exhaustive:!beamPruned&&!candidatesPruned,components}};
}
