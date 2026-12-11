# Recovering a platform preview blocked by tables roles

An older conductor can refuse to prepare a platform preview with `Database provisioner login does not match its required privileges` after it creates a tables project. On PostgreSQL 16 and later the creator of a role receives an administrative membership. The tables function and migration roles have BYPASSRLS. The older validator rejects both memberships. The corrected validator recognizes the provisioner's own tenant roles from the catalog. A release already running the correction needs no role changes.

## Confirm the incident

Run the deployed and candidate provisioner validators in read-only transactions on the primary and preview servers. Use a separate process for this diagnostic. The deployed check must reject the login and the candidate must accept it. Check the single project and preview under test, their current database names, and the deployed conductor revision.

For a rollout blocked by the old conductor, the bridge below temporarily limits the two execution roles on each affected server. Obtain the operator's approval for the exact four roles, the time window, and restoration before applying it. Pause tests, new tables project creation, and releases, migrations and erasure operations for affected pilot projects during the window. A schema check can refuse the temporarily restricted roles. Coordinate with other operators so a role cannot be recreated or intentionally changed during recovery.

## Record the original state

Use a separate psql session on each server as its bootstrap administrator. Set the psql variables `fn`, `mig`, and `provisioner` to the two approved role names for that server and the provisioner login. Set `ON_ERROR_STOP` on. Confirm the server and current administrator. The original creator grant belongs to bootstrap role OID 10. Use that same grantor when restoring it.

Save both ordered results outside the database. The first result must contain exactly two NOLOGIN, BYPASSRLS roles with all the other listed privilege attributes false. Inspect the second result in both directions. On each role the bootstrap administrator has granted the provisioner ADMIN only, and the provisioner's self-grant has INHERIT and SET only. The Wasm login's grant has SET only. Abort on unexpected roles, memberships or grantors. Verify there are no further rejected provisioner memberships on either server.

```sql
SELECT oid, rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
       rolreplication, rolbypassrls
FROM pg_catalog.pg_roles WHERE rolname IN (:'fn', :'mig') ORDER BY oid;

SELECT roleid, member, grantor, admin_option, inherit_option, set_option
FROM pg_catalog.pg_auth_members
WHERE roleid IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN (:'fn', :'mig'))
   OR member IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN (:'fn', :'mig'))
ORDER BY roleid, member, grantor;
```

## Open the approved window

Immediately recheck the OIDs and snapshots, then execute on each server:

```sql
BEGIN;
ALTER ROLE :"fn" NOBYPASSRLS;
ALTER ROLE :"mig" NOBYPASSRLS;
COMMIT;
```

Run the deployed validator on both servers. Recheck the same Homeroom proposal. Keep the original role snapshots. The deployed conductor calls `homeroom_adopt_app_roles()` during provisioning. While BYPASSRLS is off, adoption can change the bootstrap grant's INHERIT and SET options on these two roles.

## Restore on success, failure, interruption or expiry

Restore every server whose transaction committed. If the second server fails, restore the first immediately. A disconnected session after COMMIT leaves the change in place. Reconnect and compare the catalogs with the saved snapshots before continuing. Restore when the legacy staging work is finished or when the approved window expires, whichever comes first.

Verify the role OIDs still match, the roles remain NOLOGIN, and the only catalog differences are the expected flags and the potential adoption change above. With a different role identity or any unexplained change, stop and involve the database operator. As the original bootstrap grantor, restore on each server:

```sql
BEGIN;
GRANT :"fn", :"mig" TO :"provisioner" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
ALTER ROLE :"fn" BYPASSRLS;
ALTER ROLE :"mig" BYPASSRLS;
-- Repeat both snapshot queries here. Compare every value with the originals.
-- COMMIT only on an exact match; otherwise ROLLBACK and escalate.
```

Verify the snapshots again after commit. Re-run the candidate validator in a read-only transaction on both servers. The previous binary will again report the original error until the corrected release runs. A further recovery window needs fresh approval.

Once the platform update is healthy, open the original private proposal via Workshop's **Try it**, add a unique preview row, and reload the published list to check that it excludes that row. After the owner merges the private project's additive update, verify the published release changed, its pre-update row survived, and the preview-only row is still absent.
