import { createRootRoute, Outlet } from '@tanstack/react-router';

export const Route = createRootRoute({ component: Layout });

function Layout() {
  return (
    <>
      <Outlet />
      <footer data-member-access>{MEMBERS_POLICY}</footer>
    </>
  );
}
