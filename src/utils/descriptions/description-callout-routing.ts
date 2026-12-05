/** Established description study implementation; see baseline-manifest.json. */
import {intersects,type Box} from './page31-layout';

export type Point={x:number;y:number};
export type CalloutRoute={points:Point[];connections:Box[];attachment:Point;port:'left'|'right'|'top'|'bottom';length:number;turns:number;crowding:number;cost:number};
export const routeSegment=(a:Point,b:Point):Box=>({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.max(.5,Math.abs(a.x-b.x)),height:Math.max(.5,Math.abs(a.y-b.y))});
const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,n));
const key=(p:Point)=>`${p.x.toFixed(3)},${p.y.toFixed(3)}`;

function simplify(input:Point[]):Point[]{
 const points:Point[]=[];
 for(const p of input){
  const previous=points.at(-1);
  if(previous&&Math.abs(previous.x-p.x)<.001&&Math.abs(previous.y-p.y)<.001
     &&((previous.x===p.x&&previous.y===p.y)||key(previous)===key(p)))continue;
  while(points.length>=2){
   const a=points.at(-2)!,b=points.at(-1)!;
   if((a.x===b.x&&b.x===p.x&&(b.y-a.y)*(p.y-b.y)>=0)||(a.y===b.y&&b.y===p.y&&(b.x-a.x)*(p.x-b.x)>=0))points.pop();else break;
  }
  points.push(p);
 }
 return points;
}

// The renderer and routing checks share the same orthogonal polyline model.
export function calloutPath(points:Point[],radius=6){
 if(!points.length)return '';
 let path=`M ${points[0].x} ${points[0].y}`;
 for(let i=1;i<points.length-1;i++){
  const a=points[i-1],b=points[i],c=points[i+1],ab=Math.abs(b.x-a.x)+Math.abs(b.y-a.y),bc=Math.abs(c.x-b.x)+Math.abs(c.y-b.y),r=Math.min(radius,ab/2,bc/2);
  const before={x:b.x-Math.sign(b.x-a.x)*r,y:b.y-Math.sign(b.y-a.y)*r},after={x:b.x+Math.sign(c.x-b.x)*r,y:b.y+Math.sign(c.y-b.y)*r};
  path+=` L ${before.x} ${before.y} Q ${b.x} ${b.y} ${after.x} ${after.y}`;
 }
 const end=points.at(-1)!;return `${path} L ${end.x} ${end.y}`;
}

/** Penalize a sustained parallel near-miss, not just literal intersection. */
export function routeCrowding(points:Point[],obstacles:Box[],reach=18,weight=.5){
 let cost=0;
 for(let i=1;i<points.length;i++){
  const a=points[i-1],b=points[i],horizontal=a.y===b.y;
  const start=horizontal?Math.min(a.x,b.x):Math.min(a.y,b.y);
  const end=horizontal?Math.max(a.x,b.x):Math.max(a.y,b.y);
  const axis=horizontal?a.y:a.x;
  for(const o of obstacles){
   const near=horizontal?o.y:o.x, far=near+(horizontal?o.height:o.width);
   if(near>=axis+reach||far<=axis-reach)continue;
   const along=horizontal?o.x:o.y;
   const overlap=Math.min(end,along+(horizontal?o.width:o.height))-Math.max(start,along);
   // The short final attachment may necessarily share a tight authored gap.
   const length=overlap-(i===points.length-1?10:0);
   if(length<=0)continue;
   const distance=Math.max(near-axis,axis-far,0);
   cost+=length*(1-distance/reach)**2*weight;
  }
 }
 return cost;
}

const routeHistory=new Map<string,CalloutRoute[]>();
const routeHistoryLimit=6000;

