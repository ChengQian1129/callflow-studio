import type { TestStep } from '../types/ie';
import { flowNotes, flowSteps, notePlacement, projectNoteStepIds, resolveDescription, sourceStepIdsForProjectedStep } from './flowContent';
import { MESSAGE_NOTE_HEIGHT, type createPreviewLayout, type PreviewTextMeasure } from './previewLayout';
import {createMixedDescriptionPlanner, type planMixedDescriptions} from './descriptions/mixed-description-plan';
import {nativeDescriptionScene} from './descriptions/native-scene';
import type {MixedDescription} from './descriptions/scene';
import type {Page31Scene} from './descriptions/page31-plan';
import { descriptionEntryTopics } from './descriptionEntryTopics';
import type { FlowNote } from './flowContent';
import { descriptionRangePalette } from './descriptionRangePalette';
import { relationshipRailBox } from './descriptions/description-relations-plan';

export type DescriptionBox = { x: number; y: number; width: number; height: number };
export type DescriptionEntry = DescriptionBox & {
  id: string; ids: string[]; bindingKey: string; partKey: string; title: string; label: string;
  lines: string[]; topicTitles: string[]; countWidth: number; truncated: boolean; scope: string; kind: 'set' | 'step' | 'between' | 'node' | 'reference'; partial: boolean;
  renderId?: string; baselineKey?: string; messageRowId?: string; host: 'edge' | 'flank'; color?: number; connector?: { x1: number; x2: number; y: number };
};
export type DescriptionOutline = DescriptionBox & { ids: string[]; partialIds: string[]; color: number };
export type DescriptionPresentation = { entries: DescriptionEntry[]; outlines: DescriptionOutline[]; unavailableIds: string[]; spaceOmittedIds: string[]; composition?: ReturnType<typeof planMixedDescriptions>; scene?: Page31Scene; relations?: MixedDescription[] };
export type DescriptionPreviewStatus = 'space' | 'layer-hidden' | 'scope-hidden' | 'partial';
/** Ephemeral feedback bound to the exact draft, never persisted as note content. */
export type DescriptionPreviewFeedback = { steps: readonly TestStep[]; noteId?: string; status?: DescriptionPreviewStatus };

export function descriptionPreviewStatus(id: string | undefined, source: readonly TestStep[], projected: readonly TestStep[],
  presentation: DescriptionPresentation, layerVisible: boolean): DescriptionPreviewStatus | undefined {
  const note = flowNotes(source).find(item => item.id === id);
  if (!note || notePlacement(note) === 'owner' || notePlacement(note) === 'field' || (note.annotation.placement?.kind === 'steps' && note.annotation.placement.detailsOnly)) return;
  const resolved = resolveDescription(note, source, projected);
  // Invalid source anchors already have their own authoring error; do not
  // misdiagnose them as a layout problem or hide them behind a layer warning.
  if (resolved.status === 'invalid') return;
  if (!layerVisible) return 'layer-hidden';
  if (resolved.status === 'hidden') return 'scope-hidden';
  if (presentation.spaceOmittedIds.includes(note.id)) return 'space';
  const entries = presentation.entries.filter(entry => entry.ids.includes(note.id));
  if (entries.some(entry => entry.partial)) return 'partial';
  if (!entries.length && presentation.unavailableIds.includes(note.id)) return 'scope-hidden';
}
type Layout = ReturnType<typeof createPreviewLayout>;
type ScopePart = DescriptionBox & { key: string; sourceIds: string[]; boundaries?: [string | null, string | null] };
type Candidate = { id: string; ids: string[]; bindingKey: string; title: string; label: string; topicTitles: string[];
  kind: DescriptionEntry['kind']; parts: ScopePart[]; scope: string; partial: boolean; shown: number; total: number };

/** Group only equal original bindings, never merely coincident projected boxes. */
export function descriptionBindingKey(note: FlowNote): string | undefined {
  if (notePlacement(note) === 'owner') return;
  if (note.annotation.fieldPath !== undefined) return JSON.stringify(['field', note.annotation.targetStepIds, note.annotation.fieldPath]);
  const placement = note.annotation.placement;
  if (placement?.kind === 'steps' && placement.detailsOnly) return;
  return placement && placement.kind !== 'steps'
    ? JSON.stringify([placement.kind, placement.afterStepId ?? null, placement.beforeStepId ?? null,
      ...(placement.kind === 'node' || placement.kind === 'between' ? [placement.participantId ?? null] : []),
      ...('startParticipantId' in placement ? [placement.startParticipantId ?? null, placement.endParticipantId ?? null, note.annotation.reference ?? null] : [])])
    : JSON.stringify(['steps', [...new Set(note.annotation.targetStepIds ?? [])].sort()]);
}

