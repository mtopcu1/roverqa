import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { createApi } from './data/source.js';
import './styles/app.css';

const root = document.getElementById('root');
if (root) {
  const api = await createApi();
  createRoot(root).render(
    <StrictMode>
      <App api={api} />
    </StrictMode>,
  );
}