export function routeCallout(box:Box,owner:number,interval:{start:number;end:number},ink:Box[],boundaries:Box[],lanes:number[]):CalloutRoute[]{
 const edge=box.x+box.width<owner?box.x+box.width:box.x;
 const left=Math.min(edge,owner)-50,right=Math.max(edge,owner)+50;
 const top=Math.min(box.y,interval.start)-54,bottom=Math.max(box.y+box.height,interval.end)+54;
 const origin=Math.floor(box.y);
 const normalize=({x,y,width,height}:Box):Box=>({x,y:y-origin,width,height});
 // Long vertical rails can span many folds. Their distant ends cannot
 // contribute a channel, attachment, or clearance in this routing window.
 const localBox=({x,y,width,height}:Box):Box=>{
  if(y>=top&&y+height<=bottom)return {x,y:y-origin,width,height};
  const start=Math.max(y,top);
  return {x,y:start-origin,width,height:Math.min(y+height,bottom)-start};
 };
 const boxAtOrigin=normalize(box);
 const intervalAtOrigin={start:interval.start-origin,end:interval.end-origin};
 const nearbyInk=ink.filter(o=>o.x<right&&o.x+o.width>left&&o.y<bottom&&o.y+o.height>top).map(localBox);
 const nearbyBoundaries=boundaries.filter(o=>o.y<bottom&&o.y+o.height>top).map(localBox);
 const identity=JSON.stringify([boxAtOrigin,owner,intervalAtOrigin,nearbyInk,nearbyBoundaries,lanes]);
 let routes=routeHistory.get(identity);
 if(!routes){
  routes=searchCalloutRoutes(boxAtOrigin,owner,intervalAtOrigin,nearbyInk,nearbyBoundaries,lanes);
  if(routeHistory.size>=routeHistoryLimit)routeHistory.delete(routeHistory.keys().next().value!);
 }else routeHistory.delete(identity);
 routeHistory.set(identity,routes);
 const translate=<T extends Point>(p:T):T=>({...p,y:p.y+origin});
 return routes.map(route=>({...route,attachment:translate(route.attachment),points:route.points.map(translate),connections:route.connections.map(translate)}));
}

