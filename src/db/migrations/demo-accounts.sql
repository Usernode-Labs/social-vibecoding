-- Demo accounts (services/demo-accounts/README.md): a shared sign-in a
-- presenter uses on a call with a prospective user, which lands each sign-in
-- in a disposable copy of a made-up community of its own.

-- A door is what the presenter types at the ordinary sign-in: its name in
-- the username box, its password in the password box. The name is always a
-- reserved handle (services/usernames.js isReserved), so no account can ever
-- be registered under it. `scenario` names the story a copy is made from
-- (services/demo-accounts/scenarios); `pool_size` copies are kept made and
-- waiting, so a sign-in never waits for one to be built; a lease lasts
-- `lease_minutes`, or until the presenter signs out.
CREATE TABLE IF NOT EXISTS demo_doors (
  id SERIAL PRIMARY KEY,
  name VARCHAR(32) NOT NULL UNIQUE CHECK (name = LOWER(name)),
  scenario VARCHAR(40) NOT NULL,
  password_hash TEXT NOT NULL,
  pool_size INTEGER NOT NULL DEFAULT 1 CHECK (pool_size BETWEEN 0 AND 5),
  lease_minutes INTEGER NOT NULL DEFAULT 90 CHECK (lease_minutes BETWEEN 15 AND 480),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- The door's password, hashed: never readable in the SQL console
-- (debug-access.js DENIED_COLUMNS), never copied to a preview.
COMMENT ON COLUMN demo_doors.password_hash IS 'staging:private';

-- One copy of a scenario: its presenter (a test account that signs in
-- through the door), its made-up members (synthetic accounts), its app and
-- the change waiting for the presenter's vote. A copy is used by one
-- sign-in and then taken down, never reset and reused, so two presenters
-- signed in through the same door never see each other's votes.
--
--   provisioning  being made: `phase` says how far it got
--   ready         made and waiting for a sign-in
--   leased        a presenter is signed in to it until `lease_expires_at`
--   retiring      being taken down
--   retired       taken down; the row stays as the record
--   failed        could not be made or taken down; `failure` says why
CREATE TABLE IF NOT EXISTS demo_copies (
  id SERIAL PRIMARY KEY,
  door_id INTEGER REFERENCES demo_doors(id) ON DELETE SET NULL,
  scenario VARCHAR(40) NOT NULL,
  scenario_version INTEGER NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'provisioning'
    CHECK (state IN ('provisioning', 'ready', 'leased', 'retiring', 'retired', 'failed')),
  phase VARCHAR(32),
  presenter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  app_id INTEGER REFERENCES apps(id) ON DELETE SET NULL,
  -- The made-up members, by the scenario's keys: { "tom": 123, … }.
  cast_ids JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- The open change: its platform operation's request id (asked again under
  -- the same id until it answers) and, once opened, its proposal.
  change_request_id UUID,
  change_session_id INTEGER REFERENCES chat_sessions(id) ON DELETE SET NULL,
  failure TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ready_at TIMESTAMPTZ,
  leased_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS demo_copies_door_state_idx ON demo_copies (door_id, state);
CREATE INDEX IF NOT EXISTS demo_copies_open_idx ON demo_copies (state)
  WHERE state IN ('provisioning', 'ready', 'leased', 'retiring');

-- The copy an account belongs to: its presenter and its made-up members.
-- The containment (services/demo-accounts/guard.js) reads it off req.user,
-- and the copy's teardown finds them by it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS demo_copy_id INTEGER REFERENCES demo_copies(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS users_demo_copy_idx ON users (demo_copy_id) WHERE demo_copy_id IS NOT NULL;
