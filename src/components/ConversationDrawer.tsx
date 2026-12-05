import clsx from 'clsx';
import { ConversationSummary } from '../types/ai';
import { Loader2, MessageSquarePlus, MoreHorizontal, Trash2, X, Check, XCircle } from 'lucide-react';
import { useMemo, useState, useEffect } from 'react';
import type { KeyboardEvent, ChangeEvent, FormEvent } from 'react';
import { motion } from 'motion/react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { useConfirm } from '../contexts/useConfirm';

interface ConversationDrawerProps {
  open: boolean;
  onClose: () => void;
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  onSelect: (conversationId: string) => void;
  onCreate: () => void;
  onRename?: (conversationId: string, nextTitle: string) => Promise<void> | void;
  onDelete?: (conversationId: string) => Promise<void> | void;
  loading?: boolean;
}

export default function ConversationDrawer({
  open,
  onClose,
  conversations,
  activeConversationId,
  onSelect,
  onCreate,
  onRename,
  onDelete,
  loading,
}: ConversationDrawerProps) {
  const dialogRef = useFocusTrap<HTMLDivElement>(open, onClose);
  useBodyScrollLock(open);
  const { confirm } = useConfirm();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const DEFAULT_VISIBLE = 20;
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE);

  useEffect(() => {
    setVisibleCount(DEFAULT_VISIBLE);
  }, [conversations]);

  const visibleConversations = useMemo(
    () => conversations.slice(0, visibleCount),
    [conversations, visibleCount],
  );

  const triggerRenameMode = (conversationId: string, currentTitle?: string | null) => {
    if (!onRename) return;
    setRenamingId(conversationId);
    setRenameValue(currentTitle || '');
    setRenameError(null);
    setActionError(null);
  };

  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>, conversationId: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(conversationId);
    }
  };

  const handleRenameSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renamingId || !onRename) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameError('Title cannot be empty');
      return;
    }
    try {
      await onRename(renamingId, trimmed);
      setRenamingId(null);
      setRenameValue('');
      setRenameError(null);
    } catch (error: unknown) {
      setRenameError(error instanceof Error ? error.message : 'Failed to rename conversation');
    }
  };

  const handleRenameChange = (event: ChangeEvent<HTMLInputElement>) => {
    setRenameValue(event.target.value);
    setRenameError(null);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameValue('');
    setRenameError(null);
  };

  const handleDelete = async (conversationId: string) => {
    if (!onDelete) return;
    const confirmed = await confirm({
      title: 'Delete this conversation?',
      description: 'This action cannot be undone.',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!confirmed) return;
    setDeletingId(conversationId);
    try {
      await onDelete(conversationId);
      if (renamingId === conversationId) {
        cancelRename();
      }
      setActionError(null);
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : 'Failed to delete conversation');
    } finally {
      setDeletingId((current) => (current === conversationId ? null : current));
    }
  };

  const canRename = Boolean(onRename);
  const canDelete = Boolean(onDelete);

  if (!open) return null;

  return (
    <motion.div
      ref={dialogRef}
      initial={{ x: '-100%' }}
      animate={{ x: 0 }}
      exit={{ x: '-100%' }}
      transition={{ type: 'spring', damping: 25, stiffness: 300 }}
      className="fixed inset-y-0 left-0 z-40 flex h-full w-80 max-w-full flex-col border-r border-gray-200 bg-white shadow-xl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="conversation-drawer-title"
      tabIndex={-1}
    >
      <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
        <div>
          <p id="conversation-drawer-title" className="text-xs font-semibold uppercase tracking-wide text-gray-400">Conversations</p>
          <p className="text-sm font-semibold text-gray-900">
            {loading ? 'Loading…' : `${conversations.length} active`}
          </p>
          {actionError && <p className="text-xs text-red-600">{actionError}</p>}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full border border-gray-200 p-1 text-gray-500 hover:text-gray-900"
          title="Close"
          aria-label="Close"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-3 custom-scrollbar">
        {onCreate && (
          <div className="sticky top-0 z-10 mb-3 bg-white pb-2">
            <button
              type="button"
              onClick={onCreate}
              className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-blue-600 px-4 py-2 text-sm font-semibold text-white shadow hover:bg-blue-700"
            >
              <MessageSquarePlus className="h-4 w-4" />
              New conversation
            </button>
          </div>
        )}
        {loading ? (
          <div className="flex items-center justify-center py-8 text-sm text-gray-500">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading conversations…
          </div>
        ) : conversations.length ? (
          <ul className="space-y-2">
            {visibleConversations.map((conversation) => {
              const isActive = conversation.conversationId === activeConversationId;
              return (
                <li key={conversation.conversationId}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelect(conversation.conversationId)}
                    onKeyDown={(event) => handleCardKeyDown(event, conversation.conversationId)}
                    className={clsx(
                      'w-full rounded-xl border px-3 py-2 text-left shadow-sm transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60',
                      isActive
                        ? 'border-blue-400 bg-blue-50 text-blue-900'
                        : 'border-gray-200 bg-white text-gray-800 hover:border-blue-200 hover:bg-blue-50/40',
                    )}
                  >
                    <div className="flex items-center justify-between text-xs text-gray-500">
                      <span>
                        {conversation.lastMessageAt
                          ? new Date(conversation.lastMessageAt).toLocaleString()
                          : 'No history'}
                      </span>
                      <span className="relative flex items-center gap-1">
                        {canDelete && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              handleDelete(conversation.conversationId);
                            }}
                            disabled={deletingId === conversation.conversationId}
                            className="rounded-full border border-gray-200 bg-white/70 p-1 text-gray-500 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                            title="Delete conversation"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                        {canRename && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              triggerRenameMode(conversation.conversationId, conversation.title || undefined);
                            }}
                            className="rounded-full border border-gray-200 bg-white/70 p-1 text-gray-500 hover:text-gray-900"
                            title="Rename conversation"
                          >
                            <MoreHorizontal className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    </div>
                    {renamingId === conversation.conversationId ? (
                      <form className="mt-2 space-y-2" onSubmit={handleRenameSubmit}>
                        <input
                          type="text"
                          value={renameValue}
                          onChange={handleRenameChange}
                          autoFocus
                          className={clsx(
                            'w-full rounded-md border px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/50',
                            renameError ? 'border-red-300' : 'border-gray-300',
                          )}
                          placeholder="Conversation title"
                        />
                        {renameError && <p className="text-xs text-red-600">{renameError}</p>}
                        <div className="flex gap-2">
                          <button
                            type="submit"
                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-blue-600 px-2 py-1 text-xs font-semibold text-white hover:bg-blue-700"
                          >
                            <Check className="h-3 w-3" />
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={cancelRename}
                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-gray-200 px-2 py-1 text-xs font-semibold text-gray-600 hover:bg-gray-50"
                          >
                            <XCircle className="h-3 w-3" />
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : (
                      <div className="mt-1 text-sm font-semibold text-gray-900">
                        {conversation.title || 'New conversation'}
                      </div>
                    )}
                    {conversation.summary && (
                      <p className="mt-1 line-clamp-2 text-xs text-gray-500">{conversation.summary}</p>
                    )}
                    {conversation.lastIntent && (
                      <span className="mt-2 inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                        {conversation.lastIntent}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="rounded-xl border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">
            No conversations yet.
          </div>
        )}
        {conversations.length > visibleCount && (
          <div className="pt-3 text-center">
            <button
              type="button"
              onClick={() => setVisibleCount((prev) => Math.min(conversations.length, prev + DEFAULT_VISIBLE))}
              className="rounded-full border border-gray-200 px-3 py-1 text-xs font-semibold text-gray-600 hover:bg-gray-100"
            >
              Show more ({visibleCount}/{conversations.length})
            </button>
          </div>
        )}
      </div>
    </motion.div>
  );
}
