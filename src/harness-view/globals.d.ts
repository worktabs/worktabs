// What the Harness view page's scripts share. index.html loads them as plain scripts, so each sees
// what the scripts before it declared; tsc treats the ones that also export for the tests
// (`module.exports`) as modules, so their shared names are declared here.

declare const translator: typeof import('../i18n/translate.js').translator;
declare const createPageTheme: typeof import('../sidebar/page-theme.js').createPageTheme;
declare const harnessModel: typeof import('./model.js');

// The UI language and its table (uiLanguage in main.js), from the preload.
interface PageI18n {
  language: string;
  messages: Record<string, string>;
}

// What preload.js exposes as window.host. Replies come from the main process (ipc-table.js).
interface HarnessHost {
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
  onHeader(callback: (header: { visible: boolean, open: boolean, repo: string | null, branch: string }) => void): void;
  onShow(callback: (repo: string) => void): void;
  onTheme(callback: (theme: any) => void): void;
}

interface Window {
  i18n?: PageI18n;
  host: HarnessHost;
}
