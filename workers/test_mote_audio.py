"""Generated PCM only; normalization, interval mapping and WAV export stay real."""
import base64
import hashlib
import io
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

from mote_audio import (MOTE_DUAL_TRACK_COMMENT, exclusive_sample, file_sha256,
                        frame_interval, is_verified_mote_dual_track, normalize,
                        probe_mote_dual_track, read_pcm, sample_bytes, speaker_previews)


def generated_wav(path, frames, channels=1, rate=16000):
    pcm = b''.join(struct.pack('<h', (i % 2000) - 1000) * channels for i in range(frames))
    with wave.open(str(path), 'wb') as writer:
        writer.setparams((channels, 2, rate, 0, 'NONE', 'not compressed'))
        writer.writeframes(pcm)
    return pcm


class AudioPrimitives(unittest.TestCase):
    def test_model_labels_do_not_share_the_preview_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'generated.wav'
            generated_wav(source, 16000 * 30)
            rows = [{'speaker': i, 'startMs': i*500, 'endMs': i*500+400} for i in range(48)]
            clips = speaker_previews(source, rows)
            self.assertEqual(len({r['speaker'] for r in rows}), 48)
            self.assertEqual(len(rows), 48)
            self.assertEqual(rows[-1]['speaker'], 47)
            self.assertEqual(len(clips), 16)
            self.assertEqual([clip['speaker'] for clip in clips], list(range(16)))

    def test_label_output_keeps_a_hard_bound(self):
        rows = [{'speaker': i, 'startMs': i*1000, 'endMs': i*1000+500} for i in range(100001)]
        with self.assertRaises(OverflowError):
            speaker_previews('no-file-needed', rows)

    def test_long_recording_fragmentation_retains_every_model_label(self):
        for count in (140, 189):
            with tempfile.TemporaryDirectory() as directory:
                source = Path(directory)/'generated.wav'
                generated_wav(source, count*8000)
                rows = [{'speaker': i, 'startMs': i*500, 'endMs': i*500+400} for i in range(count)]
                before = [dict(row) for row in rows]
                clips = speaker_previews(source, rows)
                self.assertEqual(rows, before)
                self.assertEqual([r['speaker'] for r in rows], list(range(count)))
                self.assertEqual(len(clips), 16)
                for clip in clips:
                    with wave.open(io.BytesIO(base64.b64decode(clip['wavBase64']))) as reader:
                        self.assertEqual(reader.getnframes(), 6400)

    def test_exclusive_samples_exclude_other_and_unknown_speakers(self):
        rows = [{'startMs': 0, 'endMs': 5000, 'speaker': 0},
                {'startMs': 2000, 'endMs': 4000, 'speaker': 1}]
        self.assertEqual(exclusive_sample(rows, 0), (0, 2000))
        self.assertIsNone(exclusive_sample(rows, 1))
        self.assertIsNone(exclusive_sample(rows, 9))
        self.assertEqual(exclusive_sample([rows[0], {**rows[1], 'speaker': None}], 0), (0, 2000))

    def test_fully_overlapped_speakers_get_no_fabricated_clean_sample(self):
        rows = [{'startMs': 0, 'endMs': 2000, 'speaker': speaker} for speaker in (0, 1)]
        self.assertEqual(speaker_previews('no-file-needed', rows), [])
        self.assertEqual(speaker_previews('no-file-needed', [{'startMs': 0, 'endMs': 200, 'speaker': 0}]), [])

    def test_preview_budget_counts_playable_clips_rather_than_hiding_later_voices(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)/'generated.wav'
            generated_wav(source, 40000)
            rows = [{'startMs': 0, 'endMs': 100, 'speaker': i} for i in range(16)]
            rows.append({'startMs': 1000, 'endMs': 2000, 'speaker': 189})
            self.assertEqual([c['speaker'] for c in speaker_previews(source, rows)], [189])

    def test_sample_is_independently_playable_wav_with_exact_original_frames(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'source.wav'
            pcm = generated_wav(source, 32000)
            data = sample_bytes(source, 500, 1500)
            with wave.open(io.BytesIO(data)) as reader:
                self.assertEqual(reader.getnframes(), 16000)
                self.assertEqual(reader.getframerate(), 16000)
                self.assertEqual(reader.getnchannels(), 1)
                self.assertEqual(reader.getsampwidth(), 2)
                self.assertEqual(reader.readframes(16000), pcm[16000:48000])
            self.assertEqual(read_pcm(source), pcm)
            self.assertEqual(file_sha256(source), hashlib.sha256(source.read_bytes()).hexdigest())

    def test_preview_never_silently_clamps_outside_audio_or_exceeds_byte_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)/'source.wav'
            generated_wav(source, 16000*30)
            for start, end in [(-1, 100), (0, 30001), (100, 100), (200, 100), (0, float('inf')), (float('nan'), 100)]:
                with self.subTest(start=start, end=end), self.assertRaises(ValueError):
                    sample_bytes(source, start, end)
            with self.assertRaises(OverflowError):
                sample_bytes(source, 0, 30000)
            self.assertEqual(frame_interval(.0625, .125, 2), (1, 2))

    def test_inference_child_sets_offline_env_without_breaking_sockets(self):
        code = "import os; from mote_audio import offline_process; offline_process(); assert os.environ['HF_HUB_OFFLINE']=='1' and os.environ['MODELSCOPE_OFFLINE']=='1'"
        result = subprocess.run([sys.executable, '-c', code], cwd=Path(__file__).parent, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(shutil.which('ffmpeg'), 'ffmpeg is an optional local runtime dependency')
    def test_normalization_preserves_original_and_rejects_over_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'source.wav'
            generated_wav(source, 44100*2, channels=2, rate=44100)
            digest = hashlib.sha256(source.read_bytes()).hexdigest()
            self.assertEqual(normalize(source, Path(directory) / 'normalized.wav', 3000), 2000)
            self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), digest)
            with self.assertRaises(ValueError):
                normalize(source, source, 3000)
            with self.assertRaises(OverflowError):
                normalize(source, Path(directory) / 'limited.wav', 500)

    def test_decoder_keeps_protocol_duration_and_wall_clock_limits(self):
        with tempfile.TemporaryDirectory() as directory:
            source, destination = Path(directory)/'input.wav', Path(directory)/'output.wav'
            generated_wav(destination, 16000)
            with patch('mote_audio.subprocess.run') as run:
                normalize(source, destination, 1000, 17)
            command = run.call_args.args[0]
            self.assertEqual(command[command.index('-protocol_whitelist')+1], 'file,pipe')
            self.assertIn('-n', command)
            self.assertEqual(run.call_args.kwargs['timeout'], 17)
            for budget in (0, -1, float('inf'), float('nan'), 86400001):
                with self.subTest(budget=budget), self.assertRaises(ValueError):
                    normalize(source, destination, budget)

    def test_pcm_reader_rejects_wrong_format_and_truncated_payload(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)/'input.wav'
            generated_wav(source, 100, channels=2)
            with self.assertRaises(ValueError):
                read_pcm(source)
            generated_wav(source, 100)
            source.write_bytes(source.read_bytes()[:-2])
            with self.assertRaises(ValueError):
                read_pcm(source)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'ffmpeg/ffprobe optional')
    def test_verified_mote_dual_track_m4a_mixes_both_tracks_while_arbitrary_multitrack_does_not(self):
        import math
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            # Track 0: 440Hz tone in [0s, 1s], silence in [1s, 2s], 0.85 full-scale 440Hz in [2s, 3s]
            # Track 1: silence in [0s, 1s], 880Hz tone in [1s, 2s], 0.85 full-scale 440Hz in [2s, 3s]
            # Segment [2s, 3s] sums to 1.70 (> 1.0) so alimiter is genuinely exercised.
            rate = 48000
            t0_vals = []
            t1_vals = []
            for i in range(rate * 3):
                if i < rate:
                    t0_vals.append(int(math.sin(2 * math.pi * 440 * i / rate) * 12000))
                    t1_vals.append(0)
                elif i < rate * 2:
                    t0_vals.append(0)
                    t1_vals.append(int(math.sin(2 * math.pi * 880 * i / rate) * 12000))
                else:
                    peak = int(math.sin(2 * math.pi * 440 * i / rate) * 27850)
                    t0_vals.append(peak)
                    t1_vals.append(peak)
            t0_pcm = struct.pack(f'<{len(t0_vals)}h', *t0_vals)
            t1_pcm = struct.pack(f'<{len(t1_vals)}h', *t1_vals)
            t0, t1 = root / 't0.wav', root / 't1.wav'
            for p, pcm in ((t0, t0_pcm), (t1, t1_pcm)):
                with wave.open(str(p), 'wb') as w:
                    w.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
                    w.writeframes(pcm)

            verified_m4a = root / 'mote-verified.m4a'
            subprocess.run([
                'ffmpeg', '-y', '-loglevel', 'error', '-i', str(t0), '-i', str(t1),
                '-map', '0:a:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '64k',
                '-metadata', f'comment={MOTE_DUAL_TRACK_COMMENT}',
                '-metadata', 'artist=mote-meeting-v2',
                str(verified_m4a),
            ], check=True)
            unverified_m4a = root / 'arbitrary-multitrack.m4a'
            subprocess.run([
                'ffmpeg', '-y', '-loglevel', 'error', '-i', str(t0), '-i', str(t1),
                '-map', '0:a:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '64k',
                str(unverified_m4a),
            ], check=True)

            # Extensionless content-addressed blob copy must also be detected via `ftyp` magic bytes.
            blob_copy = root / ('a' * 64)
            blob_copy.write_bytes(verified_m4a.read_bytes())
            self.assertTrue(probe_mote_dual_track(blob_copy))

            mixed_wav = root / 'mixed.wav'
            normalize(verified_m4a, mixed_wav, 10000)
            mixed_samples = struct.unpack(f'<{len(read_pcm(mixed_wav)) // 2}h', read_pcm(mixed_wav))
            first_half_energy = sum(abs(s) for s in mixed_samples[2000:14000])
            second_half_energy = sum(abs(s) for s in mixed_samples[18000:30000])
            overlap_peaks = [abs(s) for s in mixed_samples[34000:46000]]
            self.assertGreater(first_half_energy, 1_000_000)
            self.assertGreater(second_half_energy, 1_000_000)
            # alimiter limit=0.95 keeps summed 1.70 peaks bounded below ~32200 without wraparound clipping.
            self.assertGreater(max(overlap_peaks), 25_000)
            self.assertLess(max(overlap_peaks), 32_200)

            # Arbitrary multi-track M4A without Mote provenance must NOT blindly amix track 1!
            single_wav = root / 'single.wav'
            normalize(unverified_m4a, single_wav, 10000)
            single_samples = struct.unpack(f'<{len(read_pcm(single_wav)) // 2}h', read_pcm(single_wav))
            single_first = sum(abs(s) for s in single_samples[2000:14000])
            single_second = sum(abs(s) for s in single_samples[18000:30000])
            self.assertGreater(single_first, 1_000_000)
            self.assertLess(single_second, 50_000)

            # Pure detector rejects stereo streams even if tags were spoofed.
            self.assertFalse(is_verified_mote_dual_track({
                'format': {'format_name': 'mov,mp4,m4a', 'tags': {'comment': MOTE_DUAL_TRACK_COMMENT, 'encoder': 'mote-meeting-v2:tracks=microphone,system'}},
                'streams': [{'codec_type': 'audio', 'channels': 2}, {'codec_type': 'audio', 'channels': 1}],
            }))

    def test_probe_fails_closed_when_ffprobe_unavailable_or_over_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake_m4a = root / 'meeting.m4a'
            fake_m4a.write_bytes(b'\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A ')
            with patch('mote_audio.subprocess.Popen', side_effect=FileNotFoundError('ffprobe missing')):
                with self.assertRaises(RuntimeError):
                    probe_mote_dual_track(fake_m4a)
            # Oversized ffprobe output must be killed & rejected rather than buffered unboundedly.
            r_fd, w_fd = os.pipe()
            os.write(w_fd, b'x' * 65536)
            class HugeProc:
                def __init__(self):
                    self.stdout = os.fdopen(r_fd, 'rb', buffering=0)
                    self.killed = False
                def kill(self):
                    self.killed = True
                def wait(self, timeout=None):
                    return -9
            proc = HugeProc()
            try:
                with patch('mote_audio.MAX_PROBE_BYTES', 1024), patch('mote_audio.subprocess.Popen', return_value=proc):
                    with self.assertRaises(OverflowError):
                        probe_mote_dual_track(fake_m4a)
                self.assertTrue(proc.killed)
            finally:
                os.close(w_fd)


if __name__ == '__main__':
    unittest.main()
