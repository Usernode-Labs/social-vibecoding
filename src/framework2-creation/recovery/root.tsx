import { createRootRoute, Outlet } from '@tanstack/react-router';

export const Route = createRootRoute({ component: Layout });

function Layout() {
  return (
    <>
      <Outlet />
      <footer
        className="page-column mt-8 border-t border-line p-4 text-small text-muted"
        data-member-access
      >
        {MEMBERS_POLICY}
      </footer>
    </>
  );
}
