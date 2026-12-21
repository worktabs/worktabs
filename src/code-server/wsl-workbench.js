// The browser origin must survive an immediate resume. Windows owns that
// listener for the whole run. Only the other end uses WSL localhost forwarding,
// which can take time to disappear after the Linux process exits.
const net = require('node:net');
const { reservePort } = require('./code-server-launch');

/** @param {number} preferred @param {Set<number>} avoid */
async function bindWorkbench(preferred, avoid) {
  const connections = new Set();
  let target = 0;
  const server = await reservePort(preferred, avoid, (client) => {
    // Leave the editor inaccessible until the new server has passed readiness.
    if (!target) return client.destroy();
    const upstream = net.connect(target, '127.0.0.1');
    const close = () => {
      connections.delete(close);
      client.destroy();
      upstream.destroy();
    };
    connections.add(close);
    for (const socket of [client, upstream]) {
      socket.on('error', close);
      socket.on('close', close);
    }
    client.pipe(upstream).pipe(client);
  });
  return {
    port: server.address().port,
    /** @param {number} port */
    connect(port) { target = port; },
    stop() {
      target = 0;
      server.close();
      for (const close of connections) close();
    },
  };
}

module.exports = { bindWorkbench };
