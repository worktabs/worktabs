// Codex's usage limits, as the shared usage modules ask about them (providers.js): the tracker
// that keeps them (codex-usage.js), and how its app server is asked for them (usage-refresh.js).
const { t } = require('../../i18n');
const { CodexQuotaObserver } = require('../../codex/codex-quota');
const { CodexUsageTracker } = require('../../codex/codex-usage');

module.exports = {
  // What the footer calls it.
  label: () => t('Codex'),
  // The tracker of one sign-in. Nothing is kept across restarts (codex-usage.js).
  tracker: () => new CodexUsageTracker(),
  args: ['app-server'],
  // One read's talk with the CLI: `start` sends the first message, `receive` takes each of its
  // messages, and `finish` ends the read with a failure's category or with the result.
  converse({ send: write, finish, now }) {
    let initialized = false, attempt = 0, accountId, quotaId;
    const events = [];
    const observer = new CodexQuotaObserver((event) => events.push(event), now);
    function send(message) {
      observer.client(message);
      write(message);
    }
    function readAccount() {
      attempt++;
      accountId = attempt === 1 ? 'account' : `account-${attempt}`;
      quotaId = null;
      send({ id: accountId, method: 'account/read', params: { refreshToken: false } });
    }
    function readQuota() {
      quotaId = `quota${attempt === 1 ? '' : `-${attempt}`}`;
      send({ id: quotaId, method: 'account/rateLimits/read', params: {} });
    }
    return {
      start: () => send({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'worktabs_usage', version: '1' }, capabilities: {} } }),
      receive(message) {
        const count = events.length;
        observer.server(message);
        if (message.method === 'account/updated') {
          // These notifications invalidate pending reads in the observer. Recheck identity
          // with a new request ID instead of treating the invalidated reply as fresh quota.
          if (initialized) readAccount();
          return;
        }
        if (message.id === 'init') {
          if (message.error || !message.result) return finish('initialization');
          initialized = true;
          send({ method: 'initialized' });
          readAccount();
        } else if (accountId && message.id === accountId) {
          if (message.error || !message.result) return finish('account-read');
          if (!events.slice(count).some((event) => event.type === 'codex-account')) return readAccount();
          if (message.result.account?.type !== 'chatgpt') return finish(null, { events });
          if (!observer.accountKey) return finish(null, { events, unavailable: true, category: 'identity-unavailable' });
          readQuota();
        } else if (quotaId && message.id === quotaId) {
          if (message.error || !message.result) return finish(null, { events, unavailable: true, category: 'quota-read' });
          if (!events.slice(count).some((event) => event.type === 'codex-usage' && event.complete)) {
            // A newer quota notification can supersede this response. Obtain a full read
            // after it so absent buckets still get replaced, within the original deadline.
            attempt++;
            return readQuota();
          }
          finish(null, { events });
        }
      },
    };
  },
};
