"""Pinned, offline FunASR engine for one recording in one disposable child.

ASR-02 calls run_audio with the current domain request, original file, and the
installed `dialogue` directory. It persists the recognize response before calling
again with operation=diarize. Errors carry domain codes; only the worker may
claim termination after reaping its child. No HTTP server, cache or process pool.

`python3 workers/mote_funasr.py --manifest` exports CORE-01's exact asset input.
ModelScope metadata supplies sizes/SHA256; no weights are fetched by this module.
"""
from contextlib import contextmanager
import copy
import gc
import hashlib
import importlib.metadata
import math
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlencode
import wave

import mote_asr_contract as contract
import mote_diarization as diarization_algo
import mote_qwen_asr as qwen_asr
from mote_audio import (apply_conditional_linear_gain, file_sha256, frame_interval,
                        inspect_audio_preflight, normalize, offline_process,
                        read_pcm, speaker_previews)

# Full, untrimmed PCM; independent VAD regions are never concatenated. Nano's
# CTC timings are actual SDK observations, never interpolated words. Missing
# or incomplete token coverage retains truthful VAD precision. CT-Punc is local.
SETTINGS = {'sampleRate': 16000, 'maxSegmentMs': 30000, 'segmentBufferMs': 100, 'vadFrameMs': 10,
            'maxNewTokens': 512, 'batchSize': 1,
            'mergeVad': False, 'llmDtype': 'fp32', 'hotwords': False,
            'punctuation': 'per-vad', 'speakerWindowFrames': 24000,
            'speakerShiftFrames': 12000, 'speakerSmoothing': False,
            'textTiming': 'observed-ctc-or-vad', 'ctcFrameMs': 60}
SETTINGS_FINGERPRINT = hashlib.sha256(contract.serialize(SETTINGS).encode()).hexdigest()
# Recovery only retries a decoder that could not produce a complete result.
# Model parameters and successful checkpoints stay unchanged. Smaller inputs
# remain on the same original PCM/VAD basis; at most 15 calls per initial region.
DECODER_RECOVERY_MAX_DEPTH = 3
DECODER_RECOVERY_MIN_FRAMES = 16000

# One checked-in asset authority, shared with Central's installer and identity
# builder. Every installed model file is verified.
BUNDLE = contract.loads(Path(__file__).with_name('funasr-models.json').read_bytes())
QWEN_BUNDLE = contract.loads(Path(__file__).with_name('qwen-asr-models.json').read_bytes())


class EngineError(RuntimeError):
    def __init__(self, code):
        if code not in contract.FAILURES:
            raise ValueError('Unknown engine failure')
        super().__init__(code)
        self.code = code


class DecoderOutputLimit(EngineError):
    """Only a decoder cap may request PCM refinement, not other output limits."""
    def __init__(self):
        super().__init__('output_limit')


def component_manifest(role, qwen=False):
    ids = contract.QWEN_MODEL_IDS if qwen else contract.MODEL_IDS
    data = copy.deepcopy(QWEN_BUNDLE[role] if qwen and role in QWEN_BUNDLE else BUNDLE[role])
    if data.pop('id', ids[role]) != ids[role]:
        raise EngineError('model_missing')
    # Download locations are transport metadata, not model content identity.
    data['files'] = [{key: item[key] for key in ('name', 'size', 'sha256')} for item in data['files']]
    return {'id': ids[role], **data}


def asset_manifest(qwen=False):
    """Handoff values, not a second installer or storage format."""
    components = {}
    for role in contract.QWEN_MODEL_IDS if qwen else contract.MODEL_IDS:
        manifest = component_manifest(role, qwen)
        manifest['manifestSha256'] = hashlib.sha256(contract.serialize(manifest).encode()).hexdigest()
        manifest['directory'] = 'dialogue/' + role
        mlx = qwen and role in QWEN_BUNDLE
        sources = {item['name']: item for item in (QWEN_BUNDLE if mlx else BUNDLE)[role]['files']}
        for item in manifest['files']:
            item['url'] = sources[item['name']].get('url') or (
                f"https://huggingface.co/{manifest['id']}/resolve/{manifest['revision']}/{item['name']}" if mlx else
                'https://modelscope.cn/api/v1/models/' + manifest['id']
                + '/repo?' + urlencode({'Revision': manifest['revision'], 'FilePath': item['name']}))
        components[role] = manifest
    return components


_VERIFIED_MODELS = {}
_INLINE_HASH_LIMIT = 16 * 1024 * 1024


def _stat_signature(root, qwen=False):
    root = Path(root)
    signature = []
    for role in contract.QWEN_MODEL_IDS if qwen else contract.MODEL_IDS:
        manifest = component_manifest(role, qwen)
        for item in manifest['files']:
            path = root / role / item['name']
            try:
                info = path.stat()
                if not path.is_file() or info.st_size != item['size']:
                    raise EngineError('model_missing')
            except OSError as error:
                raise EngineError('model_missing') from error
            signature.append((str(path), info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino))
    return tuple(signature)


