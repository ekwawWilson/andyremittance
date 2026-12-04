import { renderAppIcon } from '@/lib/pwa/icon';

// Browser tab / desktop shortcut icon.
export const size = { width: 64, height: 64 };
export const contentType = 'image/png';

export default function Icon() {
  return renderAppIcon(64, { rounded: true });
}
