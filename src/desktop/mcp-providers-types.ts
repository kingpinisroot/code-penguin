// Contracts of the model providers, MCP servers, hooks and delegated tasks: the data these views
// share and everything app.ts passes in. Types only: this module emits no code. A type that only
// one part uses stays in that part.
import type { McpServerConfig } from "../config/types.js";
import type { ReasoningControl, ReasoningLevel } from "../llm/reasoning.js";
import type { McpCatalogEntry } from "../mcp/catalog.js";
import type { HookItem } from "./hooks-api.js";
import type { IntegrationItem, IntegrationKind } from "./integrations.js";
import type { SourceKind } from "./ipc-types.js";
import type { DesktopModelPreference } from "./providers.js";
import type {
  BootPayload, ButtonFn, ChoiceOption, DomQuery, ElFn, FieldControl, FieldFn, IconFn, ModalFn, NextRunResult, NoticeFn, ProviderProfile,
  RequestFn, StatePanelFn,
} from "./renderer-types.js";
import type { CurrentChat, mountModelAtelier, SettingsUi } from "./settings-models-ui.js";

// ---- DOM helpers ----------------------------------------------------------

/** A list row. Its first element holds the heading and the description. */
interface RecordRow extends HTMLDivElement {
  readonly firstElementChild: HTMLDivElement;
}

// ---- MCP servers ----------------------------------------------------------

interface McpCatalogConfiguration {
  name: string;
  disabled: boolean;
  transportSupported: boolean;
}

export interface CatalogEntry extends Omit<McpCatalogEntry, "installation"> {
  /** Only the fields of its own `kind` are set. */
  installation: { kind: McpCatalogEntry["installation"]["kind"]; instructionsUrl: string; packageName?: string; command?: string; url?: string };
  installationStatus: "not-configured" | "disabled" | "configured";
  configurations: McpCatalogConfiguration[];
}

export interface McpCatalogData {
  categories: Array<{ id: string; name: string }>;
  entries: CatalogEntry[];
}

type CredentialSource = "keyring" | "environment" | "required" | "configured" | "none";

export interface McpServer extends Pick<McpServerConfig, "transport" | "catalogId" | "url" | "authType" | "authHeaderName" | "command" | "args" | "authEnv" | "timeoutMs"> {
  name: string;
  disabled: boolean;
  /** Saved in the desktop app, not in penguin.json. */
  custom: boolean;
  logoUrl?: string;
  scope?: "global" | "project" | "config";
  enabledInProject?: boolean;
  projectOptIn?: boolean;
  shareWithRuntimes?: string[];
  shareWithAntigravity?: boolean;
  oauthStatus?: string;
  oauthClientId?: string;
  oauthScopes?: string[];
  credentialSource: CredentialSource;
  hasAuth?: boolean;
}

// ---- Shared state ---------------------------------------------------------

interface Runtime {
  id: string;
  label: string;
  mcp?: string;
}

interface Project {
  id: string;
  workspace: string | null;
}

/** A helper of an active run, or a finished one from `GET /api/agents`. */
export interface AgentRecord {
  id?: string;
  /** Active helpers have a `name`, saved results an `agent`. */
  name?: string;
  agent?: string;
  session?: string | null;
  status?: string;
  success?: boolean;
  done?: boolean;
  prompt?: string;
  output?: string;
  error?: string;
  /** The end of the text streamed so far. */
  partial?: string;
  toolsUsed?: string[];
  /** One line per tool event. */
  events?: string[];
}

interface BootState extends Pick<BootPayload, "preferences" | "defaults"> {
  native: boolean;
  keyStorage?: boolean;
  mcp: McpServer[];
  hooks?: HookItem[];
  trust?: { trusted: boolean };
}

interface McpProvidersState {
  /** `null` until the first bootstrap has loaded. Nothing here renders before that. */
  boot: BootState | null;
  runtimes: Runtime[];
  session: { id?: string; title?: string } | null;
  view: string;
  busy: boolean;
  operation: boolean;
  agents: Map<string, AgentRecord>;
  agentHistory: AgentRecord[];
}

// ---- Dependencies ---------------------------------------------------------

/** Everything app.ts passes in. `catalogData` and `catalogRequest` are accessors: use them through `deps`, never by destructuring. */
export interface McpProvidersDeps {
  $: DomQuery;
  el: ElFn;
  button: ButtonFn;
  editorButton: ButtonFn;
  icon: IconFn;
  state: McpProvidersState;
  request: RequestFn;
  notice: NoticeFn;
  savedNotice(message: string, result: NextRunResult | undefined): void;
  statePanel: StatePanelFn;
  modal: ModalFn;
  field: FieldFn;
  mountModelAtelier: typeof mountModelAtelier;
  /** Only passed on to the model settings. */
  settingsUi: SettingsUi;
  selectSettings(section: string, anchor?: string, options?: object): void;
  selectedSection(): HTMLElement | null;
  settingsBusy(): boolean;
  describeDisabled(control: HTMLButtonElement | FieldControl, reason?: string): void;
  catalogUi: { open(): void };
  save(update: object): Promise<NextRunResult>;
  saveRunDefaults(values: object): Promise<void>;
  reloadBoot(): Promise<void>;
  syncControls(): void;
  profiles(): ProviderProfile[];
  modelPreference(profile: ProviderProfile | undefined, model: string): DesktopModelPreference | undefined;
  desktopModelName(profile: ProviderProfile | undefined, model: string): string;
  formatModelName(id: string): string;
  modelFamilyLogo(modelId: string, modelName?: string, fallback?: string): string;
  formatTokens: Intl.NumberFormat;
  effortLabel(mode: string): string;
  reasoningLevels(control: ReasoningControl): ReasoningLevel[];
  providerRuntime(): boolean;
  displayText(value: unknown): string;
  effort: { data: CurrentChat["data"]; saving: boolean };
  choices(select: HTMLSelectElement, values: readonly ChoiceOption[], preferred?: string): void;
  modelOptions(provider: string): ChoiceOption[];
  show(view: string): void;
  activeProject(): Project | undefined;
  usageTable(rows: ReadonlyArray<readonly [label: string, value: string]>): HTMLDListElement;
  isReservedOrchestratorName(name: string): boolean;
  /** Remembers the focused control of a keyed row and returns a function that restores it. */
  rowFocus(list: HTMLElement, attribute: string): () => void;
  discover(server: string): Promise<void>;
  record(title: string, description?: string, actions?: Node[], status?: string): RecordRow;
  statusChip(status: string, reason?: string, label?: string): HTMLElement;
  integrationItemFor(kind: IntegrationKind, id: string): IntegrationItem | undefined;
  mcpStepper(server: McpServer): HTMLElement;
  runtimeMatrix(server: McpServer): HTMLElement | null;
  applyHubFilter(view: string): void;
  copyButton(text: string): HTMLButtonElement;
  markdown(text: string): Node;
  /** Browse buttons for a path input, or nothing outside the desktop app. */
  browsePath(input: HTMLInputElement, choices: ReadonlyArray<readonly [kind: SourceKind, label: string]>): HTMLElement[];
  manageTrust(): Promise<void>;
  focusComposer(): void;
  openSession(id: string): Promise<unknown>;
  catalogData: McpCatalogData | undefined;
  /** Grows with every catalog request, so a late response can be dropped. */
  catalogRequest: number;
}
