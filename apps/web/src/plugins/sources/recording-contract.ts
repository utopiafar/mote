import type { OwnerRelation } from '@mote/shared';

/** Cloud recording connector UI contract (moved out of vendor-neutral `@mote/shared`). */
export interface RecordingSelection {
  enabled: boolean;
  start: string;
  end?: string;
  autoSync: boolean;
  backupAudio: true;
}

export interface RecordingEnvironment {
  installed: boolean;
  version?: string;
  configured: boolean;
  error?: string;
}

export interface RecordingAuthorizationStatus {
  revision: string;
  environment?: RecordingEnvironment;
  task?: {
    id: string;
    kind: 'setup' | 'configure' | 'login';
    state: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
    authorizationUrl?: string;
    expiresAt?: string;
    error?: string;
  };
}

export interface RecordingStatus {
  category?: 'recordings';
  label?: string;
  setup?: { description?: string; command?: string; documentationUrl?: string };
  authorization?: RecordingAuthorizationStatus;
  provider: string;
  connected: boolean;
  accountName?: string;
  sourceId?: string;
  ownerRelation?: OwnerRelation;
  selection: RecordingSelection;
  steps: { id: string; phase: string; state: string; attempts: number; title?: string; availableAt?: number; error?: string }[];
  stepsTotal?: number;
  counts: { transcripts: number; audio: number; empty?: number; pending: number; failed: number };
  error?: string;
}
