import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/base.css';
import '../styles/skeleton.css';
import { sanitizeStoredPreferences } from '../theme/preferences';
import { App } from './App';

sanitizeStoredPreferences();

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
