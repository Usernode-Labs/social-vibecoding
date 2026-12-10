export default async function adminOnly(_input, { user, role }) {
  return { ok: true, user: user.username, role };
}
