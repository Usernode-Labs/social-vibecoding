'use strict';

// #4803: a new feedback edit window on the disposable after copy. GitHub
// credentials stay out of staging, so the shots member cannot file a report
// through the UI. This fake receipt lets them open the real profile/editor.
// Its five minutes start at boot; a restart never refreshes that deadline.
// Nothing in the product branches on this fixture or reports a fake save.
//
// #7979: a second receipt, its stored request and one reply on that request's
// thread, so Your feedback can show the reply row, the newest-activity order
// and the reply count on a fresh staging copy. The first receipt is dated
// after this one but before the reply, so the reply moves the new item above
// the old one. The reply is a stored message from an obviously fake person.
async function seedStagingFeedback(pool, config) {
  if (process.env.USERNODE_ENV !== 'staging') return;
  await pool.query(`
    INSERT INTO feedback_reports
      (id, user_id, target, app_id, issue_owner, issue_repo, issue_number,
       title, description, created_at, body_prefix, body_suffix)
    SELECT 9904803, u.id, 'platform', a.id, 'shots-fixture', 'feedback', 4803,
           $2, $3, NOW() - INTERVAL '10 seconds', $4, ''
      FROM users u JOIN apps a ON a.slug = $1
     WHERE u.username = 'usernode-capture'
    ON CONFLICT (id) DO NOTHING`, [
    config.selfAppSlug,
    '[staging fixture] Correct a typo after sendding feedback',
    '[staging fixture] I want to correct a typo after sending my feedback.',
    '**Source:** Homeroom user (usernode-capture)\n\n**Description:**\n',
  ]);

  await pool.query(`
    INSERT INTO users (username, password, is_synthetic, display_name)
    VALUES ('staging-feedback-helper', 'staging-demo-not-a-login', TRUE, 'Feedback helper')
    ON CONFLICT (username) DO NOTHING`);
  const helper = (await pool.query(
    `SELECT id FROM users WHERE username = 'staging-feedback-helper' LIMIT 1`
  )).rows[0];
  const member = (await pool.query(
    `SELECT id FROM users WHERE username = 'usernode-capture' LIMIT 1`
  )).rows[0];
  const selfApp = (await pool.query(
    `SELECT id FROM apps WHERE slug = $1 LIMIT 1`, [config.selfAppSlug]
  )).rows[0];
  if (!helper || !member || !selfApp) return;

  const title = '[staging fixture] A request whose feedback has a reply';
  await pool.query(`
    INSERT INTO requests (app_id, number, title, body, created_by, author_login, created_at, updated_at)
    VALUES ($1, 9007979, $2,
            '[staging fixture] Obviously fake. This request gives a reply row in Your feedback.',
            $3, 'usernode-capture', NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 seconds')
    ON CONFLICT (app_id, number) DO NOTHING`, [selfApp.id, title, member.id]);

  await pool.query(`
    INSERT INTO feedback_reports
      (id, user_id, target, app_id, issue_owner, issue_repo, issue_number,
       title, description, created_at, body_prefix, body_suffix)
    VALUES (9907979, $1, 'app', $2, 'shots-fixture', 'feedback', 9007979,
            $3, '[staging fixture] I want to see the reply under my feedback.',
            NOW() - INTERVAL '2 days', NULL, NULL)
    ON CONFLICT (id) DO NOTHING`, [member.id, selfApp.id, title]);

  const reply = 'Thanks, I see it too. Does it also happen on wifi?';
  await pool.query(`
    INSERT INTO chat_messages (app_id, user_id, content, msg_type, thread_type, thread_ref, created_at)
    SELECT $1, $2, $3, 'message', 'issue', 9007979, NOW() - INTERVAL '2 seconds'
     WHERE NOT EXISTS (
       SELECT 1 FROM chat_messages
        WHERE app_id = $1 AND thread_type = 'issue' AND thread_ref = 9007979
          AND user_id = $2 AND content = $3
     )`, [selfApp.id, helper.id, reply]);
}

module.exports = { seedStagingFeedback };
