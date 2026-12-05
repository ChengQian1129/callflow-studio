import type { ComponentProps } from 'react';
import ReactMarkdown from 'react-markdown';
import { linkifySpec, REMARK_PLUGINS } from '../utils/markdown';
import LazyPrismHighlighter from './LazyPrismHighlighter';

export default function OperationSource({ source, onOpenSpec }: { source: string; onOpenSpec: (url: string) => void }) {
  return <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={{
    code({ node: _node, inline, className, children, ref: _ref, ...props }: ComponentProps<'code'> & { inline?: boolean; node?: unknown }) {
      const match = /language-(\w+)/.exec(className || '');
      return !inline && match ? <LazyPrismHighlighter code={String(children).replace(/\n$/, '')} language={match[1]}
        theme="one-light" customStyle={{ margin: 0, borderRadius: '0.5rem', fontSize: '0.8rem' }} />
        : <code {...props} className={className}>{children}</code>;
    },
    a: ({ node: _node, href, ...props }) => <a href={href} onClick={event => {
      if (href && (href.includes('spec_viewer.html') || href.includes('ts=') || /\/specs\/[^/]+\.pdf(?:#|$)/i.test(href))) {
        event.preventDefault();
        onOpenSpec(href);
      }
    }} className="text-blue-600 hover:underline cursor-pointer" {...props} />,
  }}>{linkifySpec(source)}</ReactMarkdown>;
}