def verify_models(dialogue_directory, qwen=False, verified_receipt=None):
    """Verify required model files exist with matching sizes (allowing symlinks; hashing only small files or uncached entries).

    When a parent worker supplies a startup-verified receipt whose per-file stat tuple
    matches identically, skip re-hashing while still failing closed on any change.
    """
    root = Path(dialogue_directory)
    if isinstance(verified_receipt, dict) and verified_receipt.get('signature') and verified_receipt.get('models'):
        try:
            if _stat_signature(root, qwen) == tuple(verified_receipt['signature']):
                return copy.deepcopy(verified_receipt['models'])
        except EngineError:
            pass
    models = {}
    sig_parts = []
    for role in contract.QWEN_MODEL_IDS if qwen else contract.MODEL_IDS:
        manifest = component_manifest(role, qwen)
        for item in manifest['files']:
            path = root / role / item['name']
            try:
                info = path.stat()
                if not path.is_file() or info.st_size != item['size']:
                    raise EngineError('model_missing')
                sig_parts.append((str(path), info.st_size, info.st_mtime_ns))
            except OSError as error:
                raise EngineError('model_missing') from error
        models[role] = {'id': manifest['id'], 'revision': manifest['revision'],
                        'manifestSha256': hashlib.sha256(contract.serialize(manifest).encode()).hexdigest()}
    cache_key = (str(root), bool(qwen), tuple(sig_parts))
    if cache_key in _VERIFIED_MODELS:
        return copy.deepcopy(_VERIFIED_MODELS[cache_key])
    for role in contract.QWEN_MODEL_IDS if qwen else contract.MODEL_IDS:
        manifest = component_manifest(role, qwen)
        for item in manifest['files']:
            if item['size'] > _INLINE_HASH_LIMIT:
                continue
            path = root / role / item['name']
            try:
                if file_sha256(path) != item['sha256']:
                    raise EngineError('model_missing')
            except OSError as error:
                raise EngineError('model_missing') from error
    _VERIFIED_MODELS[cache_key] = copy.deepcopy(models)
    return models


def inspect_dependencies(qwen=False):
    """Verify required runtime packages are installed and record their actual versions."""
    names = ('funasr', 'torch', 'torchaudio', 'transformers', 'numpy', 'scipy',
             'scikit-learn', 'librosa', 'soundfile', 'numba', 'llvmlite',
             'modelscope', 'umap-learn', 'einops', 'tokenizers', 'tiktoken',
             'huggingface-hub', 'omegaconf', 'hydra-core', 'threadpoolctl')
    if qwen:
        names += ('mlx', 'mlx-metal', 'mlx-audio')
    try:
        versions = {name.replace('-', '_'): importlib.metadata.version(name) for name in names}
    except (importlib.metadata.PackageNotFoundError, OSError) as error:
        raise EngineError('component_missing') from error
    if versions['funasr'] != contract.SDK_VERSION:
        raise EngineError('component_missing')
    return versions


