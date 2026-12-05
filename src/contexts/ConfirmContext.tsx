import { useCallback, useMemo, useState } from 'react';
import ConfirmDialog, { type ConfirmDialogOptions } from '../components/ConfirmDialog';
import { ConfirmContext, type ConfirmContextType } from './confirmContextBase';

type ConfirmRequest = {
  options: ConfirmDialogOptions;
  resolve: (value: boolean) => void;
};

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);

  const close = useCallback((value: boolean) => {
    setRequest((current) => {
      if (!current) return null;
      current.resolve(value);
      return null;
    });
  }, []);

  const confirm = useCallback((options: ConfirmDialogOptions) => {
    if (typeof window === 'undefined') return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      setRequest((current) => {
        current?.resolve(false);
        return { options, resolve };
      });
    });
  }, []);

  const value = useMemo<ConfirmContextType>(() => ({ confirm }), [confirm]);

  return (
    <ConfirmContext.Provider value={value}>
      {children}
      <ConfirmDialog
        open={Boolean(request)}
        options={request?.options ?? { title: '' }}
        onCancel={() => close(false)}
        onConfirm={() => close(true)}
      />
    </ConfirmContext.Provider>
  );
}
