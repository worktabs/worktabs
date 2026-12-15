// What the Harness view page's scripts share. index.html loads them as plain scripts, so each sees
// what the scripts before it declared; tsc treats the ones that also export for the tests
// (`module.exports`) as modules, so their shared names are declared here.

declare const toolCredits: typeof import('../tool-credits.js').toolCredits;
declare const translator: typeof import('../i18n/translate.js').translator;
declare const createPageTheme: typeof import('../sidebar/page-theme.js').createPageTheme;
declare const createIcons: typeof import('../sidebar/icons.js').createIcons;
declare const harnessModel: typeof import('./model.js');
declare const Terminal: typeof import('@xterm/xterm').Terminal;
declare const FitAddon: typeof import('@xterm/addon-fit');

// The UI language and its table (uiLanguage in main.js), from the preload.
interface PageI18n {
  language: string;
  messages: Record<string, string>;
}

// What preload.js exposes as window.host. Replies come from the main process (ipc-table.js).
interface HarnessHost {
  openTool(id: string, action: 'repo' | 'source' | 'sponsor'): Promise<void>;
  platform: string;
  openSettings(): Promise<void>;
  revealNext(state: string): Promise<void>;
  onCounts(callback: (counts: { waiting: number, working: number }) => void): void;
  onWidth(callback: (width: number) => void): void;
  openCurrent(): Promise<void>;
  get(): Promise<any>;
  open(repo: string): Promise<void>;
  close(): Promise<void>;
  openFile(revision: number, file: string): Promise<boolean>;
  graph(message: { type: string, id?: number, tool?: string, privacy?: boolean, key?: string, follow?: boolean, cols?: number, rows?: number, data?: string }): void;
  onGraph(callback: (type: string, data: any) => void): void;
  onHeader(callback: (header: { empty: { title: string, detail: string, progress: number | null } | null, visible: boolean, open: boolean, browsing: boolean, canBrowse: boolean, graph: boolean, graphEnabled: boolean, canGraph: boolean, repo: string | null, branch: string }) => void): void;
  onShow(callback: (repo: string) => void): void;
  onTheme(callback: (theme: any) => void): void;
}

interface Window {
  githubBrowser: {
    command(action: string): void;
    onState(callback: (state: { address: string, back: boolean, forward: boolean, loading: boolean, blocked: boolean, failed: boolean }) => void): void;
  };
  i18n?: PageI18n;
  host: HarnessHost;
}
