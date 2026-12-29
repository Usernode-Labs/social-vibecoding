'use strict';

// Who may see and change the data of a first version, as its creator agreed
// (src/framework2/agreed-rules.js): what a model's answer becomes, and what
// a build that leaves it is told.
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/framework2/declarations');
const agreed = require('../src/framework2/agreed-rules');
const { fromPlan } = require('../src/framework2/table-rules');
const { accessLines } = require('../src/framework2/access-lines');
const { sourceProblems, MEMBER_NOTICE } = require('../src/framework2/tables-only');

const text = { type: 'text' };
const ref = (to, more = {}) => ({ type: 'ref', to, required: true, ...more });
const table = (preset, columns = { title: text }, more = {}) => ({ preset, columns, onOwnerDeleted: 'keep', ...more });
const declare = (tables, functions) => {
  const got = D.checkDeclarations({ ...(functions ? { functions } : {}), tables: { entries: { preset: 'members', columns: { text: { type: 'text', required: true } } }, ...tables } });
  assert.ok(got.ok, JSON.stringify(got.errors));
  return got.declarations;
};
const answer = (...kinds) => agreed.fromAnswer({ data: kinds.map(([what, who]) => ({ what, who })) });
const problems = (data, tables) => agreed.problems(data, declare(tables));

test('an answer becomes kinds of data, each with a table of its own', () => {
  assert.deepEqual(answer(['Your feeds', 'author_only'], ['Saved articles', 'author_changes']), [
    { what: 'Your feeds', who: 'author_only', table: 'your_feeds' },
    { what: 'Saved articles', who: 'author_changes', table: 'saved_articles' },
  ]);
  assert.equal(answer(['Año nuevo: ideas', 'everyone'])[0].table, 'ano_nuevo_ideas', 'accents and signs go');
  assert.deepEqual(answer(['Entries', 'author_only'], ['Data', 'everyone'], ['書籍', 'everyone'], ['映画', 'author_only']).map((d) => d.table),
    ['entries_2', 'data_2', 'items', 'items_2'], 'the starter\'s table, reserved words and other scripts get a name of their own');
  assert.equal(answer(['Books', 'everyone'], ['books', 'everyone']).length, 1, 'the same kind is said once');
});

test('what is not one of the answers is no agreement', () => {
  for (const bad of [null, {}, { data: [] }, { data: 'x' }, { data: [{ what: ' ', who: 'everyone' }] }, { data: [{ what: 'A', who: 'nobody' }] },
    { data: Array(5).fill({ what: 'A', who: 'everyone' }) }]) assert.equal(agreed.fromAnswer(bad), null, JSON.stringify(bad));
});

test('the creator\'s words reach the sentences without markup', () => {
  const [d] = answer(['<b>Notes</b> `x` *y*\nsecond line', 'author_only']);
  assert.equal(d.what, 'b Notes /b x y second line');
  assert.match(agreed.statement([d]), /^Who can see and change what in this version\. b Notes/);
  assert.ok(agreed.isStatement(agreed.statement([d])));
});

test('only an agreement Homeroom wrote is read back, and a shared one is no list', () => {
  const data = answer(['Feeds', 'author_only']);
  assert.ok(agreed.valid(data));
  assert.ok(agreed.valid(JSON.parse(JSON.stringify(data))));
  assert.equal(agreed.valid(answer(['Lists', 'everyone'])), false);
  for (const change of [{ table: 'entries' }, { table: 'Feeds' }, { who: 'members' }, { what: 'a <b>' }, { more: 1 }]) {
    assert.equal(agreed.valid([{ ...data[0], ...change }]), false, JSON.stringify(change));
  }
  assert.equal(agreed.valid([data[0], data[0]]), false);
});

test('a listed table has the agreed preset, no more and no less', () => {
  const data = answer(['Things', 'everyone'], ['Scores', 'author_changes'], ['Notes', 'author_only']);
  const right = { things: table('members'), scores: table('owner'), notes: table('private') };
  assert.deepEqual(problems(data, right), []);
  for (const [name, preset] of [['things', 'owner'], ['scores', 'members'], ['scores', 'private'], ['notes', 'owner'], ['notes', 'members']]) {
    const found = problems(data, { ...right, [name]: table(preset) });
    assert.equal(found.length, 1, `${name} ${preset}`);
    assert.match(found[0], new RegExp(`preset for ${name}\\. The creator agreed on`));
  }
  const { notes, ...without } = right;
  assert.match(problems(data, without)[0], /^Add the table notes with the private preset\./);
  const { things, ...noThings } = right;
  assert.deepEqual(problems(data, noThings), [], 'leaving out what everybody shares shows nobody anything');
});

