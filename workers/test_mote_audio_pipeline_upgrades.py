"""Generated-fixture tests for audio preflight, zero-duration tokens, Cosine AHC,
hotword sanitization, verified model receipt caching, and opt-in keep-warm worker.
"""
import copy
import math
import struct
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import mote_asr_contract as contract
import mote_audio
import mote_diarization
import mote_funasr as engine
import mote_qwen_asr as qwen_asr
from test_mote_funasr import GeneratedRuntime, diarize_request, generated_engine


def _pcm_tone(frames, amplitude):
    return b''.join(
        struct.pack('<h', int(round(amplitude * math.sin(2.0 * math.pi * 440.0 * i / 16000.0))))
        for i in range(frames)
    )


class AudioPreflightAndGainTests(unittest.TestCase):
    def test_preflight_distinguishes_silence_low_volume_and_normal(self):
        silent = _pcm_tone(16000, 10)  # ~ -70 dB
        low = _pcm_tone(16000, 1000)   # ~ -30 dB
        normal = _pcm_tone(16000, 16000)  # ~ -6 dB

        s_info = mote_audio.inspect_audio_preflight(silent)
        self.assertEqual(s_info['classification'], 'digital_silence')
        self.assertLess(s_info['peakDb'], -50.0)
        self.assertEqual(s_info['recommendedGainDb'], 0.0)

        l_info = mote_audio.inspect_audio_preflight(low)
        self.assertEqual(l_info['classification'], 'low_volume_speech')
        self.assertGreater(l_info['recommendedGainDb'], 20.0)

        n_info = mote_audio.inspect_audio_preflight(normal)
        self.assertEqual(n_info['classification'], 'normal_speech')
        self.assertEqual(n_info['recommendedGainDb'], 0.0)

    def test_conditional_linear_gain_boosts_low_volume_without_clipping(self):
        low = _pcm_tone(8000, 1000)
        boosted, info = mote_audio.apply_conditional_linear_gain(low)
        self.assertGreater(info['appliedGainDb'], 15.0)
        after = mote_audio.inspect_audio_preflight(boosted)
        self.assertEqual(after['classification'], 'normal_speech')
        self.assertGreaterEqual(after['peakDb'], -7.0)
        self.assertLessEqual(after['peakDb'], 0.0)

        # Normal speech is untouched
        normal = _pcm_tone(4000, 16000)
        same, n_info = mote_audio.apply_conditional_linear_gain(normal)
        self.assertEqual(same, normal)
        self.assertEqual(n_info['appliedGainDb'], 0.0)


class QwenHotwordTests(unittest.TestCase):
    def test_hotwords_are_deduped_capped_at_30_and_passed_to_generate(self):
        captured = {}

        class FakeModel:
            def generate(self, samples, **kwargs):
                captured.update(kwargs)
                return SimpleNamespace(text='synthetic', generation_tokens=4, language='Chinese')

        raw_hotwords = [f'Term{i}' for i in range(45)] + ['term0', '  ', 'a, b\nc']
        output, limit = qwen_asr.generate(FakeModel(), [0.0] * 16000, hotwords=raw_hotwords)
        self.assertEqual(output.text, 'synthetic')
        self.assertGreaterEqual(limit, 256)
        terms = [t.strip() for t in captured['hotwords'].split(',')]
        self.assertEqual(len(terms), 30)
        self.assertEqual(terms[0], 'Term0')
        self.assertEqual(terms[-1], 'Term29')


