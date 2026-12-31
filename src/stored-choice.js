// What is expanded, folded or chosen is a per-viewer convenience; storage may be unavailable. The
// pages load this as a plain script.

// A value missing or of another type than the fallback gives the fallback.
function loadStored(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return typeof value === typeof fallback && Array.isArray(value) === Array.isArray(fallback) ? value : fallback;
  } catch {
    return fallback;
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not persisted; the page still works for this session.
  }
}

if (typeof module === 'object') module.exports = { loadStored, store };