test('a table nobody agreed on is as closed as what it belongs to', () => {
  const data = answer(['Polls', 'author_changes'], ['Notes', 'author_only'], ['Films', 'everyone']);
  const right = { polls: table('owner'), notes: table('private'), films: table('members') };
  const add = (more) => problems(data, { ...right, ...more });
  assert.match(add({ options: table('members', { poll: ref('polls') }) })[0], /^options is more open than what the creator agreed on "Polls"/);
  assert.deepEqual(add({ options: table('owner', { poll: ref('polls') }) }), []);
  assert.match(add({ tags: table('owner', { note: ref('notes') }, { private: true }) })[0], /^tags .*"Notes"\. Use the private preset/);
  assert.deepEqual(add({ tags: table('private', { note: ref('notes') }) }), []);
  assert.match(add({ marks: table('members', { tag: ref('tags') }, { private: true }), tags: table('private', { note: ref('notes') }) })[0], /^marks .*"Notes"/, 'through a table between');
  assert.match(add({ log: table('members') })[0], /^log is more open .*"Notes"/, 'linked to nothing, it could hold anything');
  assert.deepEqual(add({ seats: table('members', { film: ref('films') }) }), []);
});

test('a table that agreed tables point at is as open as the most open of them', () => {
  const data = answer(['Films', 'everyone'], ['Bookmarks', 'author_only']);
  const tables = {
    genres: table('members'),
    films: table('members', { genre: ref('genres') }),
    bookmarks: table('private', { genre: { type: 'ref', to: 'genres', onDelete: 'setNull' } }),
  };
  assert.deepEqual(problems(data, tables), []);
  assert.match(problems(answer(['Films', 'everyone'], ['Bookmarks', 'author_only']), { ...tables, films: table('members') })[0], /^genres .*"Bookmarks"/);
});

test('the starter\'s own table stays, unless it is changed', () => {
  const data = answer(['Feeds', 'author_only']);
  const entries = table('members', { text: { type: 'text', required: true }, feed: text });
  assert.deepEqual(problems(data, { feeds: table('private') }), []);
  assert.match(problems(data, { feeds: table('private'), entries })[0], /^entries is more open/);
});

const clubs = (access) => ({ preset: 'shared', onOwnerDeleted: 'keep', ...(access ? { access } : {}), columns: { name: text } });
const books = (through = 'club', to = 'clubs') => ({ preset: 'shared', onOwnerDeleted: 'keep', through, columns: { [through]: ref(to), title: text } });

test('what a group keeps is seen by its people only, through one group', () => {
  const data = answer(['Books', 'group_only']);
  assert.deepEqual(problems(data, { clubs: clubs(), books: books() }), []);
  assert.match(problems(data, { books: table('members') })[0], /^Use the shared preset for books/);
  assert.match(problems(data, { books: table('private') })[0], /^Use the shared preset for books/);
  assert.match(problems(data, { clubs: clubs({ read: ['members'] }), books: books() })[0], /^clubs is more open .*"Books"/);
  assert.match(problems(data, { clubs: clubs(), books: { ...books(), access: { read: ['people'], add: ['people'] } }, reviews: table('members', { book: ref('books') }, { private: true }) })[0],
    /^reviews is more open .*Share it with the people of the same group/);
  assert.match(problems(data, { clubs: clubs(), books: books(), circles: clubs(), reviews: { preset: 'shared', through: 'circle', columns: { circle: ref('circles'), book: ref('books') } } })[0],
    /^reviews points at books, which other people can see\. Share both through clubs\./);
});