class DiarizationAndZeroDurationTests(unittest.TestCase):
    def test_zero_duration_forced_tokens_keep_enclosing_speaker(self):
        cp = {
            'sentences': [
                {'text': '甲', 'startMs': 100, 'endMs': 100, 'precision': 'forced'},
                {'text': '乙', 'startMs': 1000, 'endMs': 1000, 'precision': 'forced'},
                {'text': '丙', 'startMs': 1500, 'endMs': 1500, 'precision': 'forced'},
                {'text': '丁', 'startMs': 2500, 'endMs': 2500, 'precision': 'forced'},
            ]
        }
        rows = [
            {'startMs': 0, 'endMs': 1000, 'speaker': 0},
            {'startMs': 1200, 'endMs': 2000, 'speaker': 1},
        ]
        assigned = engine.assign_sentences(cp, rows)
        self.assertEqual([row['spk'] for row in assigned], [0, 0, 1, None])
        evidence = contract.acoustic_evidence(rows)
        for row, sent in zip(assigned, cp['sentences']):
            if row['spk'] is not None:
                self.assertTrue(evidence(row['spk'], sent))

    def test_cosine_ahc_separates_short_two_speaker_calls_under_20_windows(self):
        # 8 windows total (<20 where FunASR ClusterBackend collapsed to 1 speaker)
        spk_a = [1.0, 0.0, 0.0, 0.0] * 48
        spk_b = [0.0, 1.0, 0.0, 0.0] * 48
        embeddings = [spk_a, spk_b, spk_a, spk_b, spk_a, spk_b, spk_a, spk_b]
        labels = mote_diarization.cluster_embeddings_cosine_ahc(embeddings, dist_threshold=0.70, max_spks=8)
        self.assertEqual(len(set(labels)), 2)
        self.assertEqual(labels[0], labels[2])
        self.assertEqual(labels[1], labels[3])
        self.assertNotEqual(labels[0], labels[1])

    def test_cosine_ahc_handles_large_window_counts_without_hanging(self):
        # 1800 windows (~22.5 min) exercises strided prototype path quickly
        spk_a = [1.0, 0.0] * 32
        spk_b = [0.0, 1.0] * 32
        embeddings = [spk_a if i % 2 == 0 else spk_b for i in range(1800)]
        labels = mote_diarization.cluster_embeddings_cosine_ahc(embeddings, dist_threshold=0.70, max_spks=8)
        self.assertEqual(len(labels), 1800)
        self.assertEqual(len(set(labels)), 2)

    def test_merge_vad_regions_caps_conversational_windows_at_28s(self):
        regions = [[0, 5000], [5500, 12000], [12800, 26000], [26500, 35000]]
        merged = mote_diarization.merge_vad_regions(regions, max_segment_ms=28000, max_gap_ms=1200)
        self.assertEqual(merged, [[0.0, 26000.0], [26500.0, 35000.0]])

    def test_cluster_embeddings_exported_and_validated_in_diarization_contract(self):
        class VectorRuntime(GeneratedRuntime):
            def embedding(self, _result):
                idx = len([c for c in self.calls if c[0] == 'generate' and c[1] == 'speaker'])
                vec = [1.0, 0.0] * 96 if idx % 2 == 1 else [0.0, 1.0] * 96
                return [vec]

        with generated_engine(16000 * 4) as f:
            rec = f.run(VectorRuntime([[0, 1500], [2000, 3500]], ['hello', 'world'], ['hello.', 'world.']))
            req = diarize_request(f.request, rec, {'mode': 'unknown'})
            res = contract.parse_response(f.run(VectorRuntime([], [], [], [0, 1]), req), req)
            embs = res['diarization'].get('embeddings')
            self.assertIsNotNone(embs)
            self.assertEqual(len(embs), 2)
            self.assertEqual(len(embs[0]['vector']), 192)
            # L2 norm should be ~1.0
            norm = math.sqrt(sum(v * v for v in embs[0]['vector']))
            self.assertAlmostEqual(norm, 1.0, places=3)

    def test_preflight_digital_silence_skips_vad_and_asr(self):
        class PreflightRuntime(GeneratedRuntime):
            preflight_enabled = True

        with generated_engine(16000) as f:
            # Replace audio with pure digital silence
            silent_wav = Path(f.original)
            import wave
            with wave.open(str(silent_wav), 'wb') as writer:
                writer.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                writer.writeframes(b'\0\0' * 16000)
            req = copy.deepcopy(f.request)
            req['audioSha256'] = mote_audio.file_sha256(silent_wav)
            runtime = PreflightRuntime([[0, 1000]], ['should not run'], ['should not run'])
            raw = f.run(runtime, req)
            parsed = contract.parse_response(raw, req)
            cp = contract.read_checkpoint(parsed['checkpoint'], req)
            self.assertEqual(cp['text'], '')
            self.assertEqual(cp['audioQuality']['classification'], 'digital_silence')
            self.assertEqual(runtime.calls, [])

    def test_verified_model_receipt_skips_redundant_sha256_and_detects_tampering(self):
        with generated_engine() as f:
            sig = engine._stat_signature(f.models, qwen=False)
            models = engine.verify_models(f.models, qwen=False)
            receipt = {'signature': sig, 'models': models}
            with patch.object(engine, 'file_sha256', side_effect=AssertionError('should not re-hash')):
                fast = engine.verify_models(f.models, qwen=False, verified_receipt=receipt)
            self.assertEqual(fast, models)

            # Mutate file contents -> stat changes -> falls back to SHA-256 and raises model_missing
            asset = f.models / 'speaker' / 'generated.bin'
            asset.write_bytes(b'z' * (asset.stat().st_size + 1))
            with self.assertRaisesRegex(engine.EngineError, 'model_missing'):
                engine.verify_models(f.models, qwen=False, verified_receipt=receipt)

    def test_warm_worker_is_reaped_when_model_signature_changes(self):
        import importlib.util
        server_path = Path(__file__).resolve().parent / 'transcription-server.py'
        spec = importlib.util.spec_from_file_location('transcription_server_mod', server_path)
        transcription_server_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(transcription_server_mod)
        with generated_engine() as f:
            sig1, err = transcription_server_mod._signature(f.models, qwen=False)
            self.assertIsNone(err)
            reaped = []

            class FakeWarmChild:
                def __init__(self):
                    self.worker = type('Proc', (), {'is_alive': lambda _s: True})()

                def close(self):
                    reaped.append(self)

            worker = transcription_server_mod.AudioWorker(
                {'model_root': f.models, 'backend': 'cpu', 'threads': 1, 'timeout': 30,
                 'load_timeout': 10, 'max_audio_ms': 60000, 'keep_warm': True},
                None,
            )
            fake_warm = FakeWarmChild()
            worker.signature = sig1
            worker.identity = {'mock': True}
            worker.warm_child = fake_warm
            worker.warm_signature = sig1
            worker.children.add(fake_warm)

            # Mutate a model file on disk -> signature changes -> health() reaps stale warm child
            asset = f.models / 'speaker' / 'generated.bin'
            asset.write_bytes(b'x' * (asset.stat().st_size + 7))
            with patch.object(transcription_server_mod.shutil, 'which', return_value='/usr/bin/ffmpeg'):
                health = worker.health(prepare=False)
            self.assertFalse(health['asr'])
            self.assertIsNone(worker.warm_child)
            self.assertIsNone(worker.warm_signature)
            self.assertEqual(reaped, [fake_warm])


if __name__ == '__main__':
    unittest.main()
