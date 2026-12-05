import { createContext } from 'react';
import type { ConfirmDialogOptions } from '../components/ConfirmDialog';

export type ConfirmContextType = {
  confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
};

export const ConfirmContext = createContext<ConfirmContextType | undefined>(undefined);

