'use strict';

/**
 * The starting points a new project can be created from. One frozen list is
 * the source of truth for server validation, the generated README and agent
 * notes, and the tests: `empty` is today's blank starter, and the four themed
 * ids each map to a directory under src/templates/starters/.
 */

const TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'empty',
    title: 'Start from scratch',
    caption: 'An empty app. Describe what you want and build it with the group.',
  }),
  Object.freeze({
    id: 'social-productivity',
    title: 'Social productivity',
    caption: 'Shared goals with progress check-ins.',
  }),
  Object.freeze({
    id: 'multimedia-social',
    title: 'Multimedia social',
    caption: 'A feed of photos, audio and video links.',
  }),
  Object.freeze({
    id: '2d-game',
    title: '2D game',
    caption: 'A playable arcade game with a shared high-score board.',
  }),
  Object.freeze({
    id: '3d-game',
    title: '3D game',
    caption: 'A playable 3D game with a shared high-score board.',
  }),
]);

const TEMPLATE_IDS = Object.freeze(TEMPLATES.map((t) => t.id));
const DEFAULT_TEMPLATE = 'empty';
const TEMPLATE_DISPLAY_NAMES = Object.freeze(
  Object.fromEntries(TEMPLATES.map((t) => [t.id, t.title]))
);

function isTemplateId(value) {
  return typeof value === 'string' && TEMPLATE_IDS.includes(value);
}

function templateOf(value) {
  return TEMPLATES.find((t) => t.id === value) || TEMPLATES[0];
}

function templateDisplayName(value) {
  return templateOf(value).title;
}

module.exports = {
  DEFAULT_TEMPLATE,
  TEMPLATES,
  TEMPLATE_IDS,
  TEMPLATE_DISPLAY_NAMES,
  isTemplateId,
  templateOf,
  templateDisplayName,
};
