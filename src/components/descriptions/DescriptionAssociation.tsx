import React,{useState} from 'react';
import type {MeasuredGeometry} from '../../utils/descriptions/scene';
import type {Box,Candidate} from '../../utils/descriptions/page31-layout';
import {descriptionInterval,safeDescriptionMark} from '../../utils/descriptions/description-margin';

// Output-only coordination: one temporary cue, independent of the open prose
// and native message selection. No authored data or placement is changed.
export function useDescriptionCue(openId:string|null){
 type Cue={id:string|null;binding:string|null};
 const [pointer,setPointer]=useState<Cue|null>(null),[keyboard,setKeyboard]=useState<Cue|null>(null);
 const identity=(target:EventTarget|null):Cue|null=>{
  const entry=target instanceof Element?target.closest<HTMLElement>('[data-note-id],[data-binding-key]'):null;
  return entry?{id:entry.dataset.noteId??null,binding:entry.dataset.bindingKey??null}:null;
 };
 const setCue=(set:React.Dispatch<React.SetStateAction<Cue|null>>,target:EventTarget|null)=>{
  const next=identity(target);set(previous=>previous?.id===next?.id&&previous?.binding===next?.binding?previous:next);
 };
 const preview=keyboard??pointer;
 return {id:preview?preview.id:openId,binding:preview?.binding??null,events:{
  onPointerOver:(event:React.PointerEvent<HTMLElement>)=>setCue(setPointer,event.target),
  onPointerLeave:()=>setPointer(null),
  onFocusCapture:(event:React.FocusEvent<HTMLElement>)=>setCue(setKeyboard,event.target),
  onBlurCapture:(event:React.FocusEvent<HTMLElement>)=>setCue(setKeyboard,event.relatedTarget),
 }};
}

export function NodeConnection({box}:{box:Candidate}){
 if(!box.attachment)return null;
 const {x:ax,y:ay}=box.attachment,edge=box.side==='left'?box.x+box.width:box.x;
 const endY=Math.max(box.y+4,Math.min(box.y+box.height-4,ay));
 const left=Math.min(ax,edge)-1,top=Math.min(ay,endY)-1;
 return <svg className="pc-node-connection" aria-hidden="true" style={{left,top,width:Math.abs(ax-edge)+2,height:Math.abs(ay-endY)+2}}>
  <path d={`M ${ax-left} ${ay-top} H ${edge-left} V ${endY-top}`}/>
 </svg>;
}

type LocalNote={id:string;title:string;lane:string;after:string|null;before:string|null};
export function DescriptionOwnerCue({note,geometry,obstacles,showIntervalMark=true,scopeSelector='.pc-study'}:{note:LocalNote|null;geometry:MeasuredGeometry;obstacles:Box[];showIntervalMark?:boolean;scopeSelector?:string}){
 if(!note)return null;
 const interval=descriptionInterval(note,geometry);
 // Never suggest a different owner/interval when a binding is unresolved.
 if(!interval)return null;
 const mark=safeDescriptionMark(interval.mark,obstacles,geometry.zoom);
 return <>
  <style data-study-ink="description-owner">{`${scopeSelector} [data-preview-lane="${note.lane.replace(/[^a-zA-Z0-9_-]/g,c=>'\\'+c.codePointAt(0)!.toString(16)+' ')}"]>div{border-color:#b8ad98;background-color:#fbfaf6}`}</style>
  {showIntervalMark&&mark&&<span className="pc-interval-mark" data-owner={note.lane} data-description-cue={note.id} aria-hidden="true" style={{left:mark.x,top:mark.y,width:mark.width,height:mark.height}}/>}
 </>;
}
