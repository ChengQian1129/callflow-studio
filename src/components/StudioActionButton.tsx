import type { ButtonHTMLAttributes } from 'react';
import { Button as GlassButton } from 'glisse';
import 'glisse/styles.css';
import { desktopEnvironment } from '../utils/desktopEnvironment';

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean };

export default function StudioActionButton({ primary, className, ...props }: Props) {
  if (!desktopEnvironment()?.openFileMenu) {
    return <button type="button" className={className} {...props} />;
  }
  return <GlassButton type="button" variant={primary ? 'filled' : 'glass'}
    data-theme="light" className="studio-glass-action" {...props} />;
}