class SdkRuntime:
    """Lazy local components; backend selection is explicit and never falls back."""
    def __init__(self, backend, threads, *, keep_warm=False):
        offline_process()
        if sys.version_info < (3, 11):
            raise EngineError('component_missing')
        for name in ('OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS', 'NUMBA_NUM_THREADS'):
            os.environ[name] = str(threads)
        self.qwen = backend == 'mps'
        self.keep_warm = bool(keep_warm)
        self.preflight_enabled = True
        self.use_cosine_ahc = True
        self._warm_components = {}
        self.settings_fingerprint = hashlib.sha256(contract.serialize({
            'vadMs': SETTINGS['maxSegmentMs'], 'vadFrameMs': SETTINGS['vadFrameMs'], 'segmentBufferMs': SETTINGS['segmentBufferMs'],
            'speakerWindowFrames': SETTINGS['speakerWindowFrames'], 'speakerShiftFrames': SETTINGS['speakerShiftFrames'],
            'qwen': qwen_asr.SETTINGS, 'decoderRecoveryDepth': DECODER_RECOVERY_MAX_DEPTH,
            'decoderRecoveryMinFrames': DECODER_RECOVERY_MIN_FRAMES,
        }).encode()).hexdigest() if self.qwen else SETTINGS_FINGERPRINT
        self.versions = inspect_dependencies(self.qwen)
        try:
            import numpy as np
            import torch
            from funasr import AutoModel
            from funasr.register import tables
        except (ImportError, OSError) as error:
            raise EngineError('component_missing') from error
        required = ('FsmnVADStreaming', 'CAMPPlus') if self.qwen else ('FunASRNano', 'FsmnVADStreaming', 'CAMPPlus', 'CTTransformer')
        if any(tables.model_classes.get(name) is None for name in required):
            raise EngineError('component_missing')
        self.np, self.torch, self.auto_model = np, torch, AutoModel
        self.backend, self.threads = backend, threads
        self.active = None
        self.model_load_ms = self.model_release_ms = 0
        if backend not in ('cpu', 'mps') or backend == 'mps' and not torch.backends.mps.is_available():
            raise EngineError('worker_not_ready')
        torch.set_num_threads(threads)
        if self.qwen:
            try:
                import mlx.core as mx
                from mlx_audio.stt.utils import load_model
            except (ImportError, OSError) as error:
                raise EngineError('component_missing') from error
            if not mx.metal.is_available():
                raise EngineError('worker_not_ready')
            self.mx, self.load_mlx = mx, load_model

    @contextmanager
    def mlx_component(self, directory):
        model = None
        start = time.monotonic()
        try:
            model = self.load_mlx(Path(directory).resolve(), strict=True)
            self.mx.synchronize()
            self.model_load_ms += (time.monotonic() - start) * 1000
            yield model
        finally:
            start = time.monotonic()
            del model
            self.mx.synchronize()
            self.mx.clear_cache()
            self.model_release_ms += (time.monotonic() - start) * 1000

    @contextmanager
    def component(self, role, directory):
        resolved_dir = str(Path(directory).resolve())
        warm_cache = getattr(self, '_warm_components', None)
        keep_warm = bool(getattr(self, 'keep_warm', False)) and warm_cache is not None
        if self.qwen and role in ('asr', 'aligner'):
            if keep_warm:
                key = (role, resolved_dir)
                if key not in warm_cache:
                    start = time.monotonic()
                    model = self.load_mlx(Path(resolved_dir), strict=True)
                    self.mx.synchronize()
                    self.model_load_ms += (time.monotonic() - start) * 1000
                    warm_cache[key] = model
                yield warm_cache[key]
                return
            with self.mlx_component(directory) as model:
                try:
                    yield model
                finally:
                    del model
            return
        if keep_warm and role != 'asr':
            key = (role, resolved_dir)
            if key not in warm_cache:
                options = {'model': resolved_dir, 'device': self.backend,
                           'ncpu': self.threads, 'batch_size': 1, 'disable_update': True,
                           'disable_pbar': True, 'trust_remote_code': False}
                if role == 'vad':
                    options['max_single_segment_time'] = SETTINGS['maxSegmentMs']
                start = time.monotonic()
                loaded = self.auto_model(**options)
                self.model_load_ms = getattr(self, 'model_load_ms', 0) + (time.monotonic() - start) * 1000
                if loaded.kwargs['device'] != self.backend:
                    raise EngineError('worker_not_ready')
                warm_cache[key] = loaded
            yield warm_cache[key]
            return
        options = {'model': resolved_dir, 'device': self.backend,
                   'ncpu': self.threads, 'batch_size': 1, 'disable_update': True,
                   'disable_pbar': True, 'trust_remote_code': False}
        if role == 'asr':
            options['llm_conf'] = {'llm_dtype': SETTINGS['llmDtype']}
            options['max_length'] = SETTINGS['maxNewTokens']
        if role == 'vad':
            # AutoModel treats a top-level model_conf as "config already loaded";
            # supplying it here would skip config.yaml and leave `model` as a path.
            # This model kwarg overrides the installed config during normal loading.
            options['max_single_segment_time'] = SETTINGS['maxSegmentMs']
        llm = original_generate = None
        try:
            start = time.monotonic()
            try:
                self.active = self.auto_model(**options)
            finally:
                self.model_load_ms = getattr(self, 'model_load_ms', 0) + (time.monotonic()-start)*1000
            if self.active.kwargs['device'] != self.backend:
                raise EngineError('worker_not_ready')
            if role == 'asr':
                llm = self.active.model.llm
                original_generate = llm.generate
                def bounded_generate(*args, **kwargs):
                    tokens = original_generate(*args, **kwargs)
                    validate_generation(tokens.tolist(), kwargs['max_new_tokens'], llm.generation_config.eos_token_id)
                    return tokens
                llm.generate = bounded_generate
            yield self.active
        finally:
            if llm is not None and original_generate is not None:
                llm.generate = original_generate
                llm = original_generate = None
            start = time.monotonic()
            try:
                self.release()
            finally:
                self.model_release_ms = getattr(self, 'model_release_ms', 0) + (time.monotonic()-start)*1000

    def release(self):
        if self.active is not None:
            # Drop all AutoModel tensor owners even while the caller's local
            # variable still references its wrapper. Process exit is the final
            # resource boundary, supervised by ASR-02.
            for name in ('model', 'vad_model', 'punc_model', 'spk_model', 'cb_model'):
                if hasattr(self.active, name):
                    setattr(self.active, name, None)
            self.active = None
        gc.collect()
        if self.backend == 'mps':
            try:
                self.torch.mps.synchronize()
            finally:
                self.torch.mps.empty_cache()

    def waveform(self, pcm):
        # Nano's chat adapter accepts Tensor audio, not NumPy arrays. FSMN and
        # CAMPPlus's common SDK loader accepts the same CPU float32 tensor.
        samples = self.np.frombuffer(pcm, dtype='<i2').astype(self.np.float32) / 32768
        return self.torch.from_numpy(samples)

    def cluster(self, embeddings, plan):
        if getattr(self, 'use_cosine_ahc', False):
            init = plan.get('init') or {}
            call = plan.get('call') or {}
            cls_name = plan.get('class')
            if cls_name == 'empty' or not embeddings:
                return []
            exact_spks = call.get('oracle_num') or call.get('num_clusters')
            min_spks = int(init.get('min_num_spks', 1))
            max_spks = int(init.get('max_num_spks', diarization_algo.DEFAULT_UNKNOWN_MAX_SPKS))
            if cls_name == 'ClusterBackend':
                max_spks = min(max_spks, diarization_algo.DEFAULT_UNKNOWN_MAX_SPKS)
            return diarization_algo.cluster_embeddings_cosine_ahc(
                embeddings,
                dist_threshold=diarization_algo.DEFAULT_AHC_DIST_THRESHOLD,
                min_spks=min_spks,
                max_spks=max_spks,
                exact_spks=int(exact_spks) if exact_spks is not None else None,
            )
        from funasr.models.campplus import cluster_backend
        array = self.np.concatenate(embeddings, axis=0)
        cls = getattr(cluster_backend, plan['class'])
        return cls(**plan['init'])(array, **plan['call']).tolist()

    def embedding(self, result):
        embedding = result['spk_embedding'].detach().cpu().numpy()
        if embedding.shape != (1, 192) or not self.np.isfinite(embedding).all():
            raise EngineError('inference_failed')
        return embedding

    def close(self):
        warm_cache = getattr(self, '_warm_components', None)
        if warm_cache:
            for item in warm_cache.values():
                for name in ('model', 'vad_model', 'punc_model', 'spk_model', 'cb_model'):
                    if hasattr(item, name):
                        setattr(item, name, None)
            warm_cache.clear()
            if getattr(self, 'mx', None) is not None:
                try:
                    self.mx.synchronize()
                finally:
                    self.mx.clear_cache()
        self.release()


