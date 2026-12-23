import { createRootRoute, Outlet } from '@tanstack/react-router';
// Homeroom writes these lines from dapp.json on every build: who can see and change what.
import { accessLines } from '../../.homeroom/access';

export const Route = createRootRoute({ component: Layout });

function Layout() {
  return (
    <>
      <Outlet />
      <footer
        className="page-column mt-8 border-t border-line p-4 text-small text-muted"
        data-member-access
      >
        {accessLines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </footer>
    </>
  );
}
