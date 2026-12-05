import React,{useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {FileText,Files} from 'lucide-react';
import type {Snapshot} from '../../utils/descriptions/scene';
import {descriptionEntryWidth,relationshipBands,relationshipRailBox,relationshipRangeCaps,relationshipRangeTitleLink,type planRelationshipRanges,type RelationshipDescription} from '../../utils/descriptions/description-relations-plan';
import {descriptionRangePalette as palette} from '../../utils/descriptionRangePalette';

export function DescriptionRangeLayer({host,composition,notes,selected,preview,onOpen,readerId='relation-reader',paintBackplates=true,entryProps,selectedIds,previewIds,compactEntries=false,singleStep}:{host:React.RefObject<HTMLDivElement>;composition:{snapshot:Snapshot;ranges:ReturnType<typeof planRelationshipRanges>};notes:RelationshipDescription[];selected:string|null;preview:string|null;selectedIds?:readonly string[];previewIds?:readonly string[];readerId?:string;paintBackplates?:boolean;entryProps?:(id:string)=>React.ButtonHTMLAttributes<HTMLButtonElement>;compactEntries?:boolean;singleStep?:(id:string)=>boolean;onOpen:(note:RelationshipDescription,trigger:HTMLButtonElement)=>void}){
 const {snapshot}=composition;
 const ranges=composition.ranges.ranges.filter(range=>notes.some(note=>note.id===range.id));
 const layerRef=useRef<HTMLDivElement>(null);
 const [view,setView]=useState({x:0,y:0,top:0,bottom:0,right:0});
 useLayoutEffect(()=>{
  if(!ranges.length)return;
  const root=host.current!,canvas=snapshot.canvas,scroller=canvas.closest<HTMLElement>('.callflow-diagram-scroll')!;
  const update=()=>{
   const r=root.getBoundingClientRect(),layer=layerRef.current?.getBoundingClientRect()??r,c=canvas.getBoundingClientRect(),s=scroller.getBoundingClientRect();
   const header=canvas.querySelector<HTMLElement>('[data-preview-lane]')?.parentElement?.getBoundingClientRect();
   const next={x:c.left-layer.left,y:c.top-layer.top,top:Math.max(0,Math.max(r.top,s.top,header?.bottom??s.top)-layer.top+2),bottom:Math.min(layer.height,Math.min(r.bottom,s.bottom)-layer.top-3),right:Math.max(0,layer.right-Math.min(r.right,s.right))};
   setView(old=>JSON.stringify(old)===JSON.stringify(next)?old:next);return JSON.stringify(next);
  };
  let frame=0,last='',stable=0;
  const settle=()=>{const key=update();stable=key===last?stable+1:0;last=key;
   if(stable<3||root.getAnimations?.({subtree:true}).some(a=>a.playState==='running'||a.pending))frame=requestAnimationFrame(settle);};
  const schedule=()=>{cancelAnimationFrame(frame);stable=0;frame=requestAnimationFrame(settle);};
  const mutation=new MutationObserver(records=>{if(records.some(r=>!(r.target as Element).closest?.('[data-study-ink]')))schedule();});
  mutation.observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:['class','style','data-mobile-pane']});
  const resize=typeof ResizeObserver==='function'?new ResizeObserver(schedule):undefined;resize?.observe(root);resize?.observe(canvas);resize?.observe(scroller);
  root.addEventListener('scroll',update,true);window.addEventListener('resize',schedule);update();
  return()=>{cancelAnimationFrame(frame);mutation.disconnect();resize?.disconnect();root.removeEventListener('scroll',update,true);window.removeEventListener('resize',schedule);};
 },[snapshot,host,!!ranges.length]);
 const washId=preview??selected;
 const focused=(id:string)=>preview!==null?(previewIds?.includes(id)??preview===id):(selectedIds?.includes(id)??selected===id);
 const scopeVisible=(id:string)=>!singleStep?.(id)&&(!compactEntries||focused(id));
 const visibleRanges=ranges.filter(range=>scopeVisible(range.id));
 const bands=relationshipBands(visibleRanges,washId),frameLeft=Math.min(...visibleRanges.map(r=>r.x));
 const surfaceHost=snapshot.canvas.querySelector('[data-preview-lane-motion^="line:"]')?.parentElement;
 const visibleSetTitles = new Set<string>();
 // This native z-0 context contains the lifelines; range paper must sit behind them.
 return createPortal(<>
  {paintBackplates&&<style data-study-ink="relation-paper">{snapshot.geometry.rows.map((row,index)=>{
   const covering=visibleRanges.filter(range=>range.first<=index&&range.last>=index),chosen=covering.find(range=>range.id===washId)??covering[0];
   return chosen?`.relation-study [data-preview-step-id="${row.id}"] .preview-message-caption>div,.relation-study [data-preview-step-id="${row.id}"] .preview-message-annotation>span{background-color:${palette[chosen.color].paper}}`:'';
  }).join('\n')}</style>}
  {surfaceHost&&visibleRanges.length>0&&createPortal(<div data-study-ink="relation-surfaces" aria-hidden="true" style={{position:'absolute',inset:0,zIndex:-1,clipPath:`inset(0 0 0 ${Math.max(0,frameLeft-view.x)}px)`,pointerEvents:'none'}}>{bands.map(b=><div key={`${b.x}:${b.y}`} data-range-members={b.members.join(',')} data-description-surface="true" style={{position:'absolute',left:b.x,top:b.y,width:b.width,height:b.height,background:palette[b.color].paper,pointerEvents:'none'}}/>)}</div>,surfaceHost)}
  <div ref={layerRef} className="relation-range-viewport" data-study-ink="relation-ranges" style={{clipPath:`inset(${view.top}px ${view.right}px ${Math.max(0,(host.current?.clientHeight??0)-view.bottom)}px 0)`}}>
   {ranges.map(range=>{
    const note=notes.find(n=>n.id===range.id)!,p=palette[range.color],top=range.y+view.y,right=range.x+range.width+view.x;
    const nativeProps=entryProps?.(range.id) as (React.ButtonHTMLAttributes<HTMLButtonElement>&{'data-description-entry'?:string;'data-description-count'?:number;'data-kind'?:string})|undefined;
    const isSelected=selectedIds?selectedIds.includes(range.id):selected===range.id;
    const isPreview=previewIds?previewIds.includes(range.id):preview===range.id;
    const rail=relationshipRailBox(range),titleTop=range.title.y+view.y;
    const outside=range.title.x>=range.x+range.width,titleLeft=range.title.x+view.x;
    const titleWidth=Math.min(range.title.width,outside||range.titleAnchored?Infinity:right-titleLeft-16,(host.current?.clientWidth??0)-view.right-titleLeft-12);
    const setId = nativeProps?.['data-kind'] === 'set' ? nativeProps['data-description-entry'] : undefined;
    const titleVisible = (!setId || !visibleSetTitles.has(setId)) && !range.titleHidden && titleLeft >= range.x
      && titleTop >= view.top && titleTop + range.title.height <= view.bottom
      && titleWidth >= (compactEntries ? descriptionEntryWidth : Math.min(range.title.width,64));
    if (titleVisible && setId) visibleSetTitles.add(setId);
    const railTop=Math.max(top,view.top),railBottom=Math.min(top+range.height,view.bottom);
    const showScope=scopeVisible(range.id);
    const caps=showScope?relationshipRangeCaps(range,visibleRanges).paths:[];
    const titleLink=!compactEntries&&showScope&&titleVisible?relationshipRangeTitleLink(range,visibleRanges,view.x).paths:[];
    const Icon=(nativeProps?.['data-description-count']??1)>1?Files:FileText;
    const railMark=<span data-description-rail="true" style={{left:4,top:compactEntries&&!showScope?Math.min(8,(railBottom-railTop)/2):rail.y+view.y-railTop,width:rail.width,height:compactEntries&&!showScope?Math.min(12,(railBottom-railTop)/2):rail.height}}/>;
    return <div key={range.id} className="relation-range" data-range-id={range.id} data-track={range.track} data-selected={isSelected||undefined} data-preview={isPreview||undefined} data-active={isSelected||isPreview||undefined} style={{'--relation-rail':p.rail,'--relation-ink':p.ink,'--relation-paper':p.paper,'--relation-line':p.line} as React.CSSProperties}>
     <div className="relation-frame description-layer-frame" hidden={!showScope} data-active={showScope&&(isSelected||isPreview)||undefined} style={{left:range.x,top,width:Math.max(0,right-range.x),height:range.height}} aria-hidden="true"/>
     {(caps.length>0||titleLink.length>0)&&<svg className="relation-range-caps" aria-hidden="true"><g transform={`translate(0 ${view.y})`}>{[...caps,...titleLink].map((d,i)=><path key={i} data-description-cap={i<caps.length||undefined} d={d}/>)}</g></svg>}
     {railBottom>railTop&&(compactEntries&&titleVisible?showScope&&<div className="relation-rail relation-rail-decoration" style={{left:rail.x-4,top:railTop}} aria-hidden="true">{railMark}</div>:<button className={`relation-rail${compactEntries&&!showScope?' relation-rail-compact':''}`} data-note-id={range.id} title={!titleVisible?note.title:undefined} aria-label={`Read range description: ${note.title}`} aria-expanded={selected===range.id} aria-controls={readerId} {...nativeProps} data-description-entry={titleVisible?undefined:nativeProps?.['data-description-entry']} tabIndex={titleVisible?-1:0} style={{left:rail.x-4,top:railTop,width:rail.width+8,height:railBottom-railTop}} onClick={e=>onOpen(note,e.currentTarget)}>{railMark}</button>)}
     {titleVisible&&<button className={compactEntries?'relation-title relation-note-entry':'relation-title'} data-note-id={range.id} title={compactEntries||titleWidth<range.title.naturalWidth?note.title:undefined} aria-expanded={selected===range.id} aria-controls={readerId} {...nativeProps} style={{left:titleLeft,top:titleTop,width:compactEntries?descriptionEntryWidth:titleWidth,height:range.title.height}} onClick={e=>onOpen(note,e.currentTarget)}>{compactEntries?<Icon size={14} aria-hidden="true"/>:note.title}</button>}
    </div>;
   })}
  </div>
 </>,snapshot.canvas);
}

