// Only the iframe redirected for this exact Google wrapper may supply events or handle links.
const hubs = new WeakMap();
const hubOrigin = wrapper => hubs.get(wrapper);

function isAntigravityHub(frame) {
  try {
    const origin = hubOrigin(frame.parent);
    return Boolean(origin && new URL(frame.url).origin === origin);
  } catch {
    return false;
  }
}

module.exports = { hubs, hubOrigin, isAntigravityHub };
