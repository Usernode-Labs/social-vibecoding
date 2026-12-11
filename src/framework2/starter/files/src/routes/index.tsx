import { createFileRoute, Link } from '@tanstack/react-router';

export const Route = createFileRoute('/')({ component: Home });

function Home() {
  return (
    <main>
      <h1>{document.title}</h1>
      <div className="un-group">
        <Link className="un-group-row" to="/example">
          Shared data example
        </Link>
      </div>
    </main>
  );
}
