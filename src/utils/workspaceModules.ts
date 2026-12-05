// Shared with React.lazy so navigation intent warms the same module cache.
export const loadPreviewMode = () => import('../components/PreviewMode');
export const loadTruthMode = () => import('../components/TruthMode');
export const loadAIChat = () => import('../components/AIChat');

export function preloadWorkspaceMode(mode: 'ai' | 'preview' | 'truth') {
  const load = mode === 'ai' ? loadAIChat : mode === 'preview' ? loadPreviewMode : loadTruthMode;
  // A failed speculative request must not interrupt navigation; entry retries.
  void load().catch(() => {});
}
