import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { Search, X } from 'lucide-react';
import clsx from 'clsx';

type Props = Omit<ComponentPropsWithoutRef<'input'>, 'value' | 'onChange' | 'type'> & {
  value: string;
  onValueChange: (value: string) => void;
  clearLabel: string;
};

export const WorkspaceSearch = forwardRef<HTMLInputElement, Props>(function WorkspaceSearch(
  { value, onValueChange, clearLabel, className, ...inputProps }, ref,
) {
  return (
    <div className={clsx('workspace-search', className)}>
      <Search size={15} aria-hidden="true" />
      <input {...inputProps} ref={ref} type="search" value={value} onChange={event => onValueChange(event.target.value)} />
      {value && <button type="button" aria-label={clearLabel} title={clearLabel} onClick={event => {
        event.currentTarget.parentElement?.querySelector('input')?.focus();
        onValueChange('');
      }}><X size={15} aria-hidden="true" /></button>}
    </div>
  );
});
