import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { release as osRelease } from 'node:os';
import { createInterface } from 'node:readline';
import { moteText } from '@mote/shared/i18n';
import type { MeetingAudioBackend, MeetingAudioHandle, MeetingCaptureResult } from './meeting-recording';

interface HelperMessage {
  status?: string;
  file?: string;
  durationMs?: number;
  microphone?: boolean;
  systemAudio?: boolean;
  audioBackend?: string;
  trackLayout?: string;
  partial?: boolean;
  warnings?: unknown;
  error?: unknown;
  code?: unknown;
}

/** macOS 14.2 corresponds to Darwin 23.2.0 (CoreAudio Process Tap API availability). */
export function isMacOSProcessTapSupported(releaseString = osRelease(), platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'darwin') return false;
  const parts = releaseString.split('.').map(n => Number.parseInt(n, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  return major > 23 || (major === 23 && minor >= 2);
}

/** The private helper owns CoreAudio Process Tap / ScreenCaptureKit in an isolated
 * subprocess. Node only supplies the session directory, excluded bundle IDs, and
 * stop file; it never receives microphone or system-audio samples. */
export class NativeMeetingAudioBackend implements MeetingAudioBackend {
  constructor(private readonly helperPath: string) {}

  async start(input: {
    id: string;
    directory: string;
    outputFile: string;
    stopFile: string;
    maxDurationMs: number;
    audioDefaultExcluded?: boolean;
    audioExcludedAppIds?: readonly string[];
    audioAllowedAppIds?: readonly string[];
  }): Promise<MeetingAudioHandle> {
    const child = spawn(this.helperPath, ['meeting-audio'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout });
    const messages: HelperMessage[] = [];
    const waiters: { predicate: (message: HelperMessage) => boolean; resolve: (message: HelperMessage) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];
    const closed = new Promise<number | null>(resolve => child.once('close', code => resolve(code)));
    let failure: Error | undefined;
    child.once('error', error => { failure = error; lines.close(); });
    child.stderr.resume();
    lines.on('line', line => {
      let message: HelperMessage;
      try { message = JSON.parse(line) as HelperMessage; } catch { return; }
      messages.push(message);
      for (const waiter of [...waiters]) if (waiter.predicate(message)) { clearTimeout(waiter.timer); waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(message); }
      if (message.status === 'failed') {
        const text = message.code === 'system_audio_permission_required'
          ? moteText('录音未开始。请在系统设置中允许系统音频录音权限后重试。')
          : (typeof message.error === 'string' && message.error ? message.error : moteText('本机会议录音助手启动失败。'));
        const error = new Error(text);
        for (const waiter of waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(error); }
      }
    });
    const waitFor = (predicate: (message: HelperMessage) => boolean, timeoutMs: number, timeoutMessage: string): Promise<HelperMessage> => new Promise((resolve, reject) => {
      const existing = messages.find(predicate); if (existing) { resolve(existing); return; }
      const failed = messages.find(message => message.status === 'failed');
      if (failed) {
        const text = failed.code === 'system_audio_permission_required'
          ? moteText('录音未开始。请在系统设置中允许系统音频录音权限后重试。')
          : (typeof failed.error === 'string' && failed.error ? failed.error : timeoutMessage);
        reject(new Error(text));
        return;
      }
      const waiter = { predicate, resolve, reject, timer: setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); reject(new Error(timeoutMessage)); }, timeoutMs) };
      waiters.push(waiter);
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify({
      ...input,
      audioDefaultExcluded: input.audioDefaultExcluded === true,
      audioExcludedAppIds: [...(input.audioExcludedAppIds ?? [])],
      audioAllowedAppIds: [...(input.audioAllowedAppIds ?? [])],
      preferProcessTap: isMacOSProcessTapSupported(),
    }) + '\n');
    let ready: HelperMessage;
    try { ready = await waitFor(message => message.status === 'recording', 20000, moteText('本机会议录音助手没有开始录音。')); }
    catch (error) {
      child.kill();
      await closed.catch(() => undefined);
      throw error;
    }
    let stopped = false;
    return {
      stop: async (): Promise<MeetingCaptureResult> => {
        if (stopped) throw new Error(moteText('这场会议录音已经结束。'));
        stopped = true;
        await writeFile(input.stopFile, 'stop\n');
        let code: number | null;
        try { code = await Promise.race([closed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(moteText('本机会议录音助手没有及时结束。'))), 120000))]); }
        catch (error) { child.kill(); await closed.catch(() => undefined); throw error; }
        if (failure) throw failure;
        const final = [...messages].reverse().find(message => message.status === 'recorded' || message.status === 'failed');
        if (final?.status === 'failed') throw new Error(typeof final.error === 'string' && final.error ? final.error : moteText('本机会议录音助手未能完成录音。'));
        if (!final || final.status !== 'recorded' || typeof final.file !== 'string' || !final.file) throw new Error(code === 0 ? moteText('本机会议录音助手没有返回音频。') : moteText('本机会议录音助手异常退出。'));
        const audioBackend = final.audioBackend === 'process_tap' || final.audioBackend === 'sck' ? final.audioBackend : (ready.audioBackend === 'process_tap' || ready.audioBackend === 'sck' ? ready.audioBackend : undefined);
        const trackLayout = final.trackLayout === 'dual_mono_aac' || final.trackLayout === 'single_mono_aac' ? final.trackLayout : undefined;
        return {
          filePath: final.file,
          durationMs: typeof final.durationMs === 'number' && Number.isFinite(final.durationMs) && final.durationMs >= 0 ? final.durationMs : 0,
          microphone: final.microphone !== false || ready.microphone !== false,
          systemAudio: final.systemAudio === true && ready.systemAudio !== false,
          ...(audioBackend ? { audioBackend } : {}),
          ...(trackLayout ? { trackLayout } : {}),
          warnings: Array.isArray(final.warnings) ? final.warnings.filter((value): value is string => typeof value === 'string').slice(0, 20) : [],
        };
      },
    };
  }

  async recover(input: { id: string; directory: string; outputFile: string }): Promise<MeetingCaptureResult | undefined> {
    const child = spawn(this.helperPath, ['meeting-recover'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout });
    const messages: HelperMessage[] = [];
    lines.on('line', line => {
      try { messages.push(JSON.parse(line) as HelperMessage); } catch { /* ignore */ }
    });
    let spawnError: Error | undefined;
    let timedOut = false;
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(input) + '\n');
    const code = await Promise.race([
      new Promise<number | null>(resolve => {
        child.once('close', exitCode => resolve(exitCode));
        child.once('error', err => { spawnError = err; resolve(-1); });
      }),
      new Promise<number | null>(resolve => setTimeout(() => { timedOut = true; child.kill(); resolve(-1); }, 120_000)),
    ]);
    lines.close();
    if (spawnError) throw spawnError;
    if (timedOut) throw new Error(moteText('会议录音分段恢复超时，稍后将重试。'));
    const failed = [...messages].reverse().find(m => m.status === 'failed');
    if (code !== 0 || failed) {
      throw new Error(typeof failed?.error === 'string' && failed.error ? failed.error : moteText('会议录音分段恢复暂时失败，稍后将重试。'));
    }
    const empty = [...messages].reverse().find(m => m.status === 'empty');
    const recovered = [...messages].reverse().find(m => m.status === 'recovered');
    if (!recovered) {
      if (empty) return undefined;
      throw new Error(moteText('会议录音分段恢复未返回有效状态，稍后将重试。'));
    }
    if (typeof recovered.file !== 'string' || !recovered.file) {
      throw new Error(moteText('会议录音分段恢复未返回音频路径，稍后将重试。'));
    }
    const audioBackend = recovered.audioBackend === 'process_tap' || recovered.audioBackend === 'sck' ? recovered.audioBackend : undefined;
    const trackLayout = recovered.trackLayout === 'dual_mono_aac' || recovered.trackLayout === 'single_mono_aac' ? recovered.trackLayout : undefined;
    return {
      filePath: recovered.file,
      durationMs: typeof recovered.durationMs === 'number' && Number.isFinite(recovered.durationMs) && recovered.durationMs >= 0 ? recovered.durationMs : 0,
      microphone: recovered.microphone === true,
      systemAudio: recovered.systemAudio === true,
      partial: true,
      ...(audioBackend ? { audioBackend } : {}),
      ...(trackLayout ? { trackLayout } : {}),
      warnings: Array.isArray(recovered.warnings) ? recovered.warnings.filter((value): value is string => typeof value === 'string').slice(0, 20) : [],
    };
  }
}

export function meetingRecordingPermissions(): import('./meeting-recording').MeetingRecordingPermissions {
  // Electron is imported lazily so pure manager tests never need a browser process.
  const { systemPreferences } = require('electron') as typeof import('electron');
  const media = (value: string): import('./meeting-recording').MeetingPermissionValue => value === 'granted' ? 'granted' : value === 'denied' ? 'denied' : value === 'not-determined' ? 'not-determined' : 'unsupported';
  const microphone = media(systemPreferences.getMediaAccessStatus('microphone'));
  if (isMacOSProcessTapSupported()) {
    // macOS 14.2+ CoreAudio Process Tap uses its own System Audio Recording Only TCC scope,
    // decoupled from Screen Recording permission. macOS prompts when the tap is first created.
    return { microphone, systemAudio: 'granted', systemAudioMode: 'process_tap' };
  }
  return { microphone, systemAudio: media(systemPreferences.getMediaAccessStatus('screen')), systemAudioMode: 'screen_capture' };
}

export async function requestMeetingMicrophone(): Promise<boolean> {
  const { systemPreferences } = require('electron') as typeof import('electron');
  if (process.platform !== 'darwin') return false;
  if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true;
  return systemPreferences.askForMediaAccess('microphone');
}
