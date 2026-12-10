"""Improved offline diarization & VAD windowing primitives.

Provides:
- Conversational VAD merging (`merge_vad_regions`, <=28s windows) to prevent
  short-chunk hotword hallucination while staying strictly on the original
  millisecond timeline.
- Cosine Agglomerative Hierarchical Clustering (`cluster_embeddings_cosine_ahc`)
  replacing FunASR ClusterBackend's <20-window single-speaker collapse,
  oversplitting on 2-speaker phone calls, and O(N^2) UMAP/HDBSCAN hangs on
  long (>30 min) recordings.
- L2-normalized per-cluster speaker centroid computation
  (`compute_cluster_embeddings`) exported to Central's cross-call voiceprint
  service without running an extra neural forward pass.
- Optional Pyannote-Seg-3.0 ONNX segmentation via onnxruntime (no sherpa_onnx
  C++ dylib dependency), falling back cleanly when optional assets are absent.
"""
import math


DEFAULT_AHC_DIST_THRESHOLD = 0.70
DEFAULT_UNKNOWN_MAX_SPKS = 8
SINGLETON_MERGE_COS = 0.45
SUBSAMPLE_THRESHOLD = 1500
MAX_EXPORTED_EMBEDDINGS = 64


def merge_vad_regions(regions, *, max_segment_ms=28000, max_gap_ms=1200):
    """Merge adjacent VAD speech regions into conversational windows <= max_segment_ms.

    Never overlaps or reorders intervals; leaves already-long regions intact.
    """
    if not regions:
        return []
    merged = []
    for region in regions:
        start, end = float(region[0]), float(region[1])
        if end <= start:
            continue
        if (merged
                and start - merged[-1][1] <= max_gap_ms
                and end - merged[-1][0] <= max_segment_ms):
            merged[-1][1] = end
        else:
            merged.append([start, end])
    return merged


def _l2_normalize(rows):
    normalized = []
    for vec in rows:
        vals = [float(x) for x in vec]
        norm = math.sqrt(sum(v * v for v in vals))
        if norm <= 1e-12:
            normalized.append([0.0] * len(vals))
        else:
            normalized.append([v / norm for v in vals])
    return normalized


def _cosine_sim(a, b):
    return sum(x * y for x, y in zip(a, b))


def _ahc_pure_python(unit_vecs, *, dist_threshold, min_spks, max_spks, exact_spks):
    """Deterministic average-linkage cosine AHC without requiring scipy/numpy."""
    n = len(unit_vecs)
    if n == 0:
        return []
    if n == 1:
        return [0]
    clusters = [[i] for i in range(n)]
    # Precompute pairwise cosine distances in [0, 2]
    dist = [[0.0] * n for _ in range(n)]
    for i in range(n):
        vi = unit_vecs[i]
        for j in range(i + 1, n):
            d = 1.0 - max(-1.0, min(1.0, _cosine_sim(vi, unit_vecs[j])))
            dist[i][j] = dist[j][i] = d

    target_k = exact_spks if exact_spks is not None else min_spks
    while len(clusters) > max(1, target_k):
        best_d = float('inf')
        best_pair = (0, 1)
        m = len(clusters)
        for i in range(m):
            ci = clusters[i]
            for j in range(i + 1, m):
                cj = clusters[j]
                total = 0.0
                for a in ci:
                    da = dist[a]
                    for b in cj:
                        total += da[b]
                avg_d = total / (len(ci) * len(cj))
                if avg_d < best_d:
                    best_d = avg_d
                    best_pair = (i, j)
        must_merge = (exact_spks is not None and len(clusters) > exact_spks) or len(clusters) > max_spks
        if not must_merge and best_d > dist_threshold:
            break
        i, j = best_pair
        clusters[i] = clusters[i] + clusters[j]
        clusters.pop(j)

    labels = [0] * n
    # Stable label order by earliest appearance
    clusters.sort(key=lambda c: min(c))
    for label, members in enumerate(clusters):
        for idx in members:
            labels[idx] = label
    return labels


