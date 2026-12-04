import type { MetadataRoute } from 'next';

// Web app manifest — makes PETROS installable on desktop (Chrome/Edge) and phones.
// Served at /manifest.webmanifest and linked automatically by Next.js.
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'PETROS — Andy D Enterprise',
    short_name: 'PETROS',
    description: 'Canada to Ghana money transfer management',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#0f172a',
    theme_color: '#0f172a',
    icons: [
      { src: '/pwa-icons/192', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/pwa-icons/512', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/pwa-icons/maskable-512', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
