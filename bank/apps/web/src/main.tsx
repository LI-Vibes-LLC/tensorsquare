import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { SQUARE } from './square/square';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Lets the browser install TensorBank as an app (and send it shares); it caches nothing.
if (!SQUARE && 'serviceWorker' in navigator) { // TensorSquare fork (docs/fork-ledger.md)
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