function descriptionTitle(note: FlowNote): string {
  return (note.title.trim() && note.title.trim() !== 'New description' ? note.title : note.annotation.text).trim();
}

function isVisioDiscoveryNote(note: FlowNote): boolean {
  return note.annotation.placement?.kind === 'node'
    && /^Visio [^·\r\n]+ · page \d+ · shape \d+ \| shape \d+: Discovery_[A-Z0-9]+_[A-Z0-9]+_[a-z0-9-]+$/u.test(note.annotation.source ?? '');
}

export function inlineMessageNoteKeys(source: readonly TestStep[]): Map<string, string> {
  const messageIds = new Set(source.filter(step => step.type === 'message').map(step => step.id));
  const seen = new Set<string>(), shared = new Map<string, string>();
  for (const note of flowNotes(source)) {
    const targets = [...new Set(note.annotation.targetStepIds)];
    if (notePlacement(note) !== 'steps' || targets.length !== 1 || !messageIds.has(targets[0]) || !descriptionTitle(note)) continue;
    const key = descriptionBindingKey(note);
    if (!key) continue;
    if (seen.has(key) || note.annotation.captureSuggestion?.focus?.promptVersion.startsWith('capture-signal-flow-draft/')) {
      shared.set(targets[0], key);
    }
    seen.add(key);
  }
  return shared;
}

