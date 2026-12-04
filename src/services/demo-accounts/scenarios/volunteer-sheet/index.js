'use strict';

// The first demo scenario: Riverbend Community Pantry's volunteer sign-up
// sheet (services/demo-accounts/README.md says what a scenario is).
//
// EVERYTHING HERE IS MADE UP. The pantry, its six people and what they said
// are a story for a presenter to walk a prospective user through: an app a
// small group already uses, a week of its chat, two changes that went live,
// and one change waiting for a vote under the Two yeses rule, so the
// presenter's yes is the one that ships it.
//
// Times are minutes BEFORE the copy is provisioned (`ago`), so "this week"
// stays true however long a copy waits in the pool.

const { seedApp } = require('./app-data');

const H = 60;
const D = 24 * H;

module.exports = {
  id: 'volunteer-sheet',
  title: 'Volunteer Sign-up Sheet',
  version: 1,

  // Who the presenter is in the story. Handles are made per copy from
  // `handle` (copies cannot share a username), so the screen reads
  // "sam_demo12"; the display name is the same in every copy.
  presenter: { handle: 'sam', displayName: 'Sam Rivera' },

  // Where the pantry is: the sheet's shifts are at these local hours.
  timeZone: 'America/New_York',

  app: {
    name: 'Volunteer Sign-up Sheet',
    description: 'Who is helping at Riverbend Community Pantry this week, and which shifts still need hands.',
    icon: { emoji: '🥫', color: '#c2410c' },
    // The ready-made starter the app is made from (services/app-templates.js):
    // the volunteer sign-up sheet, slots mode. Its code is the platform's
    // own, so the copy runs exactly what anybody who picks it gets.
    template: 'signup-shifts',
    // The approval rule the story needs: Tom's yes plus the presenter's
    // makes two, and the change goes live with no countdown.
    governance: { preset: 'two_yeses' },
  },

  // The rest of the group. Synthetic accounts: they cannot sign in, and
  // their standing as voters is written for this copy's app only.
  cast: [
    { key: 'priya', handle: 'priya', displayName: 'Priya Nair' },
    { key: 'tom', handle: 'tom', displayName: 'Tom Whitlock' },
    { key: 'marta', handle: 'marta', displayName: 'Marta Lindqvist' },
    { key: 'dev', handle: 'dev', displayName: 'Dev Mehta' },
    { key: 'jo', handle: 'jo', displayName: 'Jo Baptiste' },
  ],

  // #general: posts, each with its replies, oldest first.
  chat: [
    { by: 'priya', ago: 8 * D, text: 'Saturday is a big one: the school food drive drops off at 9. We need four on sorting.',
      replies: [{ by: 'jo', ago: 8 * D - 50, text: 'I can do sorting.' }] },
    { by: 'dev', ago: 6 * D, text: 'Front desk filled up in a day this week. That never used to happen.' },
    { by: 'priya', ago: 5 * D, text: 'Two people left a shift on the sheet this week instead of just not turning up. Leaving a shift is already paying off.',
      replies: [{ by: 'tom', ago: 5 * D - 30, text: 'Ha. Small things.' }] },
    { by: 'tom', ago: 4 * D, text: 'Tuesday deliveries: I still need a second driver with a car. Anyone?',
      replies: [
        { by: 'marta', ago: 4 * D - 90, text: 'I could drive on the 15th if someone shows me the route once.' },
        { by: 'tom', ago: 4 * D - 80, text: 'Deal. I will ride along.' },
      ] },
    { by: 'marta', ago: 2 * D + 6 * H, text: 'Can I bring a friend to help on Saturday? She wants to start volunteering. There is nowhere on the sheet to say so.',
      replies: [
        { by: 'dev', ago: 2 * D + 5 * H, text: 'Fine by me as long as she counts toward the six places on sorting.' },
        { by: 'priya', ago: 2 * D + 4 * H, text: 'Yes, bring her! We should add that to the sheet.' },
      ] },
    { by: 'tom', ago: 2 * D, text: 'I put up a change that tags the shifts that still need people, so we can see where to help at a glance. Have a look when you get a minute.',
      replies: [{ by: 'jo', ago: 2 * D - 40, text: 'Yes please. I counted names by hand last week and got it wrong.' }] },
  ],

  // Changes that already went live, oldest first: what the hub's Recently
  // live and the Workshop's Done read. Each is something the starter really
  // does, so the history matches the app on screen. Votes name cast keys;
  // `presenter` is the presenter.
  pastChanges: [
    { by: 'priya', ago: 9 * D, title: 'Leave a shift you signed up for',
      summary: 'Tap "You\'re on" twice to leave a shift you can no longer make, so the spot opens for someone else.',
      yes: ['priya', 'tom', 'presenter'], no: [] },
    { by: 'dev', ago: 3 * D, title: 'A bar instead of dots for big shifts',
      summary: 'A shift with more than twelve spots shows a bar that fills up, instead of a long row of dots.',
      yes: ['dev', 'priya'], no: ['tom'] },
  ],

  // The sheet's own data, written into the copy's app database once it is
  // running: this week's shifts and who is on them. `on` names cast keys.
  // A day is the next such weekday after the copy is made (0 Sunday … 6
  // Saturday), at that hour, so the sheet always shows the coming week.
  // `seedApp` (./app-data.js) writes them; `by` is who made each event.
  seedApp,
  appData: {
    events: [
      { name: 'Saturday at the pantry', by: 'priya', day: 6, hour: 9, place: 'Riverbend Community Pantry',
        slots: [
          { name: 'Sorting donations, 9 to 11', size: 6, on: ['priya', 'jo', 'marta', 'dev'] },
          { name: 'Front desk, 11 to 1', size: 2, on: ['priya', 'dev'] },
        ] },
      { name: 'Tuesday deliveries', by: 'tom', day: 2, hour: 17, place: 'From the pantry\'s back door',
        slots: [{ name: 'Delivery driver, 5:30 to 7 (needs a car)', size: 3, on: ['tom'] }] },
      { name: 'Packing hampers', by: 'jo', day: 4, hour: 18, place: 'St Anne\'s church hall',
        slots: [{ name: 'Packing, 6 to 8', size: 8, on: ['jo', 'priya', 'tom'] }] },
    ],
  },

  // The change waiting for the presenter's vote. Opened as a real proposal
  // on the copy's own repository (the patch is applied to the app source
  // above), with a staging preview, checks and before & after shots; its
  // author has already said yes.
  openChange: {
    by: 'tom',
    ago: 2 * D,
    title: 'Show which shifts still need people',
    summary: 'Shifts with more than half their spots open get a red "Needs people" tag, and a shift with one spot left says so, so it is easy to see where help is needed.',
    patch: 'open-change.patch',
    yes: ['tom'],
    testingPaths: ['/'],
    // Declared on the proposal the way any change declares what it shows
    // (services/visible-changes.js), so each copy gets its own before and
    // after shots of the sheet.
    visibleChanges: {
      version: 1,
      impact: 'ui',
      rationale: 'Adds a tag to the shifts on the sheet that still need people.',
      stories: [{
        id: 'needs-people',
        claim: 'Shifts that still need people are tagged "Needs people", and a shift with one spot left says so',
        persona: 'member',
        viewports: [{ name: 'phone', width: 390, height: 844 }],
        intent: {
          startPath: '/',
          steps: ['Open the sheet'],
          checkpoint: 'The delivery and packing shifts carry a red "Needs people" tag',
          focus: 'The "Needs people" tag on the delivery driver shift',
          baseState: 'not_present',
          animation: 'none',
          hints: { expectText: ['Needs people'], focusTarget: { by: 'css', value: '[data-need]' } },
        },
      }],
    },
  },

  // Opens on the hub's card, spread over the last two weeks. Hearts are
  // not seeded: a synthetic account's heart never counts
  // (services/app-popularity.js), so only the presenter can give one.
  popularity: { opens: 212 },
};
