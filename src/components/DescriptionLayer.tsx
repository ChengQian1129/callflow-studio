import {useId,useLayoutEffect,useState,type RefObject,type ButtonHTMLAttributes,type CSSProperties} from 'react';
import {createPortal} from 'react-dom';
import type {DescriptionEntry,DescriptionPresentation} from '../utils/descriptionPresentation';
import {DescriptionRangeLayer} from './descriptions/DescriptionRangeLayer';
import {DescriptionCallouts} from './descriptions/DescriptionCallouts';
import {DescriptionGapEntries} from './descriptions/DescriptionGapEntries';
import {DescriptionProcedureReferences} from './descriptions/DescriptionProcedureReferences';
import {DescriptionOwnerCue,useDescriptionCue} from './descriptions/DescriptionAssociation';
import {orderDescriptionEntries} from '../utils/descriptions/description-entry-order';
import './descriptions/baseline.css';
import './description-layer.css';

/** Paper is painted by the shared baseline range renderer, behind lifelines. */
export function DescriptionSurfaces(_props:{presentation:DescriptionPresentation}){return null;}

/** The exact refined study renderers, adapted only to canonical note identity. */
export default function DescriptionLayer({presentation,activeId,expandedId,choiceKey,onOpen,onOpenGroup,host,canvasRef,readerId}:{
 presentation:DescriptionPresentation;activeId?:string;expandedId?:string;choiceKey?:string;
 host:RefObject<HTMLDivElement>;canvasRef:RefObject<HTMLDivElement>;
 readerId:string;
 onOpen:(id:string,trigger:HTMLButtonElement)=>void;onOpenGroup:(entry:DescriptionEntry,trigger:HTMLButtonElement)=>void;
}){
 const [canvas,setCanvas]=useState<HTMLDivElement|null>(null),instance=useId().replace(/[^a-zA-Z0-9_-]/g,'');
 useLayoutEffect(()=>{setCanvas(canvasRef.current);},[canvasRef,presentation.scene]);
 const entryFor=(id:string)=>presentation.entries.find(e=>e.renderId===id
  ||presentation.composition?.callouts.find(n=>n.id===e.renderId)?.ids?.includes(id));
 const selected=presentation.entries.find(e=>(expandedId&&e.ids.includes(expandedId))||e.bindingKey===choiceKey)?.renderId??null;
 const active=presentation.entries.find(e=>activeId&&e.ids.includes(activeId))?.renderId??selected;
 const cue=useDescriptionCue(active);
 const {composition,scene,relations}=presentation;
 if(!canvas||!composition||!scene||!relations)return null;
 const attrs=(id:string):ButtonHTMLAttributes<HTMLButtonElement>=>{
  const e=entryFor(id);if(!e)return {};
  const inline=composition.callouts.some(note=>note.id===id&&note.inlineProse);
   return {'data-description-entry':e.id,'data-description-ids':JSON.stringify(e.ids),'data-description-part':e.partKey,'data-related':Boolean((activeId&&e.ids.includes(activeId))||previewEntry?.ids.some(id=>e.ids.includes(id)))||undefined,
   'data-description-count':e.ids.length,'data-host':e.host,'data-kind':e.kind,
   'aria-label':`${inline?'Open note details':e.ids.length>1?'Read descriptions':'Read description'}: ${e.label}${e.ids.length>1?`; ${e.ids.length} descriptions`:''}${e.scope?`; ${e.scope}`:''}`,
   'aria-expanded':Boolean(expandedId&&e.ids.includes(expandedId))||e.bindingKey===choiceKey} as ButtonHTMLAttributes<HTMLButtonElement>;
 };
 const open=(id:string,trigger:HTMLButtonElement)=>{const e=entryFor(id);if(!e)return;if(e.ids.length>1)onOpenGroup(e,trigger);else onOpen(e.id,trigger);};
 const selectedBinding=presentation.entries.find(e=>e.renderId===selected)?.baselineKey??null;
 const hinted=relations.find(n=>n.id===cue.id);
 const previewEntry=cue.id?entryFor(cue.id):undefined;
 const selectedIds=presentation.entries.filter(e=>(expandedId&&e.ids.includes(expandedId))||e.bindingKey===choiceKey).flatMap(e=>e.renderId?[e.renderId]:[]);
 const previewIds=presentation.entries.filter(e=>previewEntry?e.ids.some(id=>previewEntry.ids.includes(id)):activeId&&e.ids.includes(activeId)).flatMap(e=>e.renderId?[e.renderId]:[]);
 return <div className="description-layer mixed-study" data-description-instance={instance} aria-label="Flow descriptions" {...cue.events}>
  <DescriptionRangeLayer host={host} composition={{snapshot:{canvas,geometry:scene.geometry},ranges:composition.ranges}}
   notes={relations} selected={selected} preview={cue.id} selectedIds={selectedIds} previewIds={previewIds} paintBackplates={false} readerId={readerId} entryProps={attrs}
   singleStep={id=>entryFor(id)?.kind==='step'}
   onOpen={(note,trigger)=>open(note.id,trigger)}/>
  {createPortal(<div className="pc-notes mixed-study" data-study-ink="native-descriptions"
    style={{'--pc-note-scale':scene.geometry.zoom,'--relation-scale':scene.geometry.zoom} as CSSProperties}>
   <DescriptionCallouts part="connections" callouts={composition.callouts} width={scene.geometry.width} height={scene.geometry.height} zoom={scene.geometry.zoom} active={cue.id} selected={selected} onOpen={open}/>
   <DescriptionProcedureReferences part="connections" treatment="caption" references={composition.references} width={scene.geometry.width} height={scene.geometry.height} zoom={scene.geometry.zoom} active={cue.id??undefined} selected={selected??undefined} onOpen={open}/>
   <DescriptionGapEntries part="connections" gaps={composition.gaps} width={scene.geometry.width} height={scene.geometry.height} zoom={scene.geometry.zoom} selected={selectedBinding} active={hinted?.presentation==='gap'?presentation.entries.find(e=>e.renderId===hinted.id)?.baselineKey:cue.binding} onOpen={(gap,trigger)=>open(gap.ids[0],trigger)}/>
   {orderDescriptionEntries(composition,relations,scene.geometry.rows.map(r=>r.id)).map(entry=>entry.kind==='node'
    ?<DescriptionCallouts key={entry.key} part="entries" callouts={[entry.value]} width={scene.geometry.width} height={scene.geometry.height} zoom={scene.geometry.zoom} active={cue.id} selected={selected} onOpen={open} readerId={readerId} entryProps={attrs}/>
    :entry.kind==='reference'
     ?<DescriptionProcedureReferences key={entry.key} part="entries" treatment="caption" references={[entry.value]} width={scene.geometry.width} height={scene.geometry.height} zoom={scene.geometry.zoom} active={cue.id??undefined} selected={selected??undefined} onOpen={open} readerId={readerId} entryProps={attrs}/>
     :<DescriptionGapEntries key={entry.key} part="entries" gaps={[entry.value]} width={scene.geometry.width} height={scene.geometry.height} zoom={scene.geometry.zoom} selected={selectedBinding} active={cue.binding} onOpen={(gap,trigger)=>open(gap.ids[0],trigger)} readerId={readerId} entryProps={attrs}/>)}
   <DescriptionOwnerCue note={hinted?.sourceNote??null} geometry={scene.geometry} showIntervalMark={false} obstacles={[]} scopeSelector={`.callflow-preview:has([data-description-instance="${instance}"])`}/>
  </div>,canvas)}
 </div>;
}
