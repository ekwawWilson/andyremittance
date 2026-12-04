import { renderAppIcon } from '@/lib/pwa/icon';

// GET /pwa-icons/192 | /pwa-icons/512 | /pwa-icons/maskable-512
// Icons referenced by the web app manifest.
const VARIANTS: Record<string, { size: number; maskable?: boolean }> = {
  '192': { size: 192 },
  '512': { size: 512 },
  'maskable-512': { size: 512, maskable: true },
};

export const dynamic = 'force-static';

export function generateStaticParams() {
  return Object.keys(VARIANTS).map((variant) => ({ variant }));
}

export async function GET(_req: Request, { params }: { params: Promise<{ variant: string }> }) {
  const { variant } = await params;
  const v = VARIANTS[variant];
  if (!v) return new Response('Not found', { status: 404 });
  const img = renderAppIcon(v.size, { maskable: v.maskable });
  img.headers.set('Cache-Control', 'public, max-age=86400');
  return img;
}