def _merge_singletons(unit_vecs, labels, *, min_spks, exact_spks):
    """Fold isolated 1-window outlier clusters into nearest prototype when similar."""
    if exact_spks is not None or len(labels) < 4:
        return labels
    counts = {}
    for lab in labels:
        counts[lab] = counts.get(lab, 0) + 1
    if len(counts) <= min_spks:
        return labels
    # Compute normalized centroids for multi-window clusters
    centroids = {}
    dim = len(unit_vecs[0])
    for lab, count in counts.items():
        if count < 2:
            continue
        acc = [0.0] * dim
        for idx, value in enumerate(labels):
            if value == lab:
                vec = unit_vecs[idx]
                for d in range(dim):
                    acc[d] += vec[d]
        norm = math.sqrt(sum(x * x for x in acc))
        if norm > 1e-12:
            centroids[lab] = [x / norm for x in acc]
    if not centroids:
        return labels
    updated = list(labels)
    for idx, lab in enumerate(labels):
        if counts.get(lab, 0) != 1:
            continue
        if len(set(updated)) <= min_spks:
            break
        best_lab = max(centroids, key=lambda c: _cosine_sim(unit_vecs[idx], centroids[c]))
        if _cosine_sim(unit_vecs[idx], centroids[best_lab]) >= SINGLETON_MERGE_COS:
            updated[idx] = best_lab
    # Reindex labels compactly in order of first appearance
    remap = {}
    compact = []
    for lab in updated:
        if lab not in remap:
            remap[lab] = len(remap)
        compact.append(remap[lab])
    return compact


