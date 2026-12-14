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
    assert.deepEqual(row.evidence.notice, { signedOut:true, email:'a@example.test', link:`${origin}#app/open-app`, sender:'email:a@example.test', mailed:true });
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

    // The service's limits, one by one (NOTICE_LIMITS, services/moderation.js).
    const L = moderation.NOTICE_LIMITS;
    assert.deepEqual([L.NOTICES_PER_SENDER_TARGET_HOUR, L.NOTICES_FILED_PER_HOUR, L.SERIOUS_NOTICES_FILED_PER_HOUR, L.NOTICES_MAILED_PER_HOUR, L.SERIOUS_NOTICES_MAILED_PER_HOUR], [3, 1000, 2000, 100, 30]);
    assert.deepEqual(L.SERIOUS, ['child_safety', 'threats']);
    const clear = () => pool.query('DELETE FROM moderation_reports');
    const filler = (caseId, n, notice, reason='spam') => pool.query(`INSERT INTO moderation_reports (case_id,cycle,reporter_user_id,reason,detail,evidence)
      SELECT $1, 1, NULL, $2, 'filler', $3::jsonb FROM generate_series(1, $4)`, [caseId, reason, JSON.stringify({ notice }), n]);
    const caseOf = async (type) => (await pool.query('SELECT * FROM moderation_cases WHERE target_type = $1', [type])).rows[0];
    const appCase = await caseOf('app'), userCase = await caseOf('user');

    // Rule 2: refusal is per sender and target only: three an hour from one
    // email (or one network address), whatever the reason; another sender,
    // or the same sender about another target, still files.
    await clear();
    for (let i = 0; i < 3; i++) await notice(`${origin}#app/open-app`, { email:'Same@Example.test', reason: i ? 'child_safety' : 'spam' });
    await assert.rejects(notice(`${origin}#app/open-app`, { email:'same@example.test', reason:'child_safety' }), { status:429 }, 'a serious ground has the sender limit too');
    assert.ok(await notice(`${origin}#app/open-app`, { email:'other@example.test' }), 'another sender is never refused for the target\'s count');
    assert.ok(await notice(`${origin}#profile/author`, { email:'same@example.test' }), 'the same sender, another target');
    for (let i = 0; i < 3; i++) await notice(`${origin}#app/open-app`, { ip:'203.0.113.7' });
    await assert.rejects(notice(`${origin}#app/open-app`, { ip:'203.0.113.7' }), { status:429 }, 'no email: the network address is the sender');
    assert.ok(await notice(`${origin}#app/open-app`, { ip:'203.0.113.8' }));
    const senders = (await pool.query("SELECT DISTINCT evidence->'notice'->>'sender' AS s FROM moderation_reports")).rows.map(r => r.s);
    assert.ok(senders.every(x => /^(email:[^A-Z]+|ip:[\w-]{22})$/.test(x)), 'an email lower-cased, an address only as a keyed hash');
    assert.ok(!senders.some(x => x.includes('203.0.113')), 'never the address itself');

    // Rule 3: a target mails once an hour; the rest are filed without mail.
    await clear(); mails.length = 0;
    await notice(`${origin}#app/open-app`, { email:'a1@example.test' });
    await notice(`${origin}#app/open-app`, { email:'a2@example.test' });
    await notice(`${origin}#app/open-app`, { email:'a3@example.test', reason:'child_safety' });
    assert.equal(mails.length, 1, 'one mail for the target this hour');
    assert.equal(Number((await pool.query('SELECT COUNT(*) AS n FROM moderation_reports')).rows[0].n), 3, 'all three filed');
    await notice(`${origin}#profile/author`, { email:'a1@example.test' });
    assert.equal(mails.length, 2, 'another target mails');

    // Rule 5: thirty serious mails an hour, a hundred others; past that, filed unmailed.
    await clear(); mails.length = 0;
    await filler(userCase.id, 100, { signedOut:true, mailed:true });
    assert.ok(await notice(`${origin}#app/open-app`));
    assert.equal(mails.length, 0, 'past a hundred mails an hour, an ordinary notice is filed without one');
    assert.ok(await notice(`${origin}#app/open-app/dev/issues/7`, { reason:'child_safety' }));
    assert.equal(mails.length, 1, 'a serious ground has its own mail budget');
    await filler(userCase.id, 30, { signedOut:true, mailed:true }, 'child_safety');
    assert.ok(await notice(`${origin}#app/open-app/dev/changes/41`, { reason:'threats' }));
    assert.equal(mails.length, 1, 'past thirty serious mails, filed without one');

    // Rule 4: the filing backstop counts everything; serious grounds go on to two thousand.
    await clear();
    await filler(userCase.id, 1000, { signedOut:true });
    await assert.rejects(notice(`${origin}#app/open-app`, { email:'late@example.test' }), { status:429 });
    assert.ok(await notice(`${origin}#app/open-app`, { email:'late@example.test', reason:'child_safety' }));
    await filler(userCase.id, 999, { signedOut:true }, 'threats');
    await assert.rejects(notice(`${origin}#app/open-app`, { email:'later@example.test', reason:'child_safety' }), { status:429 });
    void appCase;
  } finally {
    if (pool) await pool.end().catch(()=>{});
    await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(()=>{});
    await root.end().catch(()=>{});
  }
});
