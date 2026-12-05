import React from 'react';
import {procedureReferenceArmPath,type ProcedureReference,type ProcedureReferenceTreatment} from '../../utils/descriptions/description-procedure-reference';
import './baseline.css';

export function DescriptionProcedureReferences({references,width,height,zoom,active,selected,onOpen,treatment='bridge',part='all',entryProps,readerId='pc-reader'}:{references:ProcedureReference[];width:number;height:number;zoom:number;active?:string;selected?:string;onOpen:(id:string,button:HTMLButtonElement)=>void;treatment?:ProcedureReferenceTreatment;entryProps?:(id:string)=>React.ButtonHTMLAttributes<HTMLButtonElement>;readerId?:string;part?:'all'|'connections'|'entries'}){
 return <>
  {part!=='entries'&&<svg className="pc-reference-arms" data-treatment={treatment} width={width} height={height} aria-hidden="true">
   {references.map(r=><g key={r.id} data-procedure-reference={r.id} data-cued={active===r.id||undefined} data-selected={selected===r.id||undefined} data-span-start={r.span.start} data-span-end={r.span.end}>
    <path d={procedureReferenceArmPath(r,zoom,treatment)}/>
   </g>)}
  </svg>}
  {part!=='connections'&&references.map(r=><button key={r.id} className="pc-procedure-reference" data-treatment={treatment} data-note-id={r.id} data-kind="reference" data-cued={active===r.id||undefined} data-placement-choice={r.choiceKey} aria-label={`Read procedure description: ${r.lines.join(' ')}`} aria-expanded={selected===r.id} aria-controls={readerId} {...entryProps?.(r.id)} style={{left:r.x,top:r.y,width:r.width,height:r.height}} onClick={e=>onOpen(r.id,e.currentTarget)}>
   <small aria-hidden="true">ref</small><span>{r.lines.map((line,i)=><span key={i}>{line}</span>)}</span>
  </button>)}
 </>;
}
