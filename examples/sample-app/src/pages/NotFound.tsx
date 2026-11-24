import { Link } from 'react-router';

export function NotFound() {
  return (
    <div className="page empty-state">
      <h1>Page not found</h1>
      <p className="muted">The page you are looking for does not exist or was moved.</p>
      <Link to="/board" className="btn primary">
        Go to the board
      </Link>
    </div>
  );
}