/** Read-only view of canonical annotations. Full layout includes virtualized rows. */
export const createDescriptionPresenter = (compactEntries=false) => {
 const planner=createMixedDescriptionPlanner(compactEntries);
 return function presentDescriptions(source: readonly TestStep[], projected: readonly TestStep[], layout: Layout,
  timelineTop: number, measure: PreviewTextMeasure, family = '"Callflow Sans", sans-serif', laneIds?: readonly string[], zoom = 1, measuredScene?:Page31Scene): DescriptionPresentation {
  const result: DescriptionPresentation = { entries: [], outlines: [], unavailableIds: [], spaceOmittedIds: [] };
  const sources = flowSteps(source), sourceIndex = new Map(sources.map((s, i) => [s.id, i]));
  const projectedById = new Map(projected.map(s => [s.id, s]));
  const sourceIdsByRow = new Map(layout.rows.map(row => {
    const members = [row.id, ...(row.groupedStepIds ?? [])];
    return [row.id, members.flatMap(id => {
      const step = projectedById.get(id);
      return step ? sourceStepIdsForProjectedStep(step, source) : [];
    })];
  }));
  const messageRows = new Map<string, { row: Layout['rows'][number]; top: number }[]>();
  const rows = layout.rows.map((r, i) => {
    const top = timelineTop + layout.offsets[i];
    if (r.messageNoteKey) {
      const locations = messageRows.get(r.messageNoteKey) ?? [];
      locations.push({ row: r, top });
      messageRows.set(r.messageNoteKey, locations);
    }
    const x = r.kind === 'operation' ? r.boxLeft : Math.min(r.arrowLeft - 8, r.boxLeft);
    const right = r.kind === 'operation' ? r.boxLeft + r.boxWidth : Math.max(r.arrowLeft + r.arrowWidth + 8, r.boxLeft + r.boxWidth);
    return { id: r.id, groupedStepIds: r.groupedStepIds, x, y: timelineTop + layout.offsets[i], width: right - x, height: r.height - 4 };
  });
  const envelope = (items: DescriptionBox[]): DescriptionBox => {
    const x = Math.min(...items.map(r => r.x)), y = Math.min(...items.map(r => r.y));
    return { x, y, width: Math.max(...items.map(r => r.x + r.width)) - x, height: Math.max(...items.map(r => r.y + r.height)) - y };
  };
  const notesById = new Map(flowNotes(source).map(note => [note.id, note]));
  const candidates: Candidate[] = [];
  for (const note of flowNotes(source)) {
    const placement = note.annotation.placement;
    if (notePlacement(note) === 'owner' || notePlacement(note) === 'field' || (placement?.kind === 'steps' && placement.detailsOnly)) continue;
    const resolved = resolveDescription(note, source, projected);
    const title = descriptionTitle(note);
    if (resolved.status !== 'resolved' || !title) { result.unavailableIds.push(note.id); continue; }
    let kind: DescriptionEntry['kind'] = 'step', scope = '';
    const parts: ScopePart[] = [];
    const shownIds = new Set<string>();
    if (placement && placement.kind !== 'steps') {
      kind = placement.kind;
      const afterIds = projectNoteStepIds(placement.afterStepId ? [placement.afterStepId] : [], source, projected);
      const after = rows.filter(r => afterIds.has(r.id) || r.groupedStepIds?.some(id => afterIds.has(id)));
      const beforeIds = projectNoteStepIds(placement.beforeStepId ? [placement.beforeStepId] : [], source, projected);
      const before = rows.filter(r => beforeIds.has(r.id) || r.groupedStepIds?.some(id => beforeIds.has(id)));
      if ((placement.afterStepId && !after.length) || (placement.beforeStepId && !before.length)) { result.unavailableIds.push(note.id); continue; }
      const a = after[after.length - 1], b = before[0];
      if (a && b && a.y + a.height >= b.y) { result.unavailableIds.push(note.id); continue; }
      const span = envelope([...after, ...before]);
      parts.push({ x: span.x, width: span.width, y: a ? a.y+a.height : b.y-20, height: a && b ? b.y-a.y-a.height : 20,
        key: JSON.stringify([a?.id??null,b?.id??null]), sourceIds: [a?.id,b?.id].filter((id):id is string=>!!id), boundaries: [a?.id??null,b?.id??null] });
      scope = [placement.afterStepId ? `After ${sourceIndex.get(placement.afterStepId)! + 1}` : '',placement.beforeStepId ? `before ${sourceIndex.get(placement.beforeStepId)! + 1}` : ''].filter(Boolean).join(' · ');
    } else {
      const wanted = new Set(resolved.sourceTargetIds);
      const runs: string[][] = []; let run: string[] = [];
      for (const s of sources) {
        if (wanted.has(s.id)) run.push(s.id);
        else if (run.length) { runs.push(run); run = []; }
      }
      if (run.length) runs.push(run);
      for (const sourceRun of runs) {
        const members = new Set(sourceRun);
        let projectedRun: typeof rows = [];
        const flush = () => {
          if (projectedRun.length) {
            const ids = [...new Set(projectedRun.flatMap(row => sourceIdsByRow.get(row.id) ?? []))];
            ids.forEach(id => shownIds.add(id));
            parts.push({ ...envelope(projectedRun), key: `${projectedRun[0].id}/${projectedRun[projectedRun.length - 1].id}`, sourceIds: ids });
          }
          projectedRun = [];
        };
        for (const row of rows) {
          const ids = sourceIdsByRow.get(row.id) ?? [];
          // A folded row carrying unrelated sources cannot claim exact membership.
          if (ids.length && ids.every(id => members.has(id))) projectedRun.push(row);
          else flush();
        }
        flush();
      }
      kind = wanted.size > 1 ? 'set' : 'step';
      if (!parts.length) { result.unavailableIds.push(note.id); continue; }
      scope = kind === 'step' ? `Step ${sourceIndex.get(resolved.sourceTargetIds[0])! + 1}` : '';
    }
    candidates.push({ id: note.id, ids: [note.id], bindingKey: descriptionBindingKey(note)!, title, label: title, topicTitles: [title], kind, parts, scope,
      partial: (kind === 'set' || kind === 'step') && shownIds.size < resolved.sourceTargetIds.length,
      shown: shownIds.size, total: resolved.sourceTargetIds.length });
  }
  const groups = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const group = groups.get(candidate.bindingKey);
    if (!group) { groups.set(candidate.bindingKey, candidate); continue; }
    group.ids.push(candidate.id);
    group.topicTitles.push(candidate.title);
    // Rendering identity is stable even when document reading order changes.
    group.id = [...group.ids].sort()[0];
    group.label = descriptionEntryTopics(group.topicTitles.map(title => ({ title }))).label;
  }
  // Fixed interval attachments first, then spatial order. Document reordering
  // does not shuffle unchanged captions between unrelated empty pockets.
  const groupedCandidates = [...groups.values()].sort((a, b) => Number(b.kind === 'between') - Number(a.kind === 'between')
    || a.parts[0].y - b.parts[0].y || a.id.localeCompare(b.id));
  const stepLabel = (ids: string[]) => {
    const numbers = [...new Set(ids.map(id => sourceIndex.get(id)! + 1))].sort((a, b) => a - b);
    const ranges: string[] = [];
    for (let i = 0; i < numbers.length; i++) {
      const start = numbers[i]; let end = start;
      while (numbers[i + 1] === end + 1) end = numbers[++i];
      ranges.push(start === end ? `${start}` : `${start}–${end}`);
    }
    return `${numbers.length === 1 ? 'Step' : 'Steps'} ${ranges.join(', ')}`;
  };
  const endpoints = new Map(projected.flatMap(step => step.type === 'message' ? [[step.id,[step.source,step.target] as const] as const] : []));
  const scene=measuredScene??nativeDescriptionScene(layout,timelineTop,measure,family,laneIds,endpoints,zoom);
  const relations:MixedDescription[]=[], metadata=new Map<string,{candidate:Candidate;part:ScopePart;scope:string}>();
  for(const candidate of groupedCandidates)for(const [index,part] of candidate.parts.entries()){
    const renderId=JSON.stringify([candidate.bindingKey,part.key]);
    const scope=[candidate.parts.length>1?`${stepLabel(part.sourceIds)} · part ${index+1}/${candidate.parts.length}`:candidate.scope,
      candidate.partial?`${candidate.shown}/${candidate.total} steps shown`:''].filter(Boolean).join(' · ');
    const authored=notesById.get(candidate.ids[0])!,placement=authored.annotation.placement;
    const inline = (messageRows.get(candidate.bindingKey) ?? []).filter(({ top }) => top >= part.y && top < part.y + part.height);
    if (inline.length) {
      for (const { row, top } of inline) {
        const label = candidate.topicTitles[0];
        const captionWidth = Math.ceil(measure(label, '500 12px ' + family)) + 52;
        const width = Math.min(Math.max(row.boxWidth, 240, Math.min(captionWidth, 320)), layout.canvasWidth - 16);
        result.entries.push({ id: candidate.id, ids: [...candidate.ids], bindingKey: candidate.bindingKey,
          partKey: row.id, messageRowId: row.id, title: candidate.topicTitles[0], label: candidate.topicTitles[0],
          topicTitles: candidate.topicTitles, lines: [candidate.topicTitles[0]], countWidth: 0, truncated: false,
          scope, kind: 'step', partial: candidate.partial, host: 'edge', width, height: MESSAGE_NOTE_HEIGHT - 2,
          x: Math.max(8, Math.min(row.boxLeft + (row.boxWidth - width) / 2, layout.canvasWidth - width - 8)),
          y: top + row.height - MESSAGE_NOTE_HEIGHT });
      }
      continue;
    }
    const title=(candidate.kind === 'step' && candidate.ids.length > 1 ? candidate.topicTitles[0] : descriptionEntryTopics(candidate.topicTitles.map(title=>({title}))).label)
      +(candidate.parts.length>1?` · part ${index+1}/${candidate.parts.length}`:'')
      +(candidate.partial?` · ${candidate.shown}/${candidate.total} steps shown`:'');
    let relation:MixedDescription;
    if(candidate.kind==='set'||candidate.kind==='step'){
      const covered=scene.geometry.rows.filter(row=>row.y>=part.y&&row.y<part.y+part.height).map(row=>row.id);
      relation={id:renderId,title,text:authored.annotation.text,origin:'authored',presentation:'range',binding:{kind:'range',targets:covered}};
    }else{
      if(!placement||placement.kind==='steps')continue;
      const [after,before]=part.boundaries!;
      const participant=placement.kind==='node'||placement.kind==='between'?placement.participantId:placement.kind==='reference'?placement.startParticipantId:undefined;
      relation={id:renderId,title,text:authored.annotation.text,origin:'source',presentation:candidate.kind==='between'?'gap':candidate.kind,
        binding:{kind:'point',after:after||null,before:before||null,participant,allowNonAdjacent:true,sourceKey:candidate.bindingKey},
        ...(participant?{sourceNote:{id:renderId,title,text:authored.annotation.text,kind:candidate.kind==='reference'?'reference':'note',lane:participant,
          endLane:placement.kind==='reference'?placement.endParticipantId:undefined,after:after||null,before:before||null,allowNonAdjacent:true,sourceKey:candidate.bindingKey,
          inlineProse:placement.kind==='node',discovery:isVisioDiscoveryNote(authored)}}:{})};
      if(participant&&!Number.isFinite(scene.geometry.lanes[participant])){result.unavailableIds.push(...candidate.ids);continue;}
      if(placement.kind==='reference'&&!Number.isFinite(scene.geometry.lanes[placement.endParticipantId??''])){result.unavailableIds.push(...candidate.ids);continue;}
    }
    // Shared entry text is presentation only: authored paragraphs remain separate.
    if(candidate.kind!=='set'&&candidate.kind!=='step'&&candidate.ids.length>1){
      for(const id of candidate.ids){
        const original=notesById.get(id)!,entryId=JSON.stringify([renderId,id]);
        const individual={...relation,id:entryId,title:original.title||original.annotation.text,text:original.annotation.text,
          ...(relation.sourceNote?{sourceNote:{...relation.sourceNote,id:entryId,title:original.title||original.annotation.text,text:original.annotation.text,discovery:isVisioDiscoveryNote(original)}}:{})};
        relations.push(individual);metadata.set(entryId,{candidate,part,scope});
      }
    }else {relations.push(relation);metadata.set(renderId,{candidate,part,scope});}
  }
  const composition=planner(scene,relations,measure);
  const failed=new Set(composition.missing.flatMap(id=>metadata.get(id)?.candidate.ids??[]));
  const valid=(id:string)=>{const meta=metadata.get(id);return !!meta&&!meta.candidate.ids.some(sourceId=>failed.has(sourceId));};
  composition.ranges.ranges=composition.ranges.ranges.filter(r=>valid(r.id));
  composition.gaps=composition.gaps.filter(r=>r.ids.every(valid));
  composition.references=composition.references.filter(r=>valid(r.id));
  composition.callouts=composition.callouts.filter(r=>(r.ids??[r.id]).every(valid));
  // Native exact sets can split into multiple visual parts. Keep their color
  // identity consistent while preserving distinct colors for intersecting sets.
  const colors = new Map<string, number>();
  for (const range of composition.ranges.ranges) {
    const key = metadata.get(range.id)!.candidate.bindingKey;
    if (!colors.has(key)) {
      const parts = composition.ranges.ranges.filter(r => metadata.get(r.id)!.candidate.bindingKey === key);
      const used = new Set(composition.ranges.ranges.filter(r => colors.has(metadata.get(r.id)!.candidate.bindingKey)
        && parts.some(part => r.first <= part.last && r.last >= part.first))
        .map(r => colors.get(metadata.get(r.id)!.candidate.bindingKey)!));
      colors.set(key, [range.color, ...descriptionRangePalette.map((_, i) => i)].find(color => !used.has(color)) ?? range.color);
    }
    range.color = colors.get(key)!;
  }
  result.spaceOmittedIds.push(...failed);result.unavailableIds.push(...failed);
  const add=(renderId:string,box:DescriptionBox,lines:string[],extra:Partial<DescriptionEntry>={})=>{
    const meta=metadata.get(renderId);if(!meta)return;
    const {candidate:c,part,scope}=meta;
    result.entries.push({...box,id:c.id,ids:[...c.ids],bindingKey:c.bindingKey,partKey:part.key,renderId,title:c.title,label:c.label,
      topicTitles:c.topicTitles,lines,countWidth:0,truncated:false,scope,kind:c.kind,partial:c.partial,host:'edge',...extra});
  };
  for(const range of composition.ranges.ranges){
    const m=metadata.get(range.id)!;
    const rail=relationshipRailBox(range);
    const entry=range.titleHidden?{x:rail.x-4,y:range.y,width:rail.width+8,height:range.height}:range.title;
    add(range.id,entry,range.titleHidden?[]:[m.candidate.label],{color:range.color,truncated:!!range.titleHidden||range.title.width<range.title.naturalWidth});
    result.outlines.push({x:range.x,y:range.y,width:range.width,height:range.height,ids:[...m.candidate.ids],partialIds:m.candidate.partial?[...m.candidate.ids]:[],color:range.color});
  }
  for(const gap of composition.gaps){const m=metadata.get(gap.ids[0]);add(gap.ids[0],gap,gap.lines,{baselineKey:gap.key,topicTitles:gap.topicTitles??[gap.label],truncated:!!gap.truncated,countWidth:gap.ids.length>1?Math.max(22,Math.ceil(measure(String(gap.ids.length),'400 11px '+family))+10):0});
    if(m&&gap.ids.length>1){const entry=result.entries[result.entries.length-1];entry.ids=[...new Set(gap.ids.flatMap(id=>metadata.get(id)?.candidate.ids??[]))];}}
  for(const node of composition.callouts)add(node.id,node,node.lines,{baselineKey:node.bindingKey,...(node.inlineProse?{label:node.label}:{}),topicTitles:node.topicTitles??[node.label??node.lines.join(' ')],truncated:!!node.truncated});
  for(const reference of composition.references)add(reference.id,reference,reference.lines);
  return {...result,composition,scene,relations};
 };
};

/** Stateless entry for tests and one-off projections; Preview keeps one instance. */
export const presentDescriptions: ReturnType<typeof createDescriptionPresenter> = (...args)=>createDescriptionPresenter()(...args);
