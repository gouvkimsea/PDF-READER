import React, { useState } from 'react';
import { Download, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  // Automatically suppress once launched as an installed standalone PWA
  if (isInstalled) {
    return null;
  }

  // Direct native install flow (Windows Chrome/Edge, Android Chrome, macOS Chrome)
  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        aria-label="Install SmartPDF app"
        title="Install SmartPDF for offline desktop & mobile use"
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-900 whitespace-nowrap shrink-0 sm:h-9 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 dark:hover:text-white"
      >
        <Download className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400" />
        <span className="hidden lg:inline">Install App</span>
      </button>
    );
  }

  // Guided install button for iOS Safari and browsers that surface install via browser menu
  return (
    <>
      <button
        type="button"
        onClick={() => setShowGuide(true)}
        aria-label="Install SmartPDF app"
        title="Install SmartPDF for offline use"
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-900 whitespace-nowrap shrink-0 sm:h-9 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 dark:hover:text-white"
      >
        <Download className="h-3.5 w-3.5 text-blue-700 dark:text-blue-400" />
        <span className="hidden lg:inline">{isIOS ? 'Install on iOS' : 'Install App'}</span>
      </button>

      {showGuide && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Install SmartPDF offline app"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-slate-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Install SmartPDF
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  Launch directly from your desktop or home screen — works completely offline.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Close install instructions"
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {isIOS ? (
              <ol className="mt-4 space-y-2 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                <li>
                  1. Tap the <strong>Share</strong> icon in the Safari toolbar.
                </li>
                <li>
                  2. Scroll down and select <strong>Add to Home Screen</strong>.
                </li>
                <li>
                  3. Tap <strong>Add</strong> to install SmartPDF for offline reading.
                </li>
              </ol>
            ) : (
              <ol className="mt-4 space-y-2 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                <li>
                  1. In Chrome or Edge on Windows/macOS, click the <strong>Install</strong> icon in the address bar (or open the browser menu <strong>⋮ → Cast, save, and share → Install SmartPDF</strong>).
                </li>
                <li>
                  2. On Android, open the browser menu and tap <strong>Add to Home screen / Install app</strong>.
                </li>
                <li>
                  3. Once installed, your imported PDFs, notes, bookmarks, search, and offline browser voices work without internet access.
                </li>
              </ol>
            )}

            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="mt-5 w-full rounded-lg bg-blue-700 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </>
  );
};