def one_result(value):
    if type(value) is not list or len(value) != 1 or type(value[0]) is not dict:
        raise EngineError('inference_failed')
    return value[0]


def validate_generation(sequences, limit, eos):
    """A capped decoder without EOS is partial, even if it produced some text."""
    eos = eos if isinstance(eos, (list, tuple)) else [eos]
    if not sequences or any(not row for row in sequences):
        raise EngineError('inference_failed')
    if any(len(row) >= limit and row[-1] not in eos for row in sequences):
        raise DecoderOutputLimit()


def model_text(value, byte_limit, units=None):
    if type(value) is not str:
        raise EngineError('inference_failed')
    if len(value.encode('utf-8')) > byte_limit or units is not None and len(value.encode('utf-16-le'))//2 > units:
        raise EngineError('output_limit')


def check_cancelled(cancelled):
    if cancelled():
        raise EngineError('cancelled')


def recognition_regions(value, frames):
    """Map SDK frame precision to PCM, then bound model inputs without clipping.

    FSMN ends a segment after its duration threshold, in 10 ms frames. Keep a
    small decoder buffer for ordinary rounding; partition longer valid speech
    instead of rejecting the recording. A final padded VAD frame has no audio
    beyond the original PCM. Incomplete markers and invalid timelines still fail.
    """
    duration, previous_end, regions = frames/16, 0, []
    target = SETTINGS['maxSegmentMs']*16
    for region in value:
        if type(region) not in (tuple, list) or len(region) != 2:
            raise EngineError('inference_failed')
        if any(type(v) not in (int, float) or not math.isfinite(v) for v in region):
            raise EngineError('inference_failed')
        # Subsample floating-point jitter cannot describe a different PCM frame.
        start, end = (round(v*16)/16 for v in region)
        if start < previous_end and previous_end-start <= 1/16:
            start = previous_end
        if duration < end <= duration + SETTINGS['vadFrameMs']:
            end = duration
        first, last = frame_interval(start, end, frames)
        if start < previous_end:
            raise EngineError('inference_failed')
        if end-start <= SETTINGS['maxSegmentMs'] + SETTINGS['segmentBufferMs']:
            regions.append([start, end])
        else:
            regions.extend([offset/16, min(last, offset+target)/16] for offset in range(first, last, target))
        if len(regions) > contract.LIMITS['vad']:
            raise EngineError('output_limit')
        previous_end = end
    return regions


def recognize_intervals(pcm, intervals, decode, cancelled):
    """Retry only capped intervals, preserving completed siblings verbatim.

    Binary subdivision uses integer sample boundaries, without overlap, gaps or
    discarded tails. A pending child never turns into a complete checkpoint.
    The worker still owns the overall deadline and child termination boundary.
    """
    pending = [(first, last, 0) for first, last in reversed(intervals)]
    region_count = len(intervals)
    while pending:
        first, last, depth = pending.pop()
        check_cancelled(cancelled)
        try:
            result = decode(pcm[first*2:last*2])
        except DecoderOutputLimit:
            check_cancelled(cancelled)
            middle = (first+last)//2
            if (depth >= DECODER_RECOVERY_MAX_DEPTH or middle-first < DECODER_RECOVERY_MIN_FRAMES
                    or region_count >= contract.LIMITS['vad']):
                raise
            region_count += 1
            pending.extend(((middle, last, depth+1), (first, middle, depth+1)))
            # Leave the except block before decoding again, releasing the failed
            # generation's traceback/tensors rather than retaining a model tree.
            continue
        check_cancelled(cancelled)
        model_text(result.get('text'), contract.LIMITS['textBytes'])
        yield first, last, result


