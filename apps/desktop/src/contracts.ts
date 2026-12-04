import type {CustomPageFrameTarget, CustomPageFrameClaim, CustomPageFrameGrant, CustomPageFrameRevocation} from './contracts/custom-page';
export type SyncMode = 'realtime' | 'interval' | 'batch' | 'manual';
export interface DiagnosticsOptions { enabled: boolean; intervalMs: number; maxSamples?: number }
export interface DeviceSnapshot { queueBytes: number; modelBytes: number; batteryPercent?: number; charging?: boolean; onBattery?: boolean }
export interface CaptureMeasurement { outcome: 'saved' | 'blocked' | 'failed'; imageBytes?: number; inferenceMs?: number; ocrMs?: number; durationMs?: number }
export interface Counters { saved: number; blocked: number; failed: number; imageBytes: number; uploadedBytes: number; inferenceMs: number; ocrMs: number; captureMs: number }
export interface DiagnosticSample extends DeviceSnapshot {
  at: string; processId: number; rssBytes: number; cpuUserMicros: number; cpuSystemMicros: number;
  deviceBatteryDeltaPct?: number; queueDeltaBytes?: number; counters: Counters;
}
export interface DiagnosticsStatus { enabled: boolean; sampleCount: number; fileBytes: number; counters: Counters; latest?: DiagnosticSample; error?: string }
export interface SyncStatus { uploadBytesPerSecond?: number; state: 'unconfigured' | 'idle' | 'waiting' | 'uploading' | 'error' | 'manual'; mode: SyncMode; message: string; nextUploadAt?: string; lastUploadAt?: string; pendingRecords: number; localBacklogUnbound?: boolean }
export interface CollectionMode { duration: boolean; screenshots: boolean; structured: boolean }
export type Platform = 'macos' | 'windows' | 'linux';
export type ClientPage = 'notes' | 'sources' | 'settings' | 'capture-sync' | 'central' | 'capture-start' | 'permissions' | 'storage' | 'sync' | 'connection';
export type Rectangle = { x: number; y: number; width: number; height: number };
export interface Config {
  uploadGate?: import('./contracts/settings').UploadGateConfig;
  serverUrl: string;
  syncMode: SyncMode;
  syncPaused?: boolean;
  syncIntervalMinutes: number;
  syncBatchSize: number;
  deviceId: string;
  deviceName: string;
  intervalMs: number;
  captureStorageDirectory: string;
  structuredOcrEnabled: boolean;
  chromeOrigins: string[];
  uiPageRules?: import('@mote/shared').UiRule[];
  notificationCollectionEnabled?: boolean;
  defaultCollection: CollectionMode;
  appCollectionRules: Record<string, CollectionMode>;
  masks: Rectangle[];
  idlePauseSeconds: number;
  metadataEnabled: boolean;
  diagnosticsEnabled: boolean;
  diagnosticIntervalSeconds: number;
  imageDedupeMode: import('./contracts/settings').ImageDedupeMode;
  packedUpload: boolean;
  jpegQuality: number;
  captureMaxSide: number;
  pauseOnBattery: boolean;
  batteryPauseBelowPct: number;
  openAtLogin: boolean;
  token?: string;
  credentialScope?: 'owner';
  authSignedOut?: boolean;
  authExpiresAt?: number;
  authSessionOnly?: boolean;
  /** Hash-only source checkpoint identity survives an app-scoped login restart. */
  authSourceBinding?: string;
}
export type PublicConfig = Omit<Config, 'token'> & { tokenConfigured: boolean };
export type ConfigUpdate = Omit<Config, 'token' | 'deviceId'> & { token?: string; confirmLocalBacklog?: boolean };
export interface CaptureEvent {
  stateSeries?: import('@mote/shared/state-series').StateSeries;
  id: string;
  deviceId: string;
  deviceName: string;
  platform: Platform;
  capturedAt: string;
  durationMs: number;
  appId: string;
  appName: string;
  imageMime?: 'image/jpeg';
  ocrText?: string;
  ocr?: { status: 'pending' | 'completed' | 'disabled' | 'failed'; reason?: 'charging'; updatedAt?: string };
  source: 'screen' | 'note' | 'activity' | 'notification' | 'ui_page' | 'media';
  metadata?: import('@mote/shared').RecordMetadata;
  mood?: string;
  privacy: { excluded: false; redacted: boolean; mode: 'local' | 'none'; collection?: 'content' | 'activity'; reason?: string };
}
export interface Status {
  /** Non-secret runtime epoch; changing credentials invalidates in-flight private readers. */
  authorizationGeneration?: number;
  facts?: import('@mote/shared/native-status').NativeStatusView;
  operations?: import('./contracts/operations').BackgroundJob[];
  storage?: { directory: string; defaultDirectory: string; custom: boolean; cleanupPending: boolean; recoveryRequired?: string };
  sync: SyncStatus;
  environment?: { profile: string; defaultProfile: boolean; dataDirectory: string };
  running: boolean;
  state: 'stopped' | 'capturing' | 'paused' | 'permission_required' | 'error';
  message: string;
  queueDepth: number;
  queueRecords:number;
  queueBytes: number;
  lastCaptureAt?: string;
  lastUploadAt?: string;
  lastUploadError?: string;
  nextRetryAt?: string;
  screenPermission: string;
  platform: Platform;
  encryptedTokenStorage: boolean;
  credentialStorage?: 'system' | 'json';
  config: PublicConfig;
  diagnostics?: DiagnosticsStatus;
}
export interface DesktopApi {
  checkChromePermissions(id:string):Promise<import('./contracts/chrome').ChromePermissionStatus>;
  cancelChromePermissions(id:string):Promise<void>;
  openChromeExtensions():Promise<void>;
  captureContext(channel:import('./contracts/sources').CaptureContextChannel):Promise<import('./contracts/sources').SourceContextState>;
  saveCaptureContext(channel:import('./contracts/sources').CaptureContextChannel,input:{expectedVersion:number;description:string}):Promise<import('./contracts/sources').SourceContextState>;
  setupChromeCapture():Promise<{extensionId:string;extensionDirectory:string;manifestPath:string}>;
  initialAppearance: import('@mote/shared').AppearanceSnapshot;
  setAppearance(preference: import('@mote/shared').AppearancePreference): Promise<import('@mote/shared').AppearanceSnapshot>;
  onAppearance(callback: (value: import('@mote/shared').AppearanceSnapshot) => void): () => void;
  workActivity(input?:import('./contracts/content').WorkActivityQuery):Promise<import('@mote/shared').WorkActivityPage>;
  openWorkActivity(workId:string):Promise<void>;
  syncHistory(input: import('./contracts/sync-history').SyncHistoryQuery): Promise<import('./contracts/sync-history').SyncHistoryPage>;
  syncHistoryContents(input: import('./contracts/sync-history').SyncHistoryContentQuery): Promise<import('./contracts/sync-history').SyncHistoryContentPage>;
  syncHistoryContent(runId: string, key: string, chunkOffset?: number, includeImage?:boolean): Promise<import('./contracts/content').SyncContent>;
  syncHistoryPending(): Promise<{source:import('./contracts/sync-history').SyncSource;pending:number;review:number;blocked:number;retrying:number}[]>;
  permissionStatus(): Promise<import('./contracts/permissions').PermissionStatus>;
  permissionSettings(kind: import('./contracts/permissions').PermissionKind): Promise<void>;
  requestPermission(kind: import('./contracts/permissions').PermissionKind): Promise<void>;
  restartForPermissions(): Promise<void>;
  storageStatistics(): Promise<import('@mote/shared/storage-statistics').StorageStatistics>;
  language(): Promise<{preference: import('@mote/shared/i18n').LanguagePreference; locale: import('@mote/shared/i18n').Locale}>;
  setLanguage(preference: import('@mote/shared/i18n').LanguagePreference): Promise<{preference: import('@mote/shared/i18n').LanguagePreference; locale: import('@mote/shared/i18n').Locale}>;
  restartForStorageRecovery(): Promise<void>;
  chooseCaptureDirectory(): Promise<{ canceled: boolean; directory?: string }>;
  openCaptureDirectory(): Promise<void>;
  compressionPreview(quality: number, maxSide: number): Promise<import('./contracts/settings').CompressionPreview>;
  browseCaptures(input: import('./contracts/content').BrowseRequest): Promise<import('./contracts/content').BrowserPage>;
  captureDetail(location: import('./contracts/content').CaptureLocation, id: string): Promise<import('./contracts/content').BrowserDetail>;
  captureImage(location: import('./contracts/content').CaptureLocation, id: string, thumbnail: boolean): Promise<string>;
  installedApplications(): Promise<{ appId: string; appName: string; appVersion?: string }[]>;
  onNavigate(callback: (page: ClientPage) => void): () => void;
  previewConnection(input: string): Promise<import('./contracts/connection').ConnectionPreview>;
  importConnection(kind: 'json' | 'qr'): Promise<{ canceled: boolean; preview?: import('./contracts/connection').ConnectionPreview }>;
  cancelConnection(): Promise<void>;
  confirmConnection(id: string, origin: string, deviceName: string): Promise<Status>;
  testConnection(): Promise<import('./contracts/connection').ConnectionStatus>;
  connectionStatus(): Promise<import('./contracts/connection').ConnectionStatus>;
  updateStatus(): Promise<import('./contracts/settings').UpdateStatus>;
  updateChannel(channel: 'stable' | 'preview'): Promise<import('./contracts/settings').UpdateStatus>;
  checkUpdate(): Promise<import('./contracts/settings').UpdateStatus>;
  downloadUpdate(): Promise<import('./contracts/settings').UpdateStatus>;
  cancelUpdate(): Promise<import('./contracts/settings').UpdateStatus>;
  installUpdate(): Promise<void>;
  revealUpdate(): Promise<void>;
  releaseNotes(): Promise<void>;
  openFeedback(): Promise<void>;
  codingAgents(): Promise<import('./contracts/sources').CodingAgentDiscovery[]>;
  addCodingAgent(provider: import('./contracts/sources').CodingProvider, options: import('./contracts/sources').SourceOptions): Promise<string>;
  sources(): Promise<import('./contracts/sources').SourceStatus[]>;
  meetingRecordingStatus(): Promise<import('./contracts/sources').MeetingRecordingStatus>;
  acknowledgeMeetingNotice(): Promise<import('./contracts/sources').MeetingRecordingStatus>;
  startMeetingRecording(): Promise<import('./contracts/sources').MeetingRecordingStatus>;
  stopMeetingRecording(): Promise<import('./contracts/sources').MeetingRecordingStatus>;
  syncMeetingRecordings(): Promise<void>;
  sourceArchivedContent(id:string,cursor?:string):Promise<import('./contracts/content').CentralContentPage>;
  sourcePendingContent(id:string):Promise<import('./contracts/content').LocalContentPage>;
  sourceContext(id:string):Promise<import('./contracts/sources').SourceContextState>;
  saveSourceContext(id:string,input:{expectedVersion:number;description:string}):Promise<import('./contracts/sources').SourceContextState>;
  selectSourceFiles(mode: 'files' | 'directory'): Promise<{canceled:boolean;selectionId?:string;names?:string[]}>;
  confirmSourceFiles(selectionId:string, options: import('./contracts/sources').SourceOptions): Promise<{sourceIds:string[]}>;
  cancelSourceFiles(selectionId:string): Promise<void>;
  memoryTopics(): Promise<import('./contracts/content').TopicDirectory>;
  memoryTopicPage(input?:import('./contracts/content').TopicQuery): Promise<import('./contracts/content').TopicPage>;
  memoryTopicEvidence(memoryId:string,evidenceId:string): Promise<import('./contracts/content').TopicEvidence>;
  memoryTopicDetail(id:string): Promise<import('./contracts/content').TopicMemory>;
  centralContent(cursor?:string,query?:string): Promise<import('./contracts/content').CentralContentPage>;
  centralContentDetail(id:string,offset?:number,image?:boolean): Promise<import('./contracts/content').SyncContent>;
  localContent(offset?:number,query?:string,pendingOnly?:boolean,limit?:number): Promise<import('./contracts/content').LocalContentPage>;
  releaseLocalContent(key:string):Promise<void>;
  saveLocalContentOriginal(key:string):Promise<void>;
  localContentDetail(key:string, image?:boolean): Promise<import('./contracts/content').ContentDetail|import('./contracts/content').SyncContent>;
  chooseSourceFiles(mode: 'files' | 'directory', options: import('./contracts/sources').SourceOptions): Promise<{ canceled: boolean }>;
  connectActionCalendar(): Promise<{deviceId:string}>;
  authorizeCalendar(): Promise<import('./contracts/sources').CalendarChoice[]>;
  addCalendarSource(id: string, options: import('./contracts/sources').SourceOptions): Promise<string>;
  updateSource(id: string, options: import('./contracts/sources').SourceOptions & { enabled: boolean }): Promise<void>;
  syncSources(scope:string): Promise<void>;
  openCalendarPermissions(): Promise<void>;
  setSyncPaused(paused:boolean): Promise<Status>;
  status(): Promise<Status>;
  openQuickNote?(): Promise<void>;
  resizeQuickNote?(expanded: boolean): Promise<void>;
  /** Main-owned trusted guard: register a nonce before the host creates the
   * custom-page iframe, then bind exactly one direct child after it loads. */
  customPagePrepare(target: CustomPageFrameTarget): Promise<{epoch: number}>;
  customPageClaim(claim: CustomPageFrameClaim): Promise<CustomPageFrameGrant>;
  /** Subscribe before claim; a matching revocation means the granted epoch is
   * dead and the consumer must end its channel. */
  onCustomPageRevoked(callback: (value: CustomPageFrameRevocation) => void): () => void;
  noteDraft(): Promise<import('./contracts/note').NoteDraft>;
  updateNoteDraft(input: import('./contracts/note').NoteDraft): Promise<import('./contracts/note').NoteDraft>;
  saveNote(input: import('./contracts/note').NoteDraft): Promise<{ id: string; draft: import('./contracts/note').NoteDraft }>;
  openCentral(page?: string, evidenceId?: string,conversationId?:string): Promise<void>;
  exportSupport(hours?:number): Promise<{ canceled: boolean }>;
  exportDiagnostics(): Promise<{ canceled: boolean }>;
  readRawEvents(): Promise<string>;
  readEvents(): Promise<import('./contracts/operations').SupportEvent[]>;
  logSettings(): Promise<import('./contracts/settings').RuntimeLogPolicy & {directory: string}>;
  saveLogSettings(input: import('./contracts/settings').RuntimeLogPolicy): Promise<import('./contracts/settings').RuntimeLogPolicy & {directory: string}>;
  openLogDirectory(): Promise<void>;
  exportLogs(): Promise<{canceled:boolean}>;
  sampleDiagnostics(): Promise<Status>;
  configure(update: ConfigUpdate): Promise<Status>;
  start(): Promise<Status>;
  stop(): Promise<Status>;
  reviewPending(): Promise<{id:string;capturedAt:string;appName:string}[]>;
  approveReview(id:string): Promise<void>;
  rejectReview(id:string): Promise<void>;
  retry(): Promise<Status>;
  openPermissions(): Promise<void>;
  openDataFolder(): Promise<void>;
  exportMetadata(): Promise<void>;
  exportQueue(): Promise<{canceled:true}|{canceled:false;path:string;file:import('./contracts/operations').BackupFileIdentity}>;
  importQueue(): Promise<{canceled:true}|{canceled:false;state:'imported';imported:number;file:import('./contracts/operations').BackupFileIdentity}|{canceled:false;state:'incomplete';phase:'validation'|'saving'|'cleanup';imported:number;total?:number;currentRecordUnconfirmed:boolean;error:string;file:import('./contracts/operations').BackupFileIdentity}>;
  onStatus(callback: (status: Status) => void): () => void;
}
