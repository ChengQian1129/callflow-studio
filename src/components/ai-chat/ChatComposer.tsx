import { useEffect, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type RefObject } from 'react';
import clsx from 'clsx';
import { Check, ChevronDown, Paperclip, Send, X } from 'lucide-react';
import type { AttachmentKind, TaskHint } from '../../types/chat';

export interface ChatComposerTaskHintOption {
  id: TaskHint;
  label: string;
  description: string;
}

export interface ChatComposerPendingAttachment {
  id: string;
  file: File;
  kind: AttachmentKind;
}

interface ChatComposerProps {
  qaOnly?: boolean;
  hasActiveCase: boolean;
  isReadOnly: boolean;
  isDragActive: boolean;
  composerDisabled: boolean;

  taskHint: TaskHint;
  taskHintOptions: ChatComposerTaskHintOption[];
  taskHintMenuOpen: boolean;
  setTaskHintMenuOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
  taskHintMenuRef: RefObject<HTMLDivElement>;
  onTaskHintChange: (next: TaskHint) => void;

  handleDragEnter: (event: DragEvent<HTMLDivElement>) => void;
  handleDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  handleDragOver: (event: DragEvent<HTMLDivElement>) => void;
  handleDrop: (event: DragEvent<HTMLDivElement>) => void;

  input: string;
  onInputChange: (next: string) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: () => void;
  inputRef: RefObject<HTMLTextAreaElement>;

  accept: string;
  fileInputRef: RefObject<HTMLInputElement>;
  onAttachmentButton: () => void;
  onAttachmentChange: (event: ChangeEvent<HTMLInputElement>) => void;

  pendingAttachments: ChatComposerPendingAttachment[];
  formatBytes: (bytes: number) => string;
  removeAttachment: (id: string) => void;
  attachmentError: string | null;
}