def ctc_sentences(chunk, punctuated, first, last):
    """Keep complete SDK CTC token spans on the original PCM timeline.

    Nano reports seconds on its 60 ms CTC grid. Intersect padded final frames
    with real PCM; do not apportion a token's time among its characters. Only
    structural CT-Punc punctuation/whitespace attaches to an observed token.
    A partial/undecodable alignment keeps the entire region at VAD precision.
    """
    timestamps = chunk.get('timestamps')
    if timestamps is None:
        return None
    if type(timestamps) is not list or len(timestamps) > contract.LIMITS['sentences']:
        raise EngineError('inference_failed')
    if not timestamps:
        return None
    markup = frozenset('。！？，、；：.,!?;:')
    def spoken(char):
        return char not in markup and not char.isspace()
    observations, characters, previous = [], [], 0
    for index, token in enumerate(timestamps):
        if type(token) is not dict or type(token.get('token')) is not str:
            raise EngineError('inference_failed')
        start, end = token.get('start_time'), token.get('end_time')
        if (any(type(value) not in (int, float) or not math.isfinite(value) for value in (start, end))
                or not 0 <= previous <= start <= end <= (last-first)/16000 + SETTINGS['ctcFrameMs']/1000):
            raise EngineError('inference_failed')
        previous = start
        observations.append({'startMs': (first+min(last-first, round(start*16000)))/16,
                             'endMs': (first+min(last-first, round(end*16000)))/16, 'text': token['token']})
        characters.extend((char, index) for char in token['token'] if spoken(char))
    observed = ''.join(char for char, _index in characters)
    if (not observed or ''.join(token['text'] for token in observations) != chunk['text']
            or observed != ''.join(char for char in punctuated if spoken(char))):
        return None
    sentences, prefix, position, current = [], '', 0, None
    for char in punctuated:
        if not spoken(char):
            if sentences:
                sentences[-1]['text'] += char
            else:
                prefix += char
            continue
        _observed, index = characters[position]
        position += 1
        if current != index:
            sentences.append({**observations[index], 'text': prefix+char, 'precision': 'ctc'})
            prefix, current = '', index
        else:
            sentences[-1]['text'] += char
    return ([{'start': row['startMs'], 'end': row['endMs'], 'text': row['text'], 'precision': row['precision']}
             for row in sentences], observations)


