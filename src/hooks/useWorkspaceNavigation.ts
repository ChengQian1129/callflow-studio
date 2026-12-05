import { useCallback, useEffect, useRef, useState } from 'react';

export type Workspace = 'explore' | 'studio';
export type Section = 'ai' | 'build' | 'preview' | 'truth' | 'procedure';
export type ViewMode = Section | 'admin';

export const sectionsByWorkspace: Record<Workspace, readonly Section[]> = {
  explore: ['ai', 'preview', 'truth'],
  studio: ['ai', 'build', 'preview', 'truth', 'procedure'],
};
export const defaultSection: Record<Workspace, Section> = { explore: 'preview', studio: 'build' };
const memoryKey = 'callflow.workspaceSections.v1';

export function readWorkspaceRoute(url: URL): { workspace: Workspace; section: Section } {
  const requestedWorkspace = url.searchParams.get('workspace');
  const requestedView = url.searchParams.get('view');
  // Recorded Case links open Explore; Procedures belong to the Studio draft.
  const legacyCaseLink = !requestedWorkspace && !requestedView
    && Boolean(url.searchParams.get('ericssonCase') || url.searchParams.get('caseSource') === 'ericsson');
  const workspace: Workspace = requestedWorkspace === 'studio' || (!requestedWorkspace
    && (requestedView === 'build' || requestedView === 'procedure')) ? 'studio' : 'explore';
  const candidate = legacyCaseLink || requestedView === 'cases' ? 'preview' : requestedView;
  const section = sectionsByWorkspace[workspace].includes(candidate as Section)
    ? candidate as Section : defaultSection[workspace];
  return { workspace, section };
}

function readMemory(): Record<Workspace, Section> {
  const memory = { ...defaultSection };
  try {
    const saved = JSON.parse(sessionStorage.getItem(memoryKey) || '{}');
    for (const workspace of ['explore', 'studio'] as const) {
      if (sectionsByWorkspace[workspace].includes(saved?.[workspace])) memory[workspace] = saved[workspace];
    }
  } catch { /* Navigation still works when storage is unavailable. */ }
  return memory;
}

export function useWorkspaceNavigation() {
  const [initial] = useState(() => readWorkspaceRoute(new URL(window.location.href)));
  const [workspace, setWorkspace] = useState<Workspace>(initial.workspace);
  const [section, setSection] = useState<Section>(initial.section);
  // Admin remains an account action, outside the two workspace section lists.
  const [adminOpen, setAdminOpen] = useState(false);
  const current = useRef({ ...initial, adminOpen: false });
  const memory = useRef<Record<Workspace, Section>>(readMemory());

  const commit = useCallback((nextWorkspace: Workspace, nextSection: Section, history: 'push' | 'replace' | 'pop') => {
    current.current = { workspace: nextWorkspace, section: nextSection, adminOpen: false };
    memory.current[nextWorkspace] = nextSection;
    try { sessionStorage.setItem(memoryKey, JSON.stringify(memory.current)); } catch { /* optional */ }
    setWorkspace(nextWorkspace);
    setSection(nextSection);
    setAdminOpen(false);
    const url = new URL(window.location.href);
    url.searchParams.set('workspace', nextWorkspace);
    url.searchParams.set('view', nextSection);
    if (url.href !== window.location.href) {
      if (history === 'push') window.history.pushState(window.history.state, '', url);
      else window.history.replaceState(window.history.state, '', url);
    }
  }, []);

  useEffect(() => {
    const restore = () => {
      const route = readWorkspaceRoute(new URL(window.location.href));
      commit(route.workspace, route.section, 'pop');
    };
    const route = readWorkspaceRoute(new URL(window.location.href));
    commit(route.workspace, route.section, 'replace');
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [commit]);

  const switchWorkspace = useCallback((next: Workspace) => {
    if (next === current.current.workspace) return;
    commit(next, memory.current[next], 'push');
  }, [commit]);

  const setViewMode = useCallback((next: ViewMode) => {
    if (next === 'admin') {
      if (current.current.adminOpen) return;
      current.current.adminOpen = true;
      setAdminOpen(true);
      return;
    }
    const nextWorkspace = sectionsByWorkspace[current.current.workspace].includes(next)
      ? current.current.workspace : 'studio';
    if (!current.current.adminOpen && nextWorkspace === current.current.workspace && next === current.current.section) return;
    commit(nextWorkspace, next, 'push');
  }, [commit]);

  return { workspace, section, viewMode: adminOpen ? 'admin' as const : section, switchWorkspace, setViewMode };
}
