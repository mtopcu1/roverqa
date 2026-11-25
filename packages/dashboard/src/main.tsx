import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { createApi } from './data/source.js';
import './styles/app.css';
import { readTheme } from './theme/theme.js';

// index.html already did this before first paint; repeat it in case its inline script was blocked.
document.documentElement.dataset.theme = readTheme();

const root = document.getElementById('root');
if (root) {
  const api = await createApi();
  createRoot(root).render(
    <StrictMode>
      <App api={api} />
    </StrictMode>,
  );
}
