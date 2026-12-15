'use strict';
// #6049: a request and a change (a proposal) are report targets. Real SQL,
// because the rule is in the queries and in moderation_cases' CHECK.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client, Pool } = require('pg');
const moderation = require('../src/services/moderation');

const DSN = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

test('a request and a change can be reported by whoever may read them (PostgreSQL)', async t => {
  const root = new Client({ connectionString:DSN, connectionTimeoutMillis:2000 });
  try { await root.connect(); } catch (err) { await root.end().catch(()=>{}); return t.skip(`Local test database unavailable: ${err.code}`); }
  const name = `moderation_work_test_${process.pid}`;
  let pool;
  try {
    await root.query(`CREATE DATABASE ${name}`);
    const url = new URL(DSN); url.pathname = '/'+name;
    pool = new Pool({ connectionString:url.toString(), max:5 });
    await pool.query(fs.readFileSync(path.join(__dirname,'../src/db/schema.sql'),'utf8'));
    const addUser = async (username, admin=false) => (await pool.query(`INSERT INTO users (username,password,is_admin) VALUES ($1,'unused-test-password',$2) RETURNING id,username`, [username,admin])).rows[0];
    const alice = await addUser('reporter'), bob = await addUser('author'), outsider = await addUser('outsider');
    const admin = { ...await addUser('moderator',true), isAdmin:true, canAdminWrite:true };
    const addApp = async (slug, visibility) => (await pool.query(`INSERT INTO apps (name,slug,created_by,view_visibility,collab_visibility) VALUES ($1,$2,$3,$4,$4) RETURNING id`, [`App ${slug}`,slug,bob.id,visibility])).rows[0];
    const open = await addApp('open-app','public'), closed = await addApp('closed-app','private');
    const addRequest = async (app, number, title) => (await pool.query(`INSERT INTO requests (app_id,number,title,body,created_by) VALUES ($1,$2,$3,'Reported words',$4) RETURNING id`, [app.id,number,title,bob.id])).rows[0];
    const request = await addRequest(open, 7, 'A reported request');
    await addRequest(closed, 3, 'A private request');
    const addChange = async (status, shared) => (await pool.query(`INSERT INTO chat_sessions (app_id,user_id,status,pr_number,pr_title,pr_body,shared_at) VALUES ($1,$2,$3,41,'A reported change','What it does',$4) RETURNING id`, [open.id,bob.id,status,shared ? new Date() : null])).rows[0];
    const voted = await addChange('promoted', false), draft = await addChange('active', false), shared = await addChange('paused', true);
    const report = (who, targetType, target, extra={}) => moderation.submitReport(pool, who, { targetType, target, reason:'spam', detail:'Please look', ...extra });

    // A request: keyed by its project and number, never by a bare id.
    await assert.rejects(report(null,'request','open-app/7'),{status:401});
    for (const key of ['open-app/8','missing/7','open-app','open-app/7/1',String(request.id),'open-app/abc']) {
      await assert.rejects(report(alice,'request',key),{status:404},key);
    }
    await assert.rejects(report(outsider,'request','closed-app/3'),{status:404},'a project the reporter cannot see');
    await assert.rejects(report(bob,'request','open-app/7'),{status:400, message:'You cannot report your own request.'});
    const first = await report(alice,'request','open-app/7');
    assert.equal(first.duplicate,false);
    assert.equal(first.blockUserId,bob.id); assert.equal(first.blockUsername,'author');
    assert.equal((await report(alice,'request','open-app/7')).duplicate,true,'one report a person a review');
    let c = (await pool.query("SELECT * FROM moderation_cases WHERE target_type = 'request'")).rows[0];
    assert.equal(Number(c.target_id),Number(request.id));
    assert.equal(c.target_label,'Request #7 in App open-app');
    assert.equal(c.target_user_id,bob.id);
    await pool.query("UPDATE requests SET title = 'Edited later', body = 'Edited words' WHERE id = $1",[request.id]);
    const evidence = (await pool.query('SELECT evidence FROM moderation_reports WHERE id = $1',[first.id])).rows[0].evidence;
    assert.deepEqual(evidence,{ author:'author', location:'App open-app', slug:'open-app', requestNumber:7, title:'A reported request', content:'Reported words' });

    // The queue's link is built from the live row; no restriction applies,
    // and the case can be resolved once the moderator has acted elsewhere.
    let state = await moderation.reviewState(pool,c);
    assert.deepEqual(state,{ target:{ id:String(request.id), number:7, state:'open', slug:'open-app' }, actionTaken:false });
    assert.deepEqual(moderation.ACTIONS.request,[]); assert.deepEqual(moderation.ACTIONS.change,[]);
    await assert.rejects(moderation.moderate(pool,admin,c.id,{action:'hide_message',reason:'No such action',revision:c.revision}),{status:400});
    const done = await moderation.moderate(pool,admin,c.id,{action:'resolve',reason:'Closed the request on its page',revision:c.revision});
    assert.equal(done.status,'resolved');

    // A change: its own page's rule decides who may read it.
    await assert.rejects(report(alice,'change',draft.id),{status:404},'a private draft');
    await assert.rejects(report(alice,'change','open-app/41'),{status:404});
    await assert.rejects(report(bob,'change',voted.id),{status:400, message:'You cannot report your own change.'});
    const second = await report(alice,'change',voted.id);
    assert.equal(second.duplicate,false);
    assert.equal((await report(alice,'change',shared.id)).duplicate,false,'a shared draft is readable, so reportable');
    c = (await pool.query("SELECT * FROM moderation_cases WHERE target_type = 'change' AND target_id = $1",[voted.id])).rows[0];
    assert.equal(c.target_label,'Change #41 in App open-app');
    state = await moderation.reviewState(pool,c);
    assert.deepEqual(state.target,{ id:voted.id, number:41, state:'promoted', slug:'open-app' });
    const changeEvidence = (await pool.query('SELECT evidence FROM moderation_reports WHERE id = $1',[second.id])).rows[0].evidence;
    assert.equal(changeEvidence.changeId,voted.id); assert.equal(changeEvidence.title,'A reported change'); assert.equal(changeEvidence.content,'What it does');
    const dismissed = await moderation.moderate(pool,admin,c.id,{action:'dismiss',reason:'Nothing wrong with it',revision:c.revision});
    assert.equal(dismissed.status,'dismissed');

    // The other targets keep the rule: no action taken, no resolve.
    await pool.query("UPDATE users SET profile_published = TRUE WHERE id = $1",[bob.id]);
    await report(alice,'user','author');
    c = (await pool.query("SELECT * FROM moderation_cases WHERE target_type = 'user'")).rows[0];
    await assert.rejects(moderation.moderate(pool,admin,c.id,{action:'resolve',reason:'Nothing done',revision:c.revision}),{status:409});
  } finally {
    if (pool) await pool.end().catch(()=>{});
    await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(()=>{});
    await root.end().catch(()=>{});
  }
});

