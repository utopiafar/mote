/** Renderer/main data contract. Keep platform and implementation dependencies outside this module. */
import type { SourceContextSnapshot } from '@mote/shared';

export type CaptureContextChannel = 'screen' | 'structured' | 'activity' | 'notifications';
export interface SourceContextState {
  snapshot: SourceContextSnapshot;
  pending?: {expectedVersion:number;description:string};
  conflict?: boolean;
  error?: 'denied'|'unavailable';
}


export type SourceRetention = 'snapshot' | 'reference' | 'archive';
/** Why a local file scan withheld absence publication. */
export type FileScanDegraded = 'root_unavailable' | 'root_changed' | 'permission_denied' | 'scan_incomplete';
export interface SourceDefinition {
  initialSync?: 'all' | 'new_only';
  id: string; name: string; kind: string; deviceId: string;
  platform: 'macos' | 'import'; retention: SourceRetention; enabled: boolean;
}
export interface SourceOptions {
  name?: string;
  /** Optional initial owner declaration, transported separately from source content. */
  description?: string;
  /** Collector-only policy: false captures one immutable import; undefined keeps continuous watching. */
  syncContinuously?: boolean;
  /** Explicit owner confirmation that snapshot file bytes are sent for central processing. */
  centralProcessingConsent?: boolean;
  allowRead?:boolean;
  initialSync?: 'all' | 'new_only';
  retention: SourceRetention; intervalSeconds: number; trackDeletions: boolean;
  extensions: string[]; excludedPaths: string[]; redactLiterals: string[];
}
export interface LocalSource extends SourceDefinition, Omit<SourceOptions, 'name'> {
  importCompletedAt?: string;
  path?: string; calendarId?: string; agent?: CodingProvider;
}
export interface SourceStatus {
  context?: SourceContextState;
  blocked?: number;
  failures?: {externalId:string;title:string;status:number;localPolicy?:true}[];
  facts?: import('@mote/shared/native-status').NativeStatusView;
  scanComplete?: boolean;
  /** Present while the last scan could not safely publish absence. */
  degraded?: FileScanDegraded;
  lastAcknowledgedAt?: string;
  /** Process-local outbox membership revision, including policy restaging and quarantine. */
  pendingContentRevision?: number;
  source: LocalSource; state: 'idle' | 'syncing' | 'paused' | 'error' | 'permission_required';
  message: string; pending: number; lastSyncAt?: string; items: number; skipped: number;
}
export interface CalendarChoice { id: string; title: string }
export type BuiltinCodingProvider = 'claude' | 'codex' | 'kimi' | 'opencode' | 'antigravity' | 'qoder' | 'hermes';
export type CodingProvider = BuiltinCodingProvider | (string & {});

export type MeetingPermissionValue='granted'|'denied'|'not-determined'|'unsupported';
export type MeetingSystemAudioMode='process_tap'|'screen_capture';
export interface MeetingRecordingPermissions {microphone:MeetingPermissionValue;systemAudio:MeetingPermissionValue;systemAudioMode?:MeetingSystemAudioMode}
export interface MeetingSessionView {
  id:string;startedAt:string;endedAt?:string;state:'recording'|'completed'|'uploaded'|'failed';
  durationMs:number;microphone:boolean;systemAudio:boolean;noticeAcknowledgedAt:string;
  platform:'macos'|'android';warnings:string[];partial?:boolean;interrupted?:boolean;audioBackend?:'process_tap'|'sck';trackLayout?:'dual_mono_aac'|'single_mono_aac';
  uploadedAt?:string;captureId?:string;uploadOrigin?:string;deviceId?:string;localContentRelease?:{at:string;pending?:true};error?:string;
}
export interface MeetingRecordingStatus {
  noticeAcknowledged:boolean;recording:boolean;startedAt?:string;permissions:MeetingRecordingPermissions;
  pendingUploads:number;lastSession?:MeetingSessionView;sessions:MeetingSessionView[];error?:string;
}

export interface CodingAgentDiscovery { provider: CodingProvider; name: string; path: string; available: boolean }
