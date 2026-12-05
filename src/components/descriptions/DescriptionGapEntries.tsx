import React from 'react';
import {calloutPath} from '../../utils/descriptions/description-callout-routing';
import type {RelationshipGap} from '../../utils/descriptions/description-relations-plan';
import {descriptionGapMark} from '../../utils/descriptions/description-gap-mark';

export function DescriptionGapEntries({gaps,width,height,zoom,selected,active,onOpen,readerId='relation-reader',part='all',entryProps}:{gaps:RelationshipGap[];width:number;height:number;zoom:number;selected:string|null;active?:string|null;readerId?:string;entryProps?:(id:string)=>React.ButtonHTMLAttributes<HTMLButtonElement>;onOpen:(gap:RelationshipGap,button:HTMLButtonElement)=>void;part?:'all'|'connections'|'entries'}){
 return <>{gaps.map(gap=>{const mark=descriptionGapMark(gap,zoom);return <React.Fragment key={gap.key}>
  {part!=='entries'&&<svg className="relation-link" width={width} height={height} data-gap-connection={gap.key} data-cued={active===gap.key||undefined} data-selected={selected===gap.key||undefined} aria-hidden="true"><path d={calloutPath(gap.route.points,6*zoom)}/><path data-gap-mark={gap.key} data-gap-mark-kind={mark.kind} data-gap-side={mark.side} d={mark.path}/></svg>}
  {part!=='connections'&&<button className="relation-gap" data-binding-key={gap.key} data-topic-count={gap.topicTitles?gap.ids.length:undefined} data-cued={active===gap.key||undefined} data-truncated={gap.truncated||undefined} title={gap.truncated||gap.topicTitles?gap.label:undefined} data-note-id={gap.ids.length===1?gap.ids[0]:undefined} data-gap-start={gap.interval.start} data-gap-end={gap.interval.end} aria-label={`${gap.label}${gap.ids.length>1?`, ${gap.ids.length} descriptions`:''}`} aria-expanded={selected===gap.key} aria-controls={readerId} {...entryProps?.(gap.ids[0])} style={{left:gap.x,top:gap.y,width:gap.width,height:gap.height}} onClick={e=>onOpen(gap,e.currentTarget)}><span>{gap.lines.map((line,i)=><span key={i}>{line}</span>)}</span>{gap.ids.length>1&&<small aria-hidden="true">{gap.ids.length}</small>}</button>}
 </React.Fragment>;})}</>;
}