test('Report is a row of a request\'s and a change\'s ⋯, and the queue names both kinds', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname,'..',file),'utf8');
  const topic = 'frontend/src/features/dev-board/topic/';
  assert.match(read(topic+'request-head.tsx'),/useReportRow\(menuKey, 'request', /);
  assert.match(read(topic+'change-head.tsx'),/useReportRow\(menuKey, 'change', id, /);
  assert.match(read(topic+'thread-changes.tsx'),/useReportRow\(key, 'change', item\.id, item\.number, item\.by, !!item\.mine\)/);
  const menu = read(topic+'thread-menu.ts');
  assert.match(menu,/openReport\(\{ targetType: kind, target: target!, label \}\)/,'the shared report sheet');
  assert.match(menu,/return !!user && !own;/,'signed in, and not its maker');
  assert.match(menu,/const offered = !!target && canReport\(by, mine\);/);
  const { message } = require('./lib/platform-i18n');
  assert.equal(message('project:topic.thread.report.request'),'Report request');
  assert.equal(message('project:topic.thread.report.change'),'Report change');
  assert.equal(message('dialogs:report.title.request'),'Report request');
  assert.equal(message('dialogs:report.title.change'),'Report change');
  const admin = read('frontend/src/features/admin/admin-moderation.tsx');
  assert.match(admin,/request: 'Request', change: 'Change'/);
  assert.match(admin,/'conversation_message','request','change','app_post'\]\.map/,'the Target filter');
  assert.match(admin,/`#app\/\$\{t\.slug\}\/dev\/issues\/\$\{Number\(t\.number\)\}`/,'a link built here, not taken from the report');
});
