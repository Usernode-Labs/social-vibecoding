'use strict';
// #6049 item 3: a signed-out notice lands in the moderation queue, naming
// only what anybody may open. Real SQL, because the rule is in the queries.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client, Pool } = require('pg');
const moderation = require('../src/services/moderation');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a signed-out notice files a report with no account behind it (PostgreSQL)', async t => {
  const root = new Client({ connectionString:DSN, connectionTimeoutMillis:2000 });
  try { await root.connect(); } catch (err) { await root.end().catch(()=>{}); return t.skip(`Local test database unavailable: ${err.code}`); }
  const name = `public_report_test_${process.pid}`;
  let pool;
  try {
    await root.query(`CREATE DATABASE ${name}`);
    const url = new URL(DSN); url.pathname = '/'+name;
    pool = new Pool({ connectionString:url.toString(), max:5 });
    await pool.query(fs.readFileSync(path.join(__dirname,'../src/db/schema.sql'),'utf8'));
    const addUser = async (username, published=false) => (await pool.query(`INSERT INTO users (username,password,profile_published) VALUES ($1,'unused-test-password',$2) RETURNING id,username`, [username,published])).rows[0];
    const bob = await addUser('author', true); await addUser('hidden-person', false);
    const admin = { ...await addUser('moderator'), isAdmin:true, canAdminWrite:true };
    await pool.query('UPDATE users SET is_admin = TRUE WHERE id = $1', [admin.id]);
    const addApp = async (slug, visibility) => (await pool.query(`INSERT INTO apps (name,slug,created_by,view_visibility,collab_visibility) VALUES ($1,$2,$3,$4,$4) RETURNING id`, [`App ${slug}`,slug,bob.id,visibility])).rows[0];
    const open = await addApp('open-app','public'), closed = await addApp('closed-app','private');
    await pool.query(`INSERT INTO requests (app_id,number,title,body,created_by) VALUES ($1,7,'A reported request','Reported words',$2),($3,3,'Private','Hidden',$2)`, [open.id,bob.id,closed.id]);
    const voted = (await pool.query(`INSERT INTO chat_sessions (app_id,user_id,status,pr_number,pr_title,pr_body) VALUES ($1,$2,'promoted',41,'A reported change','What it does') RETURNING id`, [open.id,bob.id])).rows[0];
    await pool.query(`INSERT INTO chat_sessions (app_id,user_id,status,pr_number,pr_title) VALUES ($1,$2,'active',42,'A private draft')`, [open.id,bob.id]);
    const mails = [];
    const opts = { config:{ complianceEmail:'compliance@example.test' }, sendMail:(cfg, mail) => { mails.push(mail); } };
    const notice = (link, extra={}) => moderation.submitNotice(pool, { link, reason:'unsafe_content', detail:'This is illegal here', ...extra }, opts);
    const origin = 'https://my.onhomeroom.com/';

    // Refused: what a signed-out visitor cannot open, and a form not filled in.
    for (const link of [`${origin}#app/closed-app`, `${origin}#app/closed-app/dev/issues/3`, `${origin}#app/open-app/dev/changes/42`,
      `${origin}#app/open-app/dev/issues/8`, `${origin}#profile/hidden-person`, `${origin}#profile/nobody`, `${origin}#app/missing`]) {
      await assert.rejects(notice(link), { status:404 }, link);
    }
    await assert.rejects(notice(`${origin}#app/open-app`, { detail:'' }), { status:400 }, 'an explanation is required');
    await assert.rejects(notice(`${origin}#app/open-app`, { reason:'nope' }), { status:400 });
    await assert.rejects(notice(`${origin}#app/open-app`, { email:'not an address' }), { status:400 });
    await assert.rejects(moderation.resolveTarget(pool, null, 'app_message', 1, false, { guest:true }), { status:400 }, 'never a message');
    assert.equal(mails.length, 0);
    assert.equal(Number((await pool.query('SELECT COUNT(*) AS n FROM moderation_reports')).rows[0].n), 0);

    // Filed: a project, a request, a change by its pull request number, a profile.
    const first = await notice(`${origin}#app/open-app`, { email:' a@example.test ' });
    assert.deepEqual(Object.keys(first).sort(), ['id','received']);
    const row = (await pool.query('SELECT r.*, c.target_type, c.target_id FROM moderation_reports r JOIN moderation_cases c ON c.id = r.case_id WHERE r.id = $1', [first.id])).rows[0];
    assert.equal(row.reporter_user_id, null);
    assert.equal(row.target_type, 'app'); assert.equal(Number(row.target_id), Number(open.id));
    assert.deepEqual(row.evidence.notice, { signedOut:true, email:'a@example.test', link:`${origin}#app/open-app` });
    assert.equal(row.detail, 'This is illegal here');
    assert.equal(mails.length, 1);
    assert.equal(mails[0].reporter, 'a signed-out visitor (a@example.test)');
    assert.equal(mails[0].targetType, 'app');

    const req = await notice(`${origin}#app/open-app/dev/issues/7`);
    const change = await notice(`${origin}#app/open-app/dev/changes/41`);
    const person = await notice(`${origin}#profile/author`);
    const kinds = (await pool.query('SELECT c.target_type, c.target_id, r.evidence FROM moderation_reports r JOIN moderation_cases c ON c.id = r.case_id WHERE r.id = ANY($1) ORDER BY r.id', [[req.id, change.id, person.id]])).rows;
    assert.deepEqual(kinds.map(k => k.target_type), ['request','change','user']);
    assert.equal(Number(kinds[1].target_id), Number(voted.id));
    assert.equal(kinds[0].evidence.notice.email, null);
    assert.equal(mails[1].reporter, 'a signed-out visitor');

    // A closed case is reopened by a new notice, as by a signed-in report.
    let c = (await pool.query("SELECT * FROM moderation_cases WHERE target_type = 'app'")).rows[0];
    await moderation.moderate(pool, admin, c.id, { action:'dismiss', reason:'Nothing wrong with it', revision:c.revision });
    const round = c.cycle;
    await notice(`${origin}#app/open-app`);
    c = (await pool.query("SELECT * FROM moderation_cases WHERE target_type = 'app'")).rows[0];
    assert.equal(c.status, 'new'); assert.equal(c.cycle, round + 1);

    // Limits are one target's and one address's, never everybody's: a flood
    // at one target leaves every other target open, and a serious ground
    // always passes. Past the hourly ceiling a notice is still filed; only
    // the compliance mail stops (child safety is always mailed).
    const filler = (caseId, cycle, n, notice) => pool.query(`INSERT INTO moderation_reports (case_id,cycle,reporter_user_id,reason,detail,evidence)
      SELECT $1, $2, NULL, 'spam', 'filler', $3::jsonb FROM generate_series(1, $4)`, [caseId, cycle, JSON.stringify({ notice }), n]);
    await filler(c.id, c.cycle, 10, { signedOut:true });
    await assert.rejects(notice(`${origin}#app/open-app`), { status:429 }, 'one target, ten an hour');
    assert.ok(await notice(`${origin}#app/open-app`, { reason:'child_safety' }), 'a serious ground passes the target limit');
    assert.ok(await notice(`${origin}#app/open-app`, { reason:'threats' }));
    const reqCase = (await pool.query("SELECT * FROM moderation_cases WHERE target_type = 'request'")).rows[0];
    await filler(reqCase.id, reqCase.cycle, 100, { signedOut:true });
    const mailed = mails.length;
    const past = await notice(`${origin}#profile/author`);
    assert.ok(past.id, 'past the hourly ceiling another target is still filed');
    assert.equal(mails.length, mailed, '…without the compliance mail');
    await notice(`${origin}#profile/author`, { reason:'child_safety' });
    assert.equal(mails.length, mailed + 1, 'child safety is always mailed');

    // One email address: ten a day, whatever the target.
    const personCase = (await pool.query("SELECT * FROM moderation_cases WHERE target_type = 'user'")).rows[0];
    await filler(personCase.id, personCase.cycle, 10, { signedOut:true, email:'Flood@Example.test' });
    await pool.query("UPDATE moderation_reports SET created_at = NOW() - INTERVAL '2 hours' WHERE evidence->'notice'->>'email' = 'Flood@Example.test'");
    await assert.rejects(notice(`${origin}#app/open-app/dev/changes/41`, { email:'flood@example.test' }), { status:429 }, 'one address, ten a day');
    assert.ok(await notice(`${origin}#app/open-app/dev/changes/41`, { email:'other@example.test' }));
    assert.ok(await notice(`${origin}#app/open-app/dev/changes/41`, { email:'flood@example.test', reason:'child_safety' }));
  } finally {
    if (pool) await pool.end().catch(()=>{});
    await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(()=>{});
    await root.end().catch(()=>{});
  }
});
