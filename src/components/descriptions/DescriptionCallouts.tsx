import React from 'react';
import {calloutPath} from '../../utils/descriptions/description-callout-layout';
import type {NodeReadingCallout} from '../../utils/descriptions/description-node-reading-plan';
import './baseline.css';

/** One renderer for every source composition; layout owns every coordinate. */
export function DescriptionCallouts({callouts,width,height,zoom,active,selected,onOpen,part='all',entryProps,readerId='pc-reader'}:{callouts:NodeReadingCallout[];width:number;height:number;zoom:number;active?:string|null;selected?:string|null;onOpen:(id:string,button:HTMLButtonElement)=>void;entryProps?:(id:string)=>React.ButtonHTMLAttributes<HTMLButtonElement>;readerId?:string;part?:'all'|'connections'|'entries'}){
 const matches=(note:NodeReadingCallout,id:string|null|undefined)=>!!id&&(note.id===id||!!note.ids?.includes(id));
 return <>
  {part!=='entries'&&<svg className="nc-callout-leaders" width={width} height={height} aria-hidden="true">
   {callouts.map(note=>{const end=note.points.at(-1)!;return <g key={note.id} data-description-connection={note.id} data-owner={note.owner} data-discovery={note.discovery||undefined} data-cued={matches(note,active)||undefined} data-selected={matches(note,selected)||undefined}><path d={calloutPath(note.points,6*zoom)}/><circle cx={end.x} cy={end.y} r={1.5*zoom}/></g>;})}
  </svg>}
  {part!=='connections'&&callouts.map(b=><button key={b.id} className="nc-callout" data-note-id={b.id} data-binding-key={b.bindingKey} data-topic-count={b.topicTitles?b.ids?.length:undefined} data-frame-crossings={b.frameCrossings?.length} data-truncated={b.truncated||undefined} data-cued={matches(b,active)||undefined} data-discovery={b.discovery||undefined} data-owner={b.owner} data-side={b.side} data-port={b.port} data-placement-choice={b.choiceKey} data-anchor-x={b.attachment?.x} data-anchor-y={b.attachment?.y} title={b.truncated||b.topicTitles?b.label:undefined} aria-label={`Read ${b.owner} ${b.topicTitles?`${b.ids!.length} descriptions`:'description'}: ${b.label??b.lines.join(' ')}`} aria-expanded={matches(b,selected)} aria-controls={readerId} {...entryProps?.(b.id)} style={{left:b.x,top:b.y,width:b.width,height:b.height}} onClick={e=>onOpen(b.id,e.currentTarget)}>{!b.hideOwnerHeading&&<small>{b.owner}{b.topicTitles&&<span aria-hidden="true">{b.ids!.length}</span>}</small>}<span>{b.lines.map((line,i)=><span key={i}>{line}</span>)}</span></button>)}
 </>;
}
