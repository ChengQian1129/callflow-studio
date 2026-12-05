import type { ComponentProps } from 'react';
import { defaultUrlTransform, type Components } from 'react-markdown';
import LazyPrismHighlighter from '../LazyPrismHighlighter';

type MarkdownCodeProps = ComponentProps<'code'> & { inline?: boolean; node?: unknown };
type MarkdownLinkProps = ComponentProps<'a'> & { node?: unknown };

export type MarkdownPreviewMode = 'workspace' | 'ai';
type ReferenceStep = { id?: string | null; messageId?: string | null; truthReferenceId?: string };

export const aiChatUrlTransform = (url: string): string =>
  url.startsWith('flow://message?') || url.startsWith('flow://step?') || url.startsWith('flow://occurrence?')
    ? url
    : defaultUrlTransform(url);

export const resolveFlowReference = (
  href: string,
  options: { previewMode: MarkdownPreviewMode; workspaceSteps: ReferenceStep[]; previewSteps: ReferenceStep[] },
): string | null => {
  try {
    const url = new URL(href);
    if (url.protocol !== 'flow:') return null;
    if (url.hostname === 'occurrence') {
      const id = url.searchParams.get('id');
      if (!id) return null;
      const steps = options.previewMode === 'workspace' ? options.workspaceSteps : options.previewSteps;
      return steps.find(step => step.id === id)?.id ?? null;
    }
    if (url.hostname === 'message') {
      const id = url.searchParams.get('id');
      if (!id) return null;
      const steps = options.previewMode === 'workspace' ? options.workspaceSteps : options.previewSteps;
      const exact = steps.find(step => step.id === id);
      if (exact) return exact.id ?? null;
      const candidates = steps.filter(step => step.messageId === id || step.truthReferenceId === id);
      return candidates.length === 1 ? candidates[0].id ?? null : null;
    }
    if (url.hostname !== 'step') return null;
    const modeParam = url.searchParams.get('mode');
    const mode = modeParam === 'workspace' || modeParam === 'ai' ? modeParam : options.previewMode;
    const index = Number(url.searchParams.get('index'));
    if (!Number.isInteger(index) || index < 1) return null;
    return (mode === 'workspace' ? options.workspaceSteps : options.previewSteps)[index - 1]?.id ?? null;
  } catch {
    return null;
  }
};

export const buildAIChatMarkdownComponents = (options: {
  previewMode: MarkdownPreviewMode;
  workspaceSteps: ReferenceStep[];
  previewSteps: ReferenceStep[];
  onFocusMessage: (messageId: string | null) => void;
}): Components => {
  const { previewMode, workspaceSteps, previewSteps, onFocusMessage } = options;

  return {
    table: ({ children }) => <div className="max-w-full overflow-x-auto rounded-md border border-gray-200" tabIndex={0} role="region" aria-label="Answer table"><table>{children}</table></div>,
    code({ inline, className, children, node: _node, ref: _ref, ...props }: MarkdownCodeProps) {
      const match = /language-(\w+)/.exec(className || '');
      const content = String(children).replace(/\n$/, '');
      return !inline && match ? (
        <LazyPrismHighlighter
          code={content}
          language={match[1]}
          theme="vsc-dark-plus"
          customStyle={{ margin: 0, borderRadius: '0.5rem', fontSize: '0.8em' }}
        />
      ) : (
        <code {...props} className={className}>
          {children}
        </code>
      );
    },
    a: ({ node: _node, href, children, ...props }: MarkdownLinkProps) => {
      if (typeof href === 'string' && href.startsWith('flow://')) {
        const target = resolveFlowReference(href, { previewMode, workspaceSteps, previewSteps });
        if (!target) return <span title="This reference is not present in the current flow" className="text-gray-500">{children}</span>;
        return (
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-blue-200 bg-white/80 px-1.5 py-0.5 font-mono text-[12px] font-semibold text-blue-700 shadow-sm transition hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
            title="Open this reference in Preview"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onFocusMessage(target);
            }}
          >
            {children}
          </button>
        );
      }
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-600 hover:underline"
          {...props}
        >
          {children}
        </a>
      );
    },
  };
};