test('a group every member sees can still keep its own data to itself', () => {
  const access = { read: ['members'] };
  for (const who of ['author_changes', 'everyone']) {
    const data = answer(['Bands', who], ['Songs', 'group_only']);
    assert.deepEqual(problems(data, { bands: clubs(access), songs: books('band', 'bands') }), [], who);
  }
  const data = answer(['Bands', 'author_changes'], ['Songs', 'group_only']);
  assert.match(problems(data, { bands: clubs({ ...access, edit: ['members'] }), songs: books('band', 'bands') })[0], /^Use the owner preset for bands/);
  assert.match(problems(data, { bands: clubs(access), songs: { ...books('band', 'bands'), access: { read: ['members'] } } })[0], /^Use the shared preset for songs/);
});

test('nobody deletes somebody else\'s entry by deleting what it points at', () => {
  const data = answer(['Routes', 'everyone'], ['Climbs', 'author_changes'], ['Notes', 'author_only']);
  const to = (table, onDelete) => ({ type: 'ref', to: table, onDelete });
  const with_ = (climb, note, more = {}) => problems(data, { routes: table('members'), climbs: table('owner', { route: climb }), notes: table('private', { route: note }), ...more });
  const kept = to('routes', 'setNull');
  assert.deepEqual(with_(kept, kept), []);
  assert.deepEqual(with_(ref('routes'), kept), [], 'refusing the delete keeps them too, and is what an open table does unless told');
  assert.match(with_(to('routes', 'cascade'), kept)[0], /^Keep the rows of climbs when a row of routes is deleted.*Make route optional with "onDelete": "setNull", or use "restrict"\. The creator agreed on "Climbs"/);
  const [note, ...rest] = with_(kept, ref('routes'));
  assert.deepEqual(rest, [], 'a private table deletes unless told otherwise');
  assert.match(note, /^Keep the rows of notes .*"setNull"\. The creator agreed on "Notes"/, 'refusing the delete would tell of a private row');
  const votes = { votes: table('owner', { route: to('routes', 'cascade') }) };
  assert.match(with_(kept, kept, votes)[0], /^Keep the rows of votes [^"]*"onDelete": "setNull", or use "restrict"\.$/, 'a table nobody named keeps its rows as well');
  assert.deepEqual(with_(kept, kept, { photos: table('members', { route: to('routes', 'cascade') }) }), [], 'who may delete the one may delete the other');
  assert.deepEqual(with_(kept, kept, { replies: table('owner', { climb: to('climbs', 'cascade') }) }), [], 'one\'s own entry goes with what others hung on it');
  assert.equal(with_(kept, kept, { photos: table('members', { climb: kept, route: to('routes', 'cascade') }), likes: table('owner', { photo: to('photos', 'cascade') }) }).length, 1, 'through a table between');
});

test('a group\'s rows go with the group, and never with what others may delete', () => {
  const data = answer(['Books', 'group_only'], ['Genres', 'everyone']);
  const inClub = (more, access) => ({ preset: 'shared', onOwnerDeleted: 'keep', through: 'club', ...(access ? { access } : {}), columns: { club: ref('clubs'), title: text, ...more } });
  const all = (more) => ({ clubs: clubs(), genres: table('members'), books: books(), ...more });
  const cascade = (to) => ({ type: 'ref', to, onDelete: 'cascade' });
  assert.deepEqual(problems(data, all()), []);
  assert.match(problems(data, all({ books: inClub({ genre: cascade('genres') }) }))[0], /^Keep the rows of books when a row of genres is deleted.*"setNull"\. The creator agreed on "Books"/);
  assert.deepEqual(problems(data, all({ books: inClub({ genre: { type: 'ref', to: 'genres', onDelete: 'setNull' } }) })), []);
  const open = { read: ['people'], add: ['people'], edit: ['people'], remove: ['people'] };
  assert.match(problems(data, all({ books: inClub({}, open), marks: table('private', { book: cascade('books') }) }))[0], /^Keep the rows of marks when a row of books is deleted/, 'people of the group may delete a book, not each other\'s marks');
  assert.deepEqual(problems(data, all({ books: inClub({}, open), quotes: inClub({ book: cascade('books') }, open) })), []);
});

test('the builder hears how to keep other people\'s entries, when some are not everybody\'s', () => {
  const heard = (data) => agreed.instructions(data).some((line) => line.includes('"onDelete": "setNull"'));
  assert.ok(heard(answer(['Routes', 'everyone'], ['Climbs', 'author_changes'])));
  assert.equal(heard(answer(['Lists', 'everyone'])), false);
});

test('a specification is held to the same presets, before anything is built', () => {
  const data = answer(['Feeds', 'author_only'], ['Lists', 'everyone']);
  const spec = (tables) => fromPlan('```json\n' + JSON.stringify({ tables }) + '\n```');
  assert.deepEqual(agreed.specProblems(data, spec({ feeds: { preset: 'private' }, lists: { preset: 'members' } })), []);
  assert.deepEqual(agreed.specProblems(data, fromPlan('no rules')), []);
  assert.match(agreed.specProblems(data, spec({ feeds: { preset: 'members' } }))[0], /gives feeds the members preset, and the creator agreed to private/);
});

test('a first version is refused for a table more open than agreed, or one nobody could fill', () => {
  const data = answer(['Feeds', 'author_only']);
  const ask = (tables, options, functions) => sourceProblems([], declare(tables, functions), { read: () => '', firstVersion: true, agreed: data, ...options });
  assert.deepEqual(ask({ feeds: table('private') }), []);
  assert.match(ask({ feeds: table('members') })[0], /private preset for feeds/);
  assert.match(ask({ feeds: table('private'), votes: table('hidden') })[0], /^Nobody can add to votes: .*\["read", "add"\]/);
  assert.deepEqual(ask({ feeds: table('private'), votes: table('hidden') }, {}, { vote: { allow: { votes: ['read', 'add'] } } }), []);
  assert.match(ask({ feeds: table('private', { title: text }, { viaFunctions: ['add'] }) })[0], /^Nobody can add to feeds: /);
  assert.match(ask({ feeds: table('private') }, { agreed: null })[0], /creator agreed to shared data/);
});

test('what no answer covers is kept behind the app, and an agreement from before it stays as it was', () => {
  const data = answer(['Anonymous tips', 'other'], ['Lists', 'everyone']);
  assert.deepEqual(data[0], { what: 'Anonymous tips', who: 'app_rules', table: 'anonymous_tips' });
  assert.match(agreed.statement(data), /Anonymous tips.*no member can open these directly/);
  assert.ok(agreed.restricts(data));
  assert.ok(agreed.instructions(data).some((line) => /Only server functions reach a `hidden` table/.test(line)));
  assert.match(problems(data, { anonymous_tips: table('private'), lists: table('members') })[0], /hidden preset for anonymous_tips/);
  assert.deepEqual(problems(data, { anonymous_tips: table('hidden'), lists: table('members') }), []);
  // Beside it, a row only its author sees shows nobody else anything.
  const linked = { title: text, tip: ref('anonymous_tips', { required: false, onDelete: 'setNull' }) };
  assert.match(problems(data, { anonymous_tips: table('hidden'), lists: table('members'), marks: table('members', linked, { private: true }) })[0], /private preset, or hidden/);
  assert.deepEqual(problems(data, { anonymous_tips: table('hidden'), lists: table('members'), marks: table('private', linked) }), []);
  const before = [{ what: 'Seats', who: 'other', table: 'seats' }];
  assert.deepEqual(problems(before, { seats: table('members') }), []);
});

test('a function is not lent a change to rows other people were told only their author changes', () => {
  const data = answer(['Votes', 'author_changes'], ['Notes', 'author_only'], ['Lists', 'everyone']);
  const ask = (votes, functions) => agreed.problems(data, declare({ votes: table('owner', { title: text }, votes), notes: table('private'), lists: table('members') }, functions));
  const [problem, ...rest] = ask({}, { close: { allow: { votes: ['edit'], lists: ['edit'] } } });
  assert.match(problem, /^Take "edit" on votes out of what the server function close is allowed/);
  assert.deepEqual(rest, []);
  // Closed to everybody, the right is needed even for the caller's own row.
  assert.deepEqual(ask({ viaFunctions: ['edit'] }, { change: { allow: { votes: ['edit'] } } }), []);
  assert.deepEqual(ask({}, { count: { allow: { notes: ['read'] } } }), [], 'a count of rows its caller may not see');
  assert.match(ask({}, { tidy: { allow: { notes: ['read', 'remove'] } } })[0], /^Take "remove" on notes/);
});

test('the app says who can see what, from its tables', () => {
  const VISITORS = 'If the app is shared outside the project, visitors can see what every member can see, but not who added it.';
  assert.deepEqual(accessLines(declare({ lists: table('members') }), []), [MEMBER_NOTICE, VISITORS]);
  const lines = accessLines(declare({ my_feeds: table('private'), lists: table('members'), old: table('members'), bands: clubs({ read: ['members'] }), songs: books('band', 'bands'),
    votes: table('owner', { title: text }, { viaFunctions: ['add'] }) }), ["table('lists')"]);
  assert.deepEqual(lines.map((l) => l.split(':')[0]).sort(), ['Bands', 'Every member includes people who join later.', VISITORS, 'Lists', 'My feeds', 'Songs', 'Votes', 'Who can see and change what']);
  const of = (name) => lines.find((l) => l.startsWith(name));
  assert.match(of('My feeds'), /only the person who added one can see/);
  assert.match(of('Songs'), /only the people in the same group/);
  assert.match(of('Bands'), /every member can see them\. Only the person who added one can change/);
  assert.match(of('Votes'), /The app itself checks some of these changes\./);
});

test('the spec and the vote say what was agreed once, and a spec with other rules is asked for again', () => {
  const contract = require('../src/framework2-creation/spec-contract');
  const data = answer(['Feeds', 'author_only'], ['Lists', 'everyone']);
  const said = agreed.statement(data);
  const spec = (preset) => '# Reader\n\n## User-facing changes\n\nRead feeds.\n\n## Technical implementation\n\n```json\n'
    + JSON.stringify({ tables: { feeds: { preset }, lists: { preset: 'members' } } }) + '\n```';
  const made = contract.sharedSpec('generated', { ok: true, specMd: spec('private') }, data);
  assert.ok(made.ok, JSON.stringify(made));
  assert.equal(made.specMd.split(said).length, 2);
  assert.ok(made.specMd.indexOf(said) < made.specMd.indexOf('## Technical'));
  assert.doesNotMatch(made.specMd, /All current and future community members/);
  assert.deepEqual(contract.sharedSpec('revision', { ok: true, specMd: made.specMd }, data).specMd, made.specMd);
  // An earlier agreement's paragraph gives way to the new one.
  const later = answer(['Feeds', 'author_only'], ['Lists', 'author_changes']);
  const again = contract.sharedSpec('revision', { ok: true, specMd: made.specMd.replace('"members"', '"owner"') }, later);
  assert.deepEqual([again.ok, again.specMd.includes(said), again.specMd.includes(agreed.statement(later))], [true, false, true]);
  assert.equal(contract.sharedSpec('generated', { ok: true, specMd: spec('members') }, data).error, contract.SHAPE_ERROR);
  assert.ok(contract.votingDescription(false, data).endsWith(said));
});

test('a review that would pass an app with other rules asks for the fix first', () => {
  const { withCheckIssues } = require('../src/services/bot-review');
  const ship = { ok: true, verdict: 'ship', issues: [] };
  assert.equal(withCheckIssues(ship, {}), ship);
  const got = withCheckIssues(ship, {}, problems(answer(['Feeds', 'author_only']), { feeds: table('members') }));
  assert.equal(got.verdict, 'fix');
  assert.deepEqual(got.issues.map((i) => [i.id, i.severity]), [['not-as-agreed', 'blocker']]);
  assert.match(got.issues[0].fix, /^Use the private preset for feeds\./);
});

const onlyFunctions = { viaFunctions: ['add', 'edit', 'remove'] };
const optional = (to) => ({ type: 'ref', to, onDelete: 'setNull' });

test('a table only functions change is as closed as one its author changes', () => {
  const data = answer(['Games', 'author_changes'], ['Points', 'other']);
  const ask = (more) => agreed.problems(data, declare({ games: table('owner'), points: table('hidden', { game: optional('games') }),
    tallies: table('members', { game: optional('games'), total: { type: 'int' } }, more) }));
  assert.deepEqual(ask(onlyFunctions), []);
  assert.deepEqual(ask({ ...onlyFunctions, anonymous: true }), []);
  for (const viaFunctions of [['add'], ['add', 'edit'], ['add', 'remove']]) {
    assert.match(ask({ viaFunctions })[0], /^tallies is more open than what the creator agreed on "Games"/, viaFunctions.join());
  }
  // It is still seen by everybody, and a table that was agreed keeps its own preset.
  assert.match(problems(answer(['Notes', 'author_only']), { notes: table('private'), sums: table('members', { title: text }, onlyFunctions) })[0], /^sums is more open/);
  const lists = answer(['Lists', 'everyone'], ['Notes', 'author_only']);
  assert.deepEqual(problems(lists, { lists: table('members', { title: text }, onlyFunctions), notes: table('private') }), []);
});

test('a row a function adds may not name who used data nobody else may see', () => {
  const data = answer(['Games', 'author_changes'], ['Points', 'other']);
  const ask = (tallies, { allow = { points: ['read', 'add'], tallies: ['add', 'edit'] }, games } = {}) => agreed.problems(data, declare({
    games: table('owner', { title: text }, games), points: table('hidden', { game: optional('games') }),
    tallies: table(tallies.preset, { game: optional('games'), total: { type: 'int' }, ...tallies.columns }, tallies.more),
  }, { give: { allow } }));
  const [members, owner] = ['members', 'owner'].map((preset) => ask({ preset, more: onlyFunctions }));
  for (const found of [members, owner]) {
    assert.equal(found.length, 1);
    assert.match(found[0], /^tallies tells who uses "Points": the server function give adds its rows.*"anonymous": true/);
  }
  assert.deepEqual(ask({ preset: 'members', more: { ...onlyFunctions, anonymous: true } }), []);
  assert.deepEqual(ask({ preset: 'members', more: { ...onlyFunctions, anonymous: true }, columns: { winner: { type: 'user' } } }), [], 'naming somebody on purpose is a column');
  assert.deepEqual(ask({ preset: 'members', more: onlyFunctions }, { allow: { tallies: ['add'] } }), [], 'nothing hidden is used');
  assert.deepEqual(ask({ preset: 'members', more: { ...onlyFunctions, anonymous: true } }, { allow: { points: ['read'], games: ['add'], tallies: ['add'] }, games: { viaFunctions: ['add'] } }), [],
    'an agreed table says itself whose its rows are');
  assert.ok(agreed.instructions(data).some((line) => line.includes('"anonymous": true')));
  assert.ok(!agreed.instructions(answer(['Notes', 'author_only'])).some((line) => line.includes('anonymous')));
});

test('the plan is no reason to leave the agreement', () => {
  const rules = require('../src/framework2/table-rules');
  const data = answer(['Votes', 'author_changes'], ['Notes', 'author_only']);
  const manifest = { tables: { votes: table('owner'), notes: table('private'), sums: table('private') } };
  const plan = (votes, sums = 'private') => rules.fromPlan(`\`\`\`json\n${JSON.stringify({ tables: { votes: { preset: votes }, sums: { preset: sums } } })}\n\`\`\``);
  assert.equal(rules.differences(plan('members', 'members'), manifest).length, 2, 'any other change is held to its plan');
  assert.deepEqual(rules.differences(plan('members', 'members'), manifest, data), []);
  assert.match(rules.differences(plan('owner'), { tables: { ...manifest.tables, votes: table('members') } }, data)[0], /^votes was built with other rules than the plan/);
  const stricter = { ...manifest.tables, sums: table('members') };
  assert.match(rules.differences(plan('owner'), { tables: stricter }, data)[0], /^sums was built with other rules/);
});

test('the lines on the screen say that the app changes a table nobody changes directly', () => {
  const lines = accessLines(declare({ tallies: table('members', { total: { type: 'int' } }, { ...onlyFunctions, anonymous: true }) }), []);
  assert.ok(lines.includes('Tallies: every member can see them. The app changes them by its own rules.'), lines.join('\n'));
});

test('data with limits is told apart from data the app keeps back', () => {
  const asked = answer(['Seats', 'other'], ['Points', 'other'], ['Cars', 'author_changes']);
  assert.deepEqual(agreed.unsettled(asked), ['Seats', 'Points']);
  const data = agreed.withSeen(asked, new Map([['Seats', true], ['Points', false], ['Cars', true]]));
  assert.deepEqual(data.map((d) => d.who), ['app_changes', 'app_shows', 'author_changes']);
  assert.ok(agreed.valid(data));
  assert.deepEqual(agreed.withSeen(asked, new Map()), asked, 'not answered: as before');
  assert.match(agreed.statement(data), /Seats: every member can see them\. The app changes them only by.*Points: not every member can see all of them/);
  const told = agreed.instructions(data);
  assert.deepEqual(JSON.parse(told[1]).tables, { seats: { preset: 'members', ...onlyFunctions }, points: { preset: 'hidden' }, cars: { preset: 'owner' } });
  assert.ok(told.some((line) => /screens read it live like any other table/.test(line)));
  const { guidance } = require('../src/framework2-creation/access');
  assert.match(guidance('spec', true, data), /The exception is "Seats", "Points":/);

  const car = { car: optional('cars') };
  const ask = (seats) => problems(data, { cars: table('owner'), points: table('hidden'), seats });
  assert.deepEqual(ask(table('members', car, onlyFunctions)), []);
  assert.deepEqual(ask(table('owner', car, onlyFunctions)), [], 'nobody changes that one directly either');
  for (const wrong of [table('members', car), table('owner', car), table('members', car, { viaFunctions: ['add', 'edit'] }), table('private', car, onlyFunctions), table('hidden', car)]) {
    assert.match(ask(wrong)[0], /^Use the members preset with "viaFunctions": \["add", "edit", "remove"\] for seats\. The creator agreed on "Seats"/);
  }
  assert.match(problems(data, { cars: table('owner'), points: table('hidden') })[0], /^Add the table seats with the members preset with "viaFunctions"/);
});

test('rows only the app deletes do not go with a row anybody may delete', () => {
  const data = agreed.withSeen(answer(['Rides', 'everyone'], ['Seats', 'other']), new Map([['Seats', true]]));
  const ask = (onDelete) => problems(data, { rides: table('members'), seats: table('members', { ride: ref('rides', { onDelete }) }, onlyFunctions) });
  assert.match(ask('cascade')[0], /^Keep the rows of seats when a row of rides is deleted/);
  assert.deepEqual(ask('restrict'), []);
});

test('the second question is asked of those kinds alone, and never costs the plan', async () => {
  const rules = require('../src/framework2-creation/rules-question');
  const run = async (first, second) => {
    const calls = []; let paid = 0;
    const llm = { askFirstVersionRules: async (q) => { calls.push(q); const text_ = calls.length === 1 ? first : second; if (text_ instanceof Error) throw text_; return { text: JSON.stringify(text_) }; } };
    return { got: await rules.ask({ llm, user: 'Rides for our club', onReply: async () => { paid += 1; } }), calls, paid: () => paid };
  };
  const first = { data: [{ what: 'Seats', who: 'other' }, { what: 'Votes', who: 'other' }, { what: 'Cars', who: 'author_changes' }] };
  const who = (r) => r.got.map((d) => d.who);
  const both = await run(first, { data: [{ what: 'Seats', seen: true }, { what: 'Votes', seen: false }] });
  assert.deepEqual([who(both), both.paid(), both.calls.length], [['app_changes', 'app_shows', 'author_changes'], 2, 2]);
  assert.match(both.calls[1].user, /^Rides for our club\n\n.*\["Seats","Votes"\]$/s);
  assert.deepEqual([both.calls[0].system, both.calls[1].system, both.calls[1].model], [rules.SYSTEM, rules.SEEN_SYSTEM, rules.MODEL]);
  // Unsure in any way: hidden, which gives nothing away.
  for (const second of [new Error('late'), {}, { data: [{ what: 'Others', seen: true }] }, { data: [{ what: 'Seats', seen: 'yes' }] },
    { data: [{ what: 'Seats', seen: true }, { what: 'Seats', seen: false }] }]) {
    assert.deepEqual(who(await run(first, second)), ['app_rules', 'app_rules', 'author_changes']);
  }
  const none = await run({ data: [{ what: 'Cars', who: 'author_changes' }] }, new Error('not asked'));
  assert.deepEqual([who(none), none.calls.length], [['author_changes'], 1]);
});
