'use strict';

// Which of the public changelog's four lists a change goes in
// (services/changelog.js, the page at /changelog). A change belongs to one
// list, and the first rule that matches wins:
//
//   1. a mention of MCP or the connector        → MCP server
//   2. a mention of the API or /api/            → API
//   3. its top-voted category is a bug, or its   → Fixes
//      title is worded as a fix
//   4. everything else                          → Improvements
//
// The rule is one pure function so the same change is listed the same way
// on every page and every read.

const MCP_WORDS = /\bMCP\b|connector/i;
const API_WORDS = /\bAPI\b|\/api\//;
const FIX_WORDS = /^fix|\bfix(es|ed)?\b|\bno longer\b|\bbroken\b|\bcrash/i;

const LISTS = ['fixes', 'improvements', 'api', 'mcp'];

/**
 * One of 'mcp', 'api', 'fixes' or 'improvements' for a change. `title` and
 * `summary` are its words; `category` is the top-voted category on the
 * change (a proposal) or on its first request, or null.
 */
function sortChange({ title, summary, category } = {}) {
  const words = `${title || ''}\n${summary || ''}`;
  if (MCP_WORDS.test(words)) return 'mcp';
  if (API_WORDS.test(words)) return 'api';
  if (String(category || '').toLowerCase() === 'bug' || FIX_WORDS.test(String(title || ''))) return 'fixes';
  return 'improvements';
}

module.exports = { sortChange, LISTS };