def cluster_embeddings_cosine_ahc(
    embeddings,
    *,
    dist_threshold=DEFAULT_AHC_DIST_THRESHOLD,
    min_spks=1,
    max_spks=DEFAULT_UNKNOWN_MAX_SPKS,
    exact_spks=None,
):
    """Cluster speaker embeddings via cosine AHC with bounded latency for long audio.

    Accepts a sequence of 1D vectors or `(1, D)` numpy/list arrays.
    Returns a list of integer cluster labels `0..K-1`.
    """
    rows = []
    for emb in embeddings:
        if hasattr(emb, 'reshape'):
            rows.append(emb.reshape(-1).tolist())
        elif isinstance(emb, (list, tuple)) and len(emb) == 1 and isinstance(emb[0], (list, tuple)):
            rows.append(list(emb[0]))
        else:
            rows.append(list(emb))
    n = len(rows)
    if n == 0:
        return []
    if exact_spks is not None:
        min_spks = exact_spks
        max_spks = exact_spks
    min_spks = max(1, min(min_spks, n))
    max_spks = max(min_spks, min(max_spks, n))
    if n == 1 or (exact_spks == 1) or (max_spks == 1):
        return [0] * n

    unit_vecs = _l2_normalize(rows)

    # For very long recordings (>1500 windows, e.g. 40+ min), cluster a deterministic
    # strided subset (<=600 prototypes) and assign all windows to nearest centroid.
    if n > SUBSAMPLE_THRESHOLD:
        stride = max(1, n // 600)
        sample_indices = list(range(0, n, stride))
        sample_vecs = [unit_vecs[i] for i in sample_indices]
        sample_labels = _cluster_core(
            sample_vecs,
            dist_threshold=dist_threshold,
            min_spks=min_spks,
            max_spks=max_spks,
            exact_spks=exact_spks,
        )
        dim = len(unit_vecs[0])
        centroids = {}
        for idx, lab in zip(sample_indices, sample_labels):
            acc = centroids.setdefault(lab, [0.0] * dim)
            v = unit_vecs[idx]
            for d in range(dim):
                acc[d] += v[d]
        for lab, acc in list(centroids.items()):
            norm = math.sqrt(sum(x * x for x in acc))
            centroids[lab] = [x / norm for x in acc] if norm > 1e-12 else acc
        labels = [max(centroids, key=lambda c: _cosine_sim(v, centroids[c])) for v in unit_vecs]
    else:
        labels = _cluster_core(
            unit_vecs,
            dist_threshold=dist_threshold,
            min_spks=min_spks,
            max_spks=max_spks,
            exact_spks=exact_spks,
        )

    labels = _merge_singletons(unit_vecs, labels, min_spks=min_spks, exact_spks=exact_spks)
    # Compact stable reindexing 0..K-1 by earliest occurrence
    remap = {}
    out = []
    for lab in labels:
        if lab not in remap:
            remap[lab] = len(remap)
        out.append(remap[lab])
    return out


def _cluster_core(unit_vecs, *, dist_threshold, min_spks, max_spks, exact_spks):
    try:
        import numpy as np
        from scipy.cluster.hierarchy import fcluster, linkage
        from scipy.spatial.distance import pdist
    except ImportError:
        return _ahc_pure_python(
            unit_vecs,
            dist_threshold=dist_threshold,
            min_spks=min_spks,
            max_spks=max_spks,
            exact_spks=exact_spks,
        )

    mat = np.asarray(unit_vecs, dtype=np.float32)
    dists = np.clip(pdist(mat, metric='cosine'), 0.0, 2.0)
    if not np.isfinite(dists).all():
        dists = np.nan_to_num(dists, nan=1.0, posinf=2.0, neginf=0.0)
    Z = linkage(dists, method='average')
    if exact_spks is not None:
        raw = fcluster(Z, t=exact_spks, criterion='maxclust')
    else:
        raw = fcluster(Z, t=dist_threshold, criterion='distance')
        k = len(set(raw.tolist()))
        if k > max_spks:
            raw = fcluster(Z, t=max_spks, criterion='maxclust')
        elif k < min_spks:
            raw = fcluster(Z, t=min_spks, criterion='maxclust')
    return [int(x) - 1 for x in raw.tolist()]


def compute_cluster_embeddings(windows, labels, embeddings, *, max_clusters=MAX_EXPORTED_EMBEDDINGS):
    """Aggregate L2-normalized centroid embedding + duration per speaker cluster.

    Returns a deterministic list sorted by total voiced duration descending:
    `[{'speaker': int, 'durationMs': float, 'windowCount': int, 'vector': [float, ...]}]`
    """
    if not windows or not labels or not embeddings:
        return []
    if not (len(windows) == len(labels) == len(embeddings)):
        return []
    grouped = {}
    for (first, last, _data), label, emb in zip(windows, labels, embeddings):
        if label is None or label == -1:
            continue
        speaker = int(label)
        if hasattr(emb, 'reshape'):
            vec = [float(x) for x in emb.reshape(-1).tolist()]
        elif isinstance(emb, (list, tuple)) and len(emb) == 1 and isinstance(emb[0], (list, tuple)):
            vec = [float(x) for x in emb[0]]
        else:
            vec = [float(x) for x in emb]
        if not vec or not all(math.isfinite(v) for v in vec):
            continue
        norm = math.sqrt(sum(v * v for v in vec))
        if norm <= 1e-12:
            continue
        unit = [v / norm for v in vec]
        duration_ms = max(0.0, (last - first) / 16.0)
        entry = grouped.get(speaker)
        if entry is None:
            grouped[speaker] = {'sum': [v * max(duration_ms, 1.0) for v in unit],
                                'durationMs': duration_ms, 'windowCount': 1}
        else:
            acc = entry['sum']
            w = max(duration_ms, 1.0)
            for idx in range(min(len(acc), len(unit))):
                acc[idx] += unit[idx] * w
            entry['durationMs'] += duration_ms
            entry['windowCount'] += 1

    results = []
    for speaker, info in sorted(grouped.items(), key=lambda kv: (-kv[1]['durationMs'], kv[0])):
        if len(results) >= max_clusters:
            break
        acc = info['sum']
        norm = math.sqrt(sum(v * v for v in acc))
        if norm <= 1e-12:
            continue
        unit = [round(v / norm, 5) for v in acc]
        results.append({
            'speaker': speaker,
            'durationMs': round(info['durationMs'], 2),
            'windowCount': info['windowCount'],
            'vector': unit,
        })
    return results


def detect_pyannote_segmentation(pcm, onnx_path, *, sample_rate=16000, window_s=10.0, step_s=5.0):
    """Optional Pyannote-Seg-3.0 ONNX voice activity & single-speaker frame segmentation.

    Runs directly through onnxruntime (zero sherpa_onnx C++ dylib dependency).
    Returns a list of `[start_ms, end_ms]` speech regions, or None if onnxruntime
    or the optional ONNX asset is unavailable.
    """
    if not onnx_path:
        return None
    try:
        from pathlib import Path
        if not Path(onnx_path).is_file():
            return None
        import numpy as np
        import onnxruntime as ort
    except (ImportError, OSError):
        return None

    samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.0
    if len(samples) == 0:
        return []
    session = ort.InferenceSession(str(onnx_path), providers=['CPUExecutionProvider'])
    input_name = session.get_inputs()[0].name
    win_len = int(window_s * sample_rate)
    step_len = int(step_s * sample_rate)
    regions = []
    pos = 0
    while pos < len(samples):
        chunk = samples[pos:pos + win_len]
        actual_len = len(chunk)
        if actual_len < win_len:
            chunk = np.pad(chunk, (0, win_len - actual_len))
        logits = session.run(None, {input_name: chunk[None, None, :]})[0][0]
        # Pyannote powerset class 0 is silence; classes 1..6 are active speech.
        active = np.argmax(logits, axis=-1) != 0
        frame_ms = (window_s * 1000.0) / max(1, len(active))
        base_ms = pos * 1000.0 / sample_rate
        max_ms = (pos + actual_len) * 1000.0 / sample_rate
        in_seg = False
        seg_start = 0.0
        for idx, is_speech in enumerate(active):
            t_ms = base_ms + idx * frame_ms
            if t_ms >= max_ms:
                break
            if is_speech and not in_seg:
                seg_start = t_ms
                in_seg = True
            elif not is_speech and in_seg:
                regions.append([seg_start, min(t_ms, max_ms)])
                in_seg = False
        if in_seg:
            regions.append([seg_start, max_ms])
        if pos + win_len >= len(samples):
            break
        pos += step_len
    return merge_vad_regions(regions, max_segment_ms=28000, max_gap_ms=400)
