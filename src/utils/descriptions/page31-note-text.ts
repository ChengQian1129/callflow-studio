/** Established description study implementation; see baseline-manifest.json. */
import {wrapPreviewText,type PreviewTextMeasure} from '../previewLayout';

export type NoteTreatment='stacked'|'inline'|'anchored';
export type NoteLine={owner?:string;title:string;indent?:number};
export const ownerFont='500 11px "Callflow Sans",sans-serif';
export const noteFont='400 12px "Callflow Sans",sans-serif';
const horizontalInset=18,lineHeight=18,verticalInset=14;

/** Mixed-font owner/title with hanging continuation lines and no lost text. */
export function measureInlineNote(owner:string,title:string,width:number,measure:PreviewTextMeasure){
  const prefix=`${owner} · `,available=Math.max(1,width-horizontalInset);
  const ownerWidth=measure(prefix,ownerFont),remaining=available-ownerWidth;
  const words=title.match(/\S+\s*/g)??[];
  // Balance title words within their column; reserve the owner's width on
  // continuation lines too, so a wrapped title retains a clear reading edge.
  // Bound the word search; emergency wrapping below retains unusually long tokens.
  if(words.length>0&&words.length<=48&&words.join('')===title&&
    words.every(word=>measure(word,noteFont)<=remaining)){
    type Fit={lines:string[];singleWordLines:number;raggedness:number};
    const memo=new Map<number,Fit>();
    const fit=(start:number):Fit=>{
      if(start===words.length)return {lines:[],singleWordLines:0,raggedness:0};
      const cached=memo.get(start);if(cached)return cached;
      let best:Fit|undefined;
      for(let end=start+1;end<=words.length;end++){
        const text=words.slice(start,end).join('');
        const used=measure(text,noteFont)+ownerWidth;
        if(used>available)break;
        const tail=fit(end),candidate={lines:[text,...tail.lines],singleWordLines:tail.singleWordLines+Number(words.length>2&&end-start===1),raggedness:tail.raggedness+(available-used)**2};
        if(!best||candidate.lines.length<best.lines.length||candidate.lines.length===best.lines.length&&
          (candidate.singleWordLines<best.singleWordLines||candidate.singleWordLines===best.singleWordLines&&candidate.raggedness<best.raggedness))best=candidate;
      }
      if(!best)best={lines:wrapPreviewText(words.slice(start).join(''),available,noteFont,measure,1000).lines,singleWordLines:0,raggedness:0};
      memo.set(start,best);return best;
    };
    const lines:NoteLine[]=fit(0).lines.map((text,index)=>({...(index===0?{owner:prefix}:{indent:ownerWidth}),title:text}));
    return {lines,height:lines.length*lineHeight+verticalInset};
  }
  const firstWord=title.match(/^\S+/)?.[0]??'';
  const first=remaining>=measure(firstWord,noteFont)
    ?wrapPreviewText(title,remaining,noteFont,measure,1000).lines[0]:'';
  const lines:NoteLine[]=[{owner:prefix,title:first}];
  const rest=title.slice(first.length);
  if(rest)lines.push(...wrapPreviewText(rest,available,noteFont,measure,1000).lines.map(text=>({title:text})));
  return {lines,height:lines.length*lineHeight+verticalInset};
}

export function naturalInlineNoteWidth(owner:string,title:string,measure:PreviewTextMeasure){
  return Math.min(280,Math.max(160,Math.ceil(measure(`${owner} · `,ownerFont)+measure(title,noteFont))+horizontalInset));
}
