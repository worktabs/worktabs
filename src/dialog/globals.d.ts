// What the dialog page's scripts share. index.html loads them as plain scripts, so each sees
// what the scripts before it declared; tsc treats the ones that also export for the tests
// (`module.exports`) as modules, so their shared names are declared here.

declare const createAppUpdateCard: typeof import('../sidebar/app-update-card.js').createAppUpdateCard;
declare const createIcons: typeof import('../sidebar/icons.js').createIcons;
declare const createPageTheme: typeof import('../sidebar/page-theme.js').createPageTheme;
declare const createUpdateCard: typeof import('../sidebar/update-card.js').createUpdateCard;
declare const textButtonFor: typeof import('../sidebar/update-card.js').textButtonFor;
declare const toolCredits: typeof import('../tool-credits.js').toolCredits;
declare const translator: typeof import('../i18n/translate.js').translator;
declare const AGENT_NAMES: typeof import('../agents/agent-names.js').AGENT_NAMES;
declare const textElementFor: typeof import('../text-element.js').textElementFor;
declare const runPending: typeof import('../button-feedback.js').runPending;
declare const showKeyPresses: typeof import('../button-feedback.js').showKeyPresses;
declare const dialogKey: typeof import('./keys.js').dialogKey;
declare const formKey: typeof import('./keys.js').formKey;
declare const readAgentChoices: typeof import('./settings-choice.js').readAgentChoices;
declare const shownChoice: typeof import('./settings-choice.js').shownChoice;
declare const extensionIdEntry: typeof import('./settings-choice.js').extensionIdEntry;
declare const mcpSetup: typeof import('./mcp-setup.js').mcpSetup;
declare const changedSources: typeof import('./sources-choice.js').changedSources;
declare const changedLocations: typeof import('./sources-choice.js').changedLocations;
declare const githubHostEntry: typeof import('./sources-choice.js').githubHostEntry;

// The UI language and its table (uiLanguage in main.js), from the preload.
interface PageI18n {
  language: string;
  messages: Record<string, string>;
}

// What the clone dialog's page sends (cloneRequest in clone.js).
type CloneSent = string | { url: string; place: number; root: string | null };

// `agent` is an agent's id (agent-names.js).
type AccountProfile = { id: string; agent: string; name: string };
type AccountEdit = { action: 'add'; agent: AccountProfile['agent']; name: string }
  | { action: 'rename'; id: string; name: string }
  | { action: 'remove'; id: string };

// What preload.js exposes as window.host. Replies come from the main process (ipc-table.js).
interface DialogHost {
  platform: string;
  openTool(id: string, action: 'repo' | 'source' | 'sponsor'): Promise<void>;
  ready(): Promise<{ dialog: any; theme: any }>;
  answer(id: any, response: number, checkboxChecked?: boolean): Promise<any>;
  copy(): Promise<any>;
  onShow(callback: (dialog: any, theme: any) => void): void;
  onTheme(callback: (theme: any) => void): void;
  worktree: {
    task(repo: string, text: string): Promise<any>;
    plan(repo: string, name: string, task: any): Promise<any>;
    suggest(repo: string, task: any): Promise<any>;
    create(repo: string, name: string, task: any): Promise<any>;
  };
  // The root dialog sends the root written; the URL dialog its form.
  clone: {
    check(sent: CloneSent): Promise<any>;
    browse(sent: CloneSent): Promise<any>;
    start(sent: CloneSent): Promise<any>;
  };
  settings: {
    updates(): Promise<any>;
    onUpdates(callback: (state: any) => void): void;
    startAppUpdate(confirmedStable?: string): Promise<any>;
    restartAppUpdate(): Promise<any>;
    installOnQuit(): Promise<any>;
    cancelAppUpdate(): Promise<any>;
    skipAppUpdate(): Promise<any>;
    dismissAppUpdate(): Promise<any>;
    openAppReleaseNotes(): Promise<any>;
    cancelUpdate(): Promise<any>;
    dismissUpdate(): Promise<any>;
    setPreviewReleases(enabled: boolean): Promise<{ ok?: boolean, error?: string } | null>;
    returnToStable(): Promise<{ message?: string, error?: string, offered?: boolean } | null>;
    checkApp(): Promise<{ message?: string, error?: string, offered?: boolean } | null>;
    openFile(): Promise<{ error?: string } | undefined>;
    save(settings: any): Promise<any>;
    setMultipleAccounts(enabled: boolean): Promise<{ profiles?: AccountProfile[]; error?: string }>;
    editAccountProfile(change: AccountEdit): Promise<{ profiles?: AccountProfile[]; error?: string }>;
    setUpdateCheck(on: boolean): Promise<{ updateCheck?: boolean, error?: string }>;
  };
  sources: {
    state(): Promise<any>;
    browseRoot(): Promise<any>;
    addRoot(root: string): Promise<any>;
    addRepo(): Promise<any>;
  };
  mcp: {
    state(): Promise<any>;
    enable(on: boolean): Promise<any>;
    agent(agent: string, changes: { enabled?: boolean, preset?: string, read?: string, exclude?: string[] }): Promise<any>;
    port(port: number): Promise<any>;
    add(name: string, preset: string, read: string): Promise<any>;
    update(id: string, changes: { name?: string, preset?: string, read?: string, exclude?: string[] }): Promise<any>;
    rotate(id: string): Promise<any>;
    remove(id: string): Promise<any>;
    test(id: string, token: string | null): Promise<any>;
    openFile(): Promise<{ error?: string } | undefined>;
    copy(text: string): Promise<any>;
    restart(): Promise<any>;
  };
  extensions: {
    list(target?: string): Promise<any>;
    browse(kind: string): Promise<any>;
    import(keys: string[], target: string): Promise<any>;
    openVsx(id: string, target: string, version: string): Promise<any>;
    installHeld(id: string, target: string, version: string): Promise<any>;
    installEarly(id: string, target: string, version: string): Promise<any>;
    releaseAge(key: string, days: number | null): Promise<any>;
    retry(id: string, target: string): Promise<any>;
    repair(id: string, target: string, version: string): Promise<any>;
    rollback(id: string, target: string, version: string): Promise<any>;
    openCode(): Promise<any>;
    page(id: string): Promise<any>;
    check(target?: string, otherTarget?: string): Promise<any>;
    update(): Promise<any>;
    retryUpdate(): Promise<{ queued?: boolean, error?: string }>;
    addExtra(id: string): Promise<{ extensions?: string[], error?: string }>;
    removeExtra(entry: string): Promise<{ extensions?: string[], error?: string }>;
  };
}

interface Window {
  i18n?: PageI18n;
  host: DialogHost;
}
