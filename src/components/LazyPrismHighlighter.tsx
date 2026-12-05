import { useEffect, useState } from 'react';
import type { CSSProperties, ComponentType } from 'react';

type PrismTheme = Record<string, unknown>;
type ThemeName = 'vsc-dark-plus' | 'one-light';

type PrismHighlighterProps = {
  language: string;
  style: PrismTheme;
  PreTag?: string;
  customStyle?: CSSProperties;
  children: string;
};

let cachedPrismComponent: ComponentType<PrismHighlighterProps> | null = null;
let prismComponentPromise: Promise<ComponentType<PrismHighlighterProps>> | null = null;

const cachedThemes: Partial<Record<ThemeName, PrismTheme>> = {};
const themePromises: Partial<Record<ThemeName, Promise<PrismTheme>>> = {};

const loadPrismComponent = async (): Promise<ComponentType<PrismHighlighterProps>> => {
  if (cachedPrismComponent) return cachedPrismComponent;
  if (!prismComponentPromise) {
    prismComponentPromise = import('react-syntax-highlighter/dist/esm/prism-async-light').then((mod) => {
      const PrismAsyncLight = mod.default as unknown as ComponentType<PrismHighlighterProps>;
      cachedPrismComponent = PrismAsyncLight;
      return PrismAsyncLight;
    });
  }
  return prismComponentPromise;
};

const loadTheme = async (theme: ThemeName): Promise<PrismTheme> => {
  const cached = cachedThemes[theme];
  if (cached) return cached;
  const existingPromise = themePromises[theme];
  if (existingPromise) return existingPromise;

  const promise =
    theme === 'one-light'
      ? import('react-syntax-highlighter/dist/esm/styles/prism/one-light').then((mod) => mod.default as PrismTheme)
      : import('react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus').then((mod) => mod.default as PrismTheme);

  themePromises[theme] = promise.then((value) => {
    cachedThemes[theme] = value;
    return value;
  });
  return themePromises[theme]!;
};

type LazyPrismHighlighterProps = {
  code: string;
  language: string;
  theme: ThemeName;
  customStyle?: CSSProperties;
};

export default function LazyPrismHighlighter({ code, language, theme, customStyle }: LazyPrismHighlighterProps) {
  const [Prism, setPrism] = useState<ComponentType<PrismHighlighterProps> | null>(() => cachedPrismComponent);
  const [style, setStyle] = useState<PrismTheme | null>(() => cachedThemes[theme] ?? null);

  useEffect(() => {
    let cancelled = false;
    void loadPrismComponent().then((loaded) => {
      if (cancelled) return;
      setPrism(() => loaded);
    });
    void loadTheme(theme).then((loaded) => {
      if (cancelled) return;
      setStyle(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [theme]);

  if (!Prism || !style) {
    return (
      <pre style={{ margin: 0, borderRadius: '0.5rem', overflowX: 'auto', padding: '0.9em', ...(customStyle || {}) }}>
        <code>{code}</code>
      </pre>
    );
  }

  return (
    <Prism style={style} language={language} PreTag="div" customStyle={customStyle}>
      {code}
    </Prism>
  );
}
