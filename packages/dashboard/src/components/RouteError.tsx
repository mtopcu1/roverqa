// Shown instead of a blank window when a page throws while rendering.
import { Link, useRouteError } from 'react-router';
import { errorText, usePageTitle } from './ui.js';

export function RouteError() {
  const error = useRouteError();
  usePageTitle('Something went wrong');
  return (
    <main className="route-error" role="alert">
      <h1>Something went wrong</h1>
      <p className="muted">This page stopped with an error. The rest of the dashboard still works.</p>
      <pre className="mono">{errorText(error)}</pre>
      <div className="row">
        <Link to="/" className="btn primary" reloadDocument>
          Back to Overview
        </Link>
        <button type="button" className="btn" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </main>
  );
}