def recognize_pcm(request, source, identity, pcm, root, runtime, cancelled):
    frames = len(pcm) // 2
    preflight_enabled = bool(getattr(runtime, 'preflight_enabled', False))
    preflight = inspect_audio_preflight(pcm) if preflight_enabled else None
    if frames == 0:
        quality = ({'classification': 'digital_silence', 'peakDb': -120.0, 'rmsDb': -120.0,
                    'appliedGainDb': 0.0, 'speechRatio': 0.0} if preflight_enabled else None)
        return contract.recognize_to_checkpoint(request, source, identity, {'value': []}, {'text': ''}, [], 'vad', audio_quality=quality)
    if preflight_enabled and preflight['classification'] == 'digital_silence':
        quality = {'classification': 'digital_silence', 'peakDb': preflight['peakDb'],
                   'rmsDb': preflight['rmsDb'], 'appliedGainDb': 0.0, 'speechRatio': 0.0}
        return contract.recognize_to_checkpoint(request, source, identity, {'value': []}, {'text': ''}, [], 'vad', audio_quality=quality)
    infer_pcm = pcm
    if preflight_enabled:
        infer_pcm, preflight = apply_conditional_linear_gain(pcm, preflight)
    with runtime.component('vad', root / 'vad') as model:
        vad = one_result(model.generate(input=runtime.waveform(infer_pcm), cache={}, is_final=True,
                                        merge_vad=False, fs=16000))
    check_cancelled(cancelled)
    if type(vad.get('value')) is not list:
        raise EngineError('inference_failed')
    if len(vad['value']) > contract.LIMITS['vad']:
        raise EngineError('output_limit')
    regions = recognition_regions(vad['value'], frames)
    if preflight_enabled and regions:
        regions = diarization_algo.merge_vad_regions(regions, max_segment_ms=28000, max_gap_ms=1200)
    vad = {**vad, 'value': regions}
    intervals = [frame_interval(start, end, frames) for start, end in vad['value']]
    qwen = 'aligner' in identity['models']
    hotwords = request.get('hotwords')
    chunks, completed_regions = [], []
    if intervals:
        with runtime.component('asr', root / 'asr') as model:
            def decode(samples):
                if qwen:
                    output, limit = qwen_asr.generate(model, runtime.waveform(samples).numpy(), hotwords=hotwords)
                    if output.generation_tokens >= limit:
                        raise DecoderOutputLimit()
                    languages = [output.language] if isinstance(output.language, str) else output.language
                    return {'text': output.text, 'languages': languages or []}
                result = one_result(model.generate(input=runtime.waveform(samples), batch_size=1, fs=16000))
                return {'text': result.get('text'), **({'timestamps': copy.deepcopy(result['timestamps'])}
                                                      if 'timestamps' in result else {})}

            for first, last, chunk in recognize_intervals(infer_pcm, intervals, decode, cancelled):
                completed_regions.append([first/16, last/16])
                chunks.append(chunk)
            del model
    vad = {**vad, 'value': completed_regions}
    audio_quality = None
    if preflight_enabled and preflight is not None:
        voiced_ms = sum(max(0.0, end - start) for start, end in completed_regions)
        duration_ms = max(1.0, frames / 16.0)
        speech_ratio = round(min(1.0, voiced_ms / duration_ms), 4)
        has_text = any(chunk.get('text', '').strip() for chunk in chunks)
        classification = preflight['classification'] if has_text else 'no_valid_speech'
        audio_quality = {
            'classification': classification,
            'peakDb': preflight['peakDb'],
            'rmsDb': preflight['rmsDb'],
            'appliedGainDb': preflight.get('appliedGainDb', 0.0),
            'speechRatio': speech_ratio,
        }
    if qwen:
        return align_qwen(request, source, identity, infer_pcm, root, runtime, cancelled, vad, chunks, audio_quality=audio_quality)
    # Keep the Nano text verbatim in recognitionChunks. Punctuation is a local
    # model stage, not deduplication or correction. No forced token timestamps.
    sentences, punctuated = [], []
    if any(chunk['text'].strip() for chunk in chunks):
        with runtime.component('punctuation', root / 'punctuation') as model:
            for region, chunk in zip(vad['value'], chunks):
                check_cancelled(cancelled)
                if not chunk['text'].strip():
                    continue
                # Both AutoModel and its nested loader interpret leading URLs.
                # A list avoids file-list parsing; an unconditional newline
                # prevents URI parsing. CT-Punc's split_words uses str.split(),
                # so this transport prefix never becomes a model token.
                result = one_result(model.generate(input=['\n'+chunk['text']], batch_size=1))
                model_text(result.get('text'), 32000, 8000)
                if not result['text'].strip():
                    raise EngineError('inference_failed')
                punctuated.append(result['text'])
                first, last = frame_interval(region[0], region[1], frames)
                timed = ctc_sentences(chunk, result['text'], first, last)
                if timed is None:
                    sentences.append({'start': region[0], 'end': region[1], 'text': result['text'], 'precision': 'vad'})
                else:
                    rows, tokens = timed
                    chunk['tokens'] = tokens  # Matched final text/timestamps pair, converted exactly once.
                    sentences.extend(rows)
                if len(sentences) > contract.LIMITS['sentences']:
                    raise EngineError('output_limit')
    check_cancelled(cancelled)
    return contract.recognize_to_checkpoint(request, source, identity, vad,
        {'text': '\n'.join(punctuated), 'sentence_info': sentences}, chunks, 'vad', audio_quality=audio_quality)