export default function ChatComposer({
  qaOnly = false,
  hasActiveCase,
  isReadOnly,
  isDragActive,
  composerDisabled,
  taskHint,
  taskHintOptions,
  taskHintMenuOpen,
  setTaskHintMenuOpen,
  taskHintMenuRef,
  onTaskHintChange,
  handleDragEnter,
  handleDragLeave,
  handleDragOver,
  handleDrop,
  input,
  onInputChange,
  onPaste,
  onSubmit,
  inputRef,
  accept,
  fileInputRef,
  onAttachmentButton,
  onAttachmentChange,
  pendingAttachments,
  formatBytes,
  removeAttachment,
  attachmentError,
}: ChatComposerProps) {
  const selectedTaskHintLabel = (taskHintOptions.find((opt) => opt.id === taskHint) || taskHintOptions[0])?.label ?? 'Task';
  const canAttachFiles = !qaOnly && !isReadOnly;
  const hasSendableAttachment = canAttachFiles && pendingAttachments.length > 0;
  useEffect(() => {
    if (!qaOnly || !inputRef.current) return;
    inputRef.current.style.height = 'auto';
    inputRef.current.style.height = `${Math.min(180, inputRef.current.scrollHeight)}px`;
  }, [input, inputRef, qaOnly]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isReadOnly || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      onSubmit();
    }
  };

  return (
    <>
      <div
        className={clsx(
          'relative flex items-end gap-2 border transition-colors',
          qaOnly
            ? 'ai-composer'
            : 'rounded-xl border-gray-200 bg-gray-50 p-2 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/20',
          isDragActive ? 'border-blue-500 bg-blue-50/60 ring-2 ring-blue-200' : 'border-gray-200',
          isReadOnly && 'opacity-70',
        )}
        onDragEnter={canAttachFiles ? handleDragEnter : undefined}
        onDragLeave={canAttachFiles ? handleDragLeave : undefined}
        onDragOver={canAttachFiles ? handleDragOver : undefined}
        onDrop={canAttachFiles ? handleDrop : undefined}
      >
        {canAttachFiles && isDragActive && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-blue-100/70 text-sm font-medium text-blue-700">
            Release to attach files
          </div>
        )}
        {isReadOnly && !qaOnly && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-white/70 text-sm font-medium text-gray-500">
            Sign in to send a message
          </div>
        )}
        {!qaOnly && <div ref={taskHintMenuRef} className="relative">
          <button
            type="button"
            onClick={() => setTaskHintMenuOpen((prev) => !prev)}
            disabled={isReadOnly}
            className={clsx(
              'inline-flex items-center gap-1 rounded-lg border bg-white px-2 py-1.5 text-[11px] font-semibold text-gray-700 shadow-sm transition-colors',
              isReadOnly ? 'cursor-not-allowed opacity-60' : 'border-gray-200 hover:bg-gray-50',
            )}
            title="Override the intent router for this chat"
          >
            {selectedTaskHintLabel}
            <ChevronDown className="h-3.5 w-3.5 text-gray-400" />
          </button>
          {taskHintMenuOpen && !isReadOnly && (
            <div className="absolute left-0 bottom-full mb-2 w-64 overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg">
              <div className="px-3 py-2 text-[11px] font-semibold text-gray-500">Task preference</div>
              {taskHintOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    onTaskHintChange(opt.id);
                    setTaskHintMenuOpen(false);
                  }}
                  className={clsx(
                    'w-full px-3 py-2 text-left text-sm hover:bg-gray-50',
                    taskHint === opt.id ? 'bg-blue-50 text-blue-700' : 'text-gray-700',
                  )}
                  title={opt.description}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{opt.label}</span>
                    {taskHint === opt.id && <Check className="h-4 w-4 text-blue-600" />}
                  </div>
                  <div className="mt-0.5 text-[11px] text-gray-500">{opt.description}</div>
                </button>
              ))}
            </div>
          )}
        </div>}
        {!qaOnly && <button
          type="button"
          onClick={onAttachmentButton}
          className={clsx('rounded-lg p-2 text-gray-500 transition-colors', composerDisabled ? 'cursor-not-allowed opacity-50' : 'hover:text-gray-900')}
          disabled={composerDisabled}
          title="Attach image"
        >
          <Paperclip size={16} />
        </button>}
        <textarea
          ref={inputRef}
          value={input}
          onChange={(event) => onInputChange(event.target.value)}
          onPaste={canAttachFiles ? onPaste : undefined}
          onKeyDown={handleKeyDown}
          placeholder={qaOnly
            ? !hasActiveCase
              ? 'Open a case to ask about its signaling flow'
              : isReadOnly
                ? 'Sign in to ask about this case'
                : 'Ask about the flow, a message, or an IE…'
            : 'Message AI in English'}
          aria-label="Your question"
          className="custom-scrollbar flex-1 resize-none border-none bg-transparent px-2 py-1 text-sm focus:ring-0"
          rows={1}
          disabled={composerDisabled}
        />
        <button
          type="submit"
          disabled={composerDisabled || (!input.trim() && !hasSendableAttachment)}
          className={clsx(
            'rounded-lg p-2 transition-colors',
            input.trim() || hasSendableAttachment
              ? composerDisabled
                ? 'cursor-not-allowed bg-gray-200 text-gray-400'
                : 'bg-blue-600 text-white hover:bg-blue-700'
              : 'cursor-not-allowed bg-gray-200 text-gray-400',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-2 focus-visible:ring-offset-white',
          )}
          title="Send message"
          aria-label="Send message"
        >
          <Send size={16} />
        </button>
      </div>
      {!qaOnly && <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        multiple
        accept={accept}
        onChange={onAttachmentChange}
      />}
      {!qaOnly && pendingAttachments.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {pendingAttachments.map((att) => (
            <div key={att.id} className="flex items-center gap-2 rounded-full border border-gray-200 bg-white px-3 py-1 text-xs text-gray-600 shadow-sm">
              <span className="inline-flex items-center gap-1 font-semibold">
                <Paperclip size={12} />
                {att.file.name}
              </span>
              <span className="text-[11px] text-gray-400">{formatBytes(att.file.size)}</span>
              <button
                type="button"
                onClick={() => removeAttachment(att.id)}
                className="rounded text-gray-400 transition-colors hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-2 focus-visible:ring-offset-white"
                title="Remove attachment"
                aria-label="Remove attachment"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      {!qaOnly && attachmentError && <p className="mt-2 text-xs text-red-500">{attachmentError}</p>}
    </>
  );
}
