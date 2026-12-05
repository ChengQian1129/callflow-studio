type DesktopEnvironment = {
  singleUser?: boolean;
  canResumePrimaryDraft?: boolean;
};

export function desktopEnvironment(): DesktopEnvironment | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as Window & { callflowDesktop?: DesktopEnvironment }).callflowDesktop;
}
