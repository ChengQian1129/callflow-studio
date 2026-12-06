type DesktopEnvironment = {
  singleUser?: boolean;
  canResumePrimaryDraft?: boolean;
  openFileMenu?: (x: number, y: number) => void;
};

export function desktopEnvironment(): DesktopEnvironment | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as Window & { callflowDesktop?: DesktopEnvironment }).callflowDesktop;
}
