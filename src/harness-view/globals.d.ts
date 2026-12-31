// What the Harness view page's scripts share. index.html loads them as plain scripts, so each sees
// what the scripts before it declared; tsc treats the ones that also export for the tests
// (`module.exports`) as modules, so their shared names are declared here.

declare const toolCredits: typeof import('../tool-credits.js').toolCredits;
declare const translator: typeof import('../i18n/translate.js').translator;
declare const AGENT_NAMES: typeof import('../agents/agent-names.js').AGENT_NAMES;
declare const runPending: typeof import('../button-feedback.js').runPending;
declare const showKeyPresses: typeof import('../button-feedback.js').showKeyPresses;
declare const loadStored: typeof import('../stored-choice.js').loadStored;
declare const store: typeof import('../stored-choice.js').store;
declare const createPageTheme: typeof import('../sidebar/page-theme.js').createPageTheme;
declare const createSessionDates: typeof import('../sidebar/session-dates.js').createSessionDates;
declare const activityText: typeof import('../sidebar/time.js').activityText;
declare const createIcons: typeof import('../sidebar/icons.js').createIcons;
declare const localDate: typeof import('../local-date.js');
declare const activityAxis: typeof import('./timeline.js');
declare const harnessModel: typeof import('./model.js');
declare const usageModel: typeof import('./usage-model.js');
declare const timeModel: typeof import('./time-model.js');
declare const pullModel: typeof import('./pull-model.js');
declare const stalledModel: typeof import('./stalled-model.js');
declare const securityModel: typeof import('./security-model.js');
declare const createSecurityCharts: typeof import('./security-charts.js').createSecurityCharts;
declare const createSecurityView: typeof import('./security.js').createSecurityView;

// The UI language and its table (uiLanguage in main.js), from the preload.
interface PageI18n {
  language: string;
  messages: Record<string, string>;
}

// What preload.js exposes as window.host. Replies come from the main process (ipc-table.js).
interface StartupDisplay {
  workspace?: string;
  environment?: string;
  startup?: ReturnType<typeof import('../window/placeholder').startupSnapshot> | null;
  reveal?: { id: string, since: number, opening?: boolean, stalled?: boolean, paused?: boolean, ready?: boolean, starting?: boolean } | null;
}

interface HarnessHost {
  openTool(id: string, action: 'repo' | 'source' | 'sponsor'): Promise<void>;
  platform: string;
  openSettings(): Promise<void>;
  onStartupFocus(callback: () => void): void;
  respondToReveal(id: string, action: 'retry' | 'cancel'): Promise<void>;
  revealNext(state: string): Promise<void>;
  onCounts(callback: (counts: { waiting: number, working: number }) => void): void;
  onWidth(callback: (width: number) => void): void;
  openCurrent(): Promise<void>;
  get(): Promise<any>;
  open(repo: string): Promise<void>;
  close(): Promise<void>;
  showView(view: 'chat' | 'review' | 'code'): Promise<void>;
  openFile(revision: number, file: string): Promise<boolean>;
  graph(message: { type: string, id?: number, tool?: string, scopeId?: string, key?: string, mode?: string, tabId?: string }): void;
  onGraph(callback: (type: string, data: any) => void): void;
  onHeader(callback: (header: StartupDisplay & { accountLabel?: string, empty: { title: string, detail: string, progress: number | null } | null, visible: boolean, mode: 'code' | 'harness' | 'viewer' | 'github' | 'security', canBrowse: boolean, canSecurity?: boolean, securityPending?: number, canGraph: boolean, chat: boolean, canChat: boolean, view: 'chat' | 'review' | 'code', unreviewed: number, repo: string | null, distro: string }) => void): void;
  onShow(callback: (repo: string) => void): void;
  onTheme(callback: (theme: any) => void): void;
  // The Security view (security.js), from the main frame's bridge only.
  securityOpen?(): Promise<void>;
  securityGet?(): Promise<any>;
  securityHistory?(range: { since: number, until: number }): Promise<any[]>;
  securityClearHistory?(): Promise<boolean>;
  securityAnswer?(id: string, answer: 'allowOnce' | 'deny'): Promise<{ answered: number }>;
  securityRulePreview?(ref: any, choice: any): Promise<any>;
  securityRuleSave?(ref: any, choice: any, shown: any): Promise<any>;
  onSecurity?(callback: (type: string, data: any) => void): void;
}

interface Window {
  githubBrowser: {
    command(action: string): void;
    onState(callback: (state: { address: string, back: boolean, forward: boolean, loading: boolean, blocked: boolean, failed: boolean }) => void): void;
  };
  i18n?: PageI18n;
  host: HarnessHost;
}
