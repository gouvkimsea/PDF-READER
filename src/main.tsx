import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

// Register offline-first PWA service worker (precaches app shell, fonts, and PDF.js worker)
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  registerSW({
    immediate: true,
    onOfflineReady() {
      // Service worker precache is ready for offline launches
    },
  });
}

createRoot(document.getElementById('root')!).render(<App />);
