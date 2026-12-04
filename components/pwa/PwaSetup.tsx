'use client';

import { useEffect, useState } from 'react';

// Registers the service worker and shows an "Install app" button when the
// browser says PETROS can be installed (Chrome/Edge on desktop, Chrome on Android).
// On iPhone/iPad, installing is done from Safari: Share → Add to Home Screen.

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

const DISMISS_KEY = 'petros-install-dismissed';

function readDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

function writeDismissed() {
  try {
    localStorage.setItem(DISMISS_KEY, '1');
  } catch {
    /* storage unavailable — the button simply returns next visit */
  }
}

export default function PwaSetup() {
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null);

  useEffect(() => {
    if (process.env.NODE_ENV === 'production' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => {
        console.warn('Service worker registration failed:', err);
      });
    }

    const onPrompt = (e: Event) => {
      e.preventDefault();
      if (!readDismissed()) setPromptEvent(e as InstallPromptEvent);
    };
    const onInstalled = () => setPromptEvent(null);

    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  if (!promptEvent) return null;

  const install = async () => {
    await promptEvent.prompt();
    await promptEvent.userChoice.catch(() => null);
    setPromptEvent(null);
  };

  const dismiss = () => {
    writeDismissed();
    setPromptEvent(null);
  };

  return (
    <div className="fixed bottom-4 right-4 left-4 sm:left-auto z-50 flex items-center gap-3 rounded-xl bg-[#0f172a] text-white shadow-lg px-4 py-3 sm:max-w-sm print:hidden">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold">Install PETROS</p>
        <p className="text-xs text-slate-300">Open it like an app from your desktop or home screen.</p>
      </div>
      <button
        type="button"
        onClick={install}
        className="shrink-0 rounded-lg bg-blue-500 hover:bg-blue-600 px-3 py-1.5 text-sm font-medium"
      >
        Install
      </button>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss"
        className="shrink-0 text-slate-400 hover:text-white text-lg leading-none px-1"
      >
        ×
      </button>
    </div>
  );
}
