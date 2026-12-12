import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@tensorsquare/ui/tensorbank.css';
import '@tensorsquare/ui/square.css';
import '@tensorsquare/ui/nav.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Lets the browser install TensorSquare as an app; it caches nothing.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
