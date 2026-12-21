import { createFileRoute, Link } from '@tanstack/react-router';

export const Route = createFileRoute('/')({ component: Home });

// Placeholder. The first real version replaces this screen and sets the look
// (CLAUDE.md, "Design"). Do not copy its layout.
function Home() {
  return (
    <main className="page-column flex flex-col gap-6 px-4 py-10">
      <header className="flex flex-col gap-2">
        <h1 className="text-title">{document.title}</h1>
        <p className="text-body text-muted">
          Everything on this screen is a placeholder. Ask Homeroom bot for the app you want.
        </p>
      </header>
      <nav className="list" aria-label="Examples">
        <Link className="list-row hover:bg-raised" to="/example">
          Shared data example
        </Link>
      </nav>
    </main>
  );
}