function searchCalloutRoutes(box:Box,owner:number,interval:{start:number;end:number},ink:Box[],boundaries:Box[],lanes:number[]):CalloutRoute[]{
 const lower=interval.start+5,upper=interval.end-5;if(lower>upper)return [];
 const center=(lower+upper)/2,toRight=box.x+box.width<owner,side=toRight?'right':'left';
 const edge=toRight?box.x+box.width:box.x;
 if(!(toRight||box.x>owner)||lanes.some(x=>x>Math.min(edge,owner)+1&&x<Math.max(edge,owner)-1))return [];
 const corridorStart=Math.max(-Infinity,...lanes.filter(x=>x<Math.min(edge,owner)-1));
 const corridorEnd=Math.min(Infinity,...lanes.filter(x=>x>Math.max(edge,owner)+1));
 const inset=Math.min(12,box.height/3),ports:{point:Point;normal:Point;side:CalloutRoute['port']}[]=[];
 const pushPort=(point:Point,normal:Point,side:CalloutRoute['port'])=>{if(!ports.some(p=>key(p.point)===key(point)))ports.push({point,normal,side});};
 for(const y of [clamp(center,box.y+inset,box.y+box.height-inset),box.y+box.height/2,clamp(box.y+30,box.y+inset,box.y+box.height-inset)])
  pushPort({x:edge,y},{x:toRight?1:-1,y:0},side);
 if(center>=box.y+box.height-4)pushPort({x:toRight?box.x+box.width-12:box.x+12,y:box.y+box.height},{x:0,y:1},'bottom');
 if(center<=box.y+4)pushPort({x:toRight?box.x+box.width-12:box.x+12,y:box.y},{x:0,y:-1},'top');
 const targets=[center,lower,upper,...boundaries.flatMap(o=>[o.y-8,o.y+o.height+8])].filter(y=>y>=lower&&y<=upper);
 const routes=new Map<string,CalloutRoute>();
 for(const targetY of [...new Set(targets)].sort((a,b)=>Math.abs(a-center)-Math.abs(b-center)||a-b).slice(0,5)){
  const target={x:owner,y:targetY},end={x:owner+(toRight?-10:10),y:targetY};
  if(ink.some(o=>intersects({x:owner-1.5,y:targetY-1.5,width:3,height:3},o,2)))continue;
  for(const port of ports){
   const start=port.point,stub={x:start.x+port.normal.x*10,y:start.y+port.normal.y*10};
   const minX=Math.min(stub.x,end.x)-20,maxX=Math.max(stub.x,end.x)+20,minY=Math.min(stub.y,end.y)-24,maxY=Math.max(stub.y,end.y)+24;
   // All ports, targets and channel bends are inside this box. Include the
   // longest clearance radius so local filtering preserves route scores.
   const search={x:minX,y:minY,width:maxX-minX,height:maxY-minY};
   const nearbyInk=ink.filter(o=>intersects(search,o,11));
   const local=nearbyInk.filter(o=>o.x<maxX&&o.x+o.width>minX&&o.y<maxY&&o.y+o.height>minY);
   const channels=(values:number[],min:number,max:number,middle:number)=>[...new Set([middle,...values])].filter(n=>n>=min&&n<=max).sort((a,b)=>Math.abs(a-middle)-Math.abs(b-middle)||a-b).slice(0,4);
   const xs=channels(local.flatMap(o=>[o.x-6,o.x+o.width+6]),minX,maxX,(stub.x+end.x)/2);
   const ys=channels(local.flatMap(o=>[o.y-6,o.y+o.height+6]),minY,maxY,(stub.y+end.y)/2);
   const middles=[[{x:end.x,y:stub.y}],[{x:stub.x,y:end.y}],
    ...xs.map(x=>[{x,y:stub.y},{x,y:end.y}]),...ys.map(y=>[{x:stub.x,y},{x:end.x,y}])];
   // Facing collinear ports can connect directly even when the two nominal
   // 10px stubs overlap. A manufactured reversal must not reject that short
   // straight route; it still passes every normal ink/owner/body check below.
   const paths=[...(port.side===side&&start.y===target.y?[[start,target]]:[]),
    ...middles.map(middle=>[start,stub,...middle,end,target])];
   const examined:Point[][]=[];
   for(const path of paths){
    const points=simplify(path);if(points.length<2)continue;
    if(examined.some(prior=>prior.length===points.length&&prior.every((p,index)=>p.x===points[index].x&&p.y===points[index].y)))continue;
    examined.push(points);
    const next=points[1],last=points.at(-2)!;
    if((next.x-start.x)*port.normal.x+(next.y-start.y)*port.normal.y<=0||last.y!==target.y||(target.x-last.x)*(toRight?1:-1)<=0)continue;
    if(points.some(p=>(toRight?p.x>owner:p.x<owner)||p.x<=corridorStart+3||p.x>=corridorEnd-3))continue;
    if(points.some((p,i)=>i>0&&i<points.length-1&&((p.x-points[i-1].x)*(points[i+1].x-p.x)+(p.y-points[i-1].y)*(points[i+1].y-p.y)<0)))continue;
    const connections=points.slice(1).map((p,i)=>routeSegment(points[i],p));
    // 3px segment clearance covers the <=1.5px deviation of a 6px rounded corner.
    if(connections.some(line=>nearbyInk.some(o=>intersects(line,o,3))))continue;
    const inner={x:box.x+.5,y:box.y+.5,width:box.width-1,height:box.height-1};
    if(connections.some(line=>intersects(line,inner)))continue;
    const length=connections.reduce((n,b)=>n+Math.max(b.width,b.height),0),turns=points.length-2;
    const crowding=routeCrowding(points,boundaries)+routeCrowding(points,nearbyInk,10,.1);
    const cost=length*.12+turns*4+crowding+Math.abs(targetY-center)*.35+(port.side===side?0:2);
    const route={points,connections,attachment:target,port:port.side,length,turns,crowding,cost};
    const k=points.map(key).join(';');if(!routes.has(k)||routes.get(k)!.cost>cost)routes.set(k,route);
   }
  }
 }
 // Keep alternative port/turn families available for joint note assignment.
 const sorted=[...routes].sort(([aKey,a],[bKey,b])=>a.cost-b.cost||aKey.localeCompare(bKey));
 const retained:CalloutRoute[]=[];
 for(const [,route] of sorted)if(!retained.some(r=>r.port===route.port&&r.turns===route.turns&&r.attachment.y===route.attachment.y)){retained.push(route);if(retained.length===8)break;}
 return retained;
}
