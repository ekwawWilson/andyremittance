import { ImageResponse } from 'next/og';

// App icon drawn in code (no image files needed — the standalone server does not
// serve a public/ folder). Navy brand panel with "AD" and a blue accent bar,
// matching the login screen.
//
// `maskable` keeps the mark inside the central safe zone so Android can crop
// the icon to a circle or squircle without cutting the letters.
export function renderAppIcon(size: number, { maskable = false, rounded = false } = {}) {
  const scale = maskable ? 0.62 : 0.8;
  const mark = Math.round(size * scale);

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#0f172a',
          borderRadius: rounded ? Math.round(size * 0.2) : 0,
        }}
      >
        <div
          style={{
            width: mark,
            height: mark,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              color: '#ffffff',
              fontSize: Math.round(mark * 0.52),
              fontWeight: 800,
              letterSpacing: -Math.round(mark * 0.02),
              lineHeight: 1,
            }}
          >
            AD
          </div>
          <div
            style={{
              marginTop: Math.round(mark * 0.06),
              width: Math.round(mark * 0.5),
              height: Math.max(2, Math.round(mark * 0.06)),
              background: '#3b82f6',
              borderRadius: Math.round(mark * 0.03),
            }}
          />
        </div>
      </div>
    ),
    { width: size, height: size }
  );
}