def align_qwen(request, source, identity, pcm, root, runtime, cancelled, vad, chunks, audio_quality=None):
    sentences, recognized = [], []
    if any(chunk['text'].strip() for chunk in chunks):
        with runtime.component('aligner', root / 'aligner') as model:
            for (start, end), chunk in zip(vad['value'], chunks):
                check_cancelled(cancelled)
                text = chunk['text']
                if not text.strip():
                    continue
                first, last = frame_interval(start, end, len(pcm)//2)
                samples = runtime.waveform(pcm[first*2:last*2]).numpy()
                tokens = qwen_asr.align(model, samples, text, chunk['languages'], start, end)
                recognized.append(text)
                if tokens is None:
                    model_text(text, 32000, 8000)
                    sentences.append({'start': start, 'end': end, 'text': text, 'precision': 'vad'})
                else:
                    chunk['tokens'] = tokens
                    sentences.extend({'start': token['startMs'], 'end': token['endMs'],
                                      'text': token['text'], 'precision': 'forced'} for token in tokens)
                if len(sentences) > contract.LIMITS['sentences']:
                    raise EngineError('output_limit')
            del model
    check_cancelled(cancelled)
    return contract.recognize_to_checkpoint(request, source, identity, vad,
        {'text': '\n'.join(recognized), 'sentence_info': sentences}, chunks, 'vad', audio_quality=audio_quality)


def speaker_windows(vad, pcm):
    """Pinned sv_chunk geometry (1.5s/.75s), including its padded final window.

    Each tuple is (original start frame, original end frame, PCM16 bytes).
    Padding affects only model input, never the acoustic interval or next VAD.
    """
    windows = []
    for region in vad:
        first, last = frame_interval(region['startMs'], region['endMs'], len(pcm)//2)
        length, previous_end = last - first, 0
        for offset in range(0, length, SETTINGS['speakerShiftFrames']):
            end = min(offset + SETTINGS['speakerWindowFrames'], length)
            if end <= previous_end:
                break
            previous_end = end
            start = max(0, end - SETTINGS['speakerWindowFrames'])
            data = pcm[(first+start)*2:(first+end)*2]
            data += b'\0' * (SETTINGS['speakerWindowFrames']*2-len(data))
            windows.append((first+start, first+end, data))
            if len(windows) > contract.LIMITS['acousticSegments']:
                raise EngineError('output_limit')
    return windows


def acoustic_segments(windows, labels):
    """Official postprocess's temporal merge/midpoints, without label smoothing.

    SDK postprocess calls correct_labels (turning -1 noise into a person) and
    smooth (reassigning short interjections). Preserve the actual cluster IDs,
    noise and sub-10ms boundaries instead. This is geometry, not speaker inference.
    """
    if len(labels) != len(windows):
        raise EngineError('inference_failed')
    rows = []
    for (first, last, _pcm), label in zip(windows, labels):
        if label is not None:
            contract.number(label, -1, 99999, True)
            label = None if label == -1 else int(label)
        start, end = first/16, last/16
        if rows and rows[-1]['speaker'] == label and start <= rows[-1]['endMs']:
            rows[-1]['endMs'] = end
        else:
            rows.append({'startMs': start, 'endMs': end, 'speaker': label})
    for index in range(1, len(rows)):
        if rows[index]['startMs'] < rows[index-1]['endMs']:
            midpoint = (rows[index]['startMs'] + rows[index-1]['endMs']) / 2
            rows[index]['startMs'] = rows[index-1]['endMs'] = midpoint
    return rows


def assign_sentences(cp, rows):
    """Observed spans use total overlap; zero-duration tokens use point containment.

    ForcedAligner frequently emits point tokens (`startMs == endMs`). Point
    containment (`startMs <= t <= endMs`, preferring interior `t < endMs`) keeps
    them bound to their acoustic speaker instead of dropping them to unknown.
    """
    native = []
    for sentence in cp['sentences']:
        start_ms, end_ms = sentence['startMs'], sentence['endMs']
        if end_ms > start_ms:
            overlaps = {}
            for row in rows:
                duration = max(0, min(end_ms, row['endMs']) - max(start_ms, row['startMs']))
                if duration > 0:
                    label = row['speaker']
                    overlaps[label] = overlaps.get(label, 0) + duration
            label = max(overlaps, key=overlaps.get) if overlaps else None
            if sentence.get('precision') == 'vad' and len({speaker for speaker in overlaps if speaker is not None}) > 1:
                label = None  # Coarse mixed-speaker text has no observed finer attribution.
        else:
            t = start_ms
            interior = [row for row in rows if row['speaker'] is not None and row['startMs'] <= t < row['endMs']]
            if interior:
                label = max(interior, key=lambda r: r['endMs'] - r['startMs'])['speaker']
            else:
                boundary = [row for row in rows if row['speaker'] is not None and row['startMs'] <= t <= row['endMs']]
                label = max(boundary, key=lambda r: r['endMs'] - r['startMs'])['speaker'] if boundary else None
        native.append({'text': sentence['text'], 'start': start_ms, 'end': end_ms, 'spk': label})
    return native


def diarize_pcm(request, source, identity, pcm, root, runtime, normalized, cancelled):
    def cam(cp, options):
        windows = speaker_windows(cp['vad'], pcm)
        plan = contract.speaker_clustering_plan(options, len(windows))
        embeddings = []
        if windows:
            with runtime.component('speaker', root / 'speaker') as model:
                for _first, _last, data in windows:
                    check_cancelled(cancelled)
                    result = one_result(model.generate(input=runtime.waveform(data), batch_size=1, fs=16000))
                    embeddings.append(runtime.embedding(result))
            check_cancelled(cancelled)
            labels = runtime.cluster(embeddings, plan)
            check_cancelled(cancelled)
        else:
            labels = []
        rows = acoustic_segments(windows, labels)
        if options['mode'] != 'unknown':
            count = len({row['speaker'] for row in rows if row['speaker'] is not None})
            lower = options.get('count', options.get('min'))
            upper = options.get('count', options.get('max'))
            if not lower <= count <= upper:
                raise EngineError('constraint_unsatisfied')
        native = assign_sentences(cp, rows)
        # These intervals already use exact PCM milliseconds. The SDK seconds
        # adapter is only for native SDK seconds: a gratuitous round trip can
        # push a valid fractional final frame beyond the recording duration.
        numeric_embeddings = embeddings and not isinstance(embeddings[0], (str, bytes))
        cluster_embeddings = (diarization_algo.compute_cluster_embeddings(windows, labels, embeddings)
                              if numeric_embeddings else [])
        result = {'timeUnit': 'ms', 'speakers': options, 'assignments': [s['spk'] for s in native],
                  'segments': rows, 'samples': speaker_previews(normalized, rows)}
        if cluster_embeddings:
            result['embeddings'] = cluster_embeddings
        contract.validate_diarization(result, cp)
        return result
    return contract.diarize_from_checkpoint(request, source, identity, cam, cancelled)


def run_audio(request, original, dialogue_directory, *, backend, threads, timeout=600,
              cancelled=lambda: False, metrics=None, started_at=None, runtime_factory=SdkRuntime,
              verified_receipt=None, shared_runtime=None):
    """Return the frozen serializer's UTF-8 JSON; never return partial success.

    `started_at` is monotonic time taken by ASR-02 BEFORE spawning this child.
    The optional numeric-only metrics callback receives full cold request cost,
    normalization, asset verification, runtime load, inference and release cost.
    It belongs in diagnostics, outside the frozen wire payload. No timings here
    are a benchmark or a substitute for the later real-model platform acceptance.
    """
    begin = time.monotonic() if started_at is None else started_at
    timings, runtime, owns_runtime = {}, None, shared_runtime is None
    try:
        try:
            request = contract.parse_request(request)
        except (ValueError, UnicodeError, TypeError, KeyError) as error:
            raise EngineError('contract_mismatch') from error
        if type(threads) is not int or not 1 <= threads <= 32 or backend not in ('cpu', 'mps'):
            raise EngineError('worker_not_ready')
        try:
            if Path(original).stat().st_size > 512*1024*1024 or file_sha256(original) != request['audioSha256']:
                raise EngineError('invalid_input')
        except OSError as error:
            raise EngineError('invalid_input') from error
        check_cancelled(cancelled)
        with TemporaryDirectory(prefix='mote-funasr-') as temporary:
            normalized = Path(temporary) / 'normalized.wav'
            start = time.monotonic()
            try:
                normalize(original, normalized, request['maxAudioMs'], timeout)
                pcm = read_pcm(normalized)
            except FileNotFoundError as error:
                raise EngineError('component_missing') from error
            except subprocess.TimeoutExpired as error:
                raise EngineError('inference_timeout') from error
            except (ValueError, OverflowError, subprocess.CalledProcessError, wave.Error, EOFError) as error:
                raise EngineError('unsupported_input') from error
            source = {'audioSha256': request['audioSha256'], 'pcmSha256': hashlib.sha256(pcm).hexdigest(),
                      'sampleRate': 16000, 'sampleCount': len(pcm)//2, 'durationMs': len(pcm)/32,
                      'timeline': 'original'}
            if request['operation'] == 'diarize' and contract.read_checkpoint(request['checkpoint'])['source'] != source:
                raise EngineError('contract_mismatch')
            timings['normalizationMs'] = (time.monotonic()-start)*1000
            start = time.monotonic()
            qwen = backend == 'mps'
            if verified_receipt is not None:
                models = verify_models(dialogue_directory, qwen, verified_receipt=verified_receipt)
            else:
                models = verify_models(dialogue_directory, True) if qwen else verify_models(dialogue_directory)
            timings['assetVerificationMs'] = (time.monotonic()-start)*1000
            start = time.monotonic()
            runtime = shared_runtime if shared_runtime is not None else runtime_factory(backend, threads)
            identity = {'sdkVersion': contract.SDK_VERSION,
                        **copy.deepcopy(contract.PINS), 'settingsFingerprint': getattr(runtime, 'settings_fingerprint', SETTINGS_FINGERPRINT),
                        'models': models, 'dependencies': runtime.versions, 'backend': backend, 'threads': threads}
            contract.validate_identity(identity)
            if identity != request['identity']:
                raise EngineError('contract_mismatch')
            timings['runtimeLoadMs'] = (time.monotonic()-start)*1000
            check_cancelled(cancelled)
            start = time.monotonic()
            args = (request, source, identity, pcm, Path(dialogue_directory), runtime)
            if request['operation'] == 'recognize':
                response = recognize_pcm(*args, cancelled)
            else:
                response = diarize_pcm(*args, normalized, cancelled)
            # Use the actual consumer before returning, including identity and
            # exact saved checkpoint digest on a CAM-only retry.
            contract.parse_response(response, request)
            timings['modelLoadMs'] = getattr(runtime, 'model_load_ms', 0)
            timings['modelReleaseMs'] = getattr(runtime, 'model_release_ms', 0)
            timings['inferenceMs'] = max(0, (time.monotonic()-start)*1000
                                        - timings['modelLoadMs'] - timings['modelReleaseMs'])
            return response
    except EngineError:
        raise
    except OverflowError as error:
        raise EngineError('output_limit') from error
    except contract.ContractError as error:
        code = ('cancelled' if str(error).startswith('Cancelled') else
                'constraint_unsatisfied' if str(error) == 'constraint_unsatisfied' else 'inference_failed')
        raise EngineError(code) from error
    except Exception as error:
        raise EngineError('inference_failed') from error
    finally:
        start = time.monotonic()
        try:
            if runtime is not None and owns_runtime:
                runtime.close()
        finally:
            timings['releaseMs'] = (time.monotonic()-start)*1000
            timings['coldRequestMs'] = (time.monotonic()-begin)*1000
            if metrics is not None:
                metrics(timings)


if __name__ == '__main__':
    if sys.argv[1:] == ['--manifest']:
        print(contract.serialize(asset_manifest()))
    else:
        raise SystemExit('Import run_audio in the isolated audio child; --manifest exports asset metadata.')
