/** Output-only bridge to native layout. No fixture or authored Case is stored here. */
export type Bounds = {x:number;y:number;width:number;height:number};
export type MeasuredGeometry = {
 width:number;height:number;zoom:number;lanes:Record<string,number>;
 rows:Array<{id:string;y:number;h:number;left:number;right:number;caption:Bounds;content:Bounds;groupHeaderTop?:number;descriptionLeadHeight?:number}>;
};
export type Snapshot = {canvas:HTMLElement;geometry:MeasuredGeometry};
export type StudyNote = {
 id:string;title:string;text:string;kind:string;lane:string;endLane?:string;
 after:string|null;before:string|null;allowNonAdjacent?:boolean;sourceKey?:string;
 shape?:string;binding?:string;titleBasis?:string;inlineProse?:boolean;discovery?:boolean;
};
import type {RelationshipDescription} from './description-relations-plan';
export type MixedDescription = RelationshipDescription & {
 presentation:'range'|'node'|'reference'|'gap';sourceNote?:StudyNote;
};
