"""Qwen recognition and forced alignment for already bounded mono PCM windows."""
import math
import unicodedata


SETTINGS = {'language': 'auto', 'temperature': 0, 'tokensPerSecond': 25,
            'tokenReserve': 128, 'minTokens': 256, 'maxTokens': 6144,
            'alignmentPaddingMs': 180}

MAX_HOTWORDS = 30
MAX_HOTWORD_CHARS = 64


def sanitize_hotwords(hotwords):
    """Bound and deduplicate hotwords to <=30 crisp terms to avoid prompt dilution."""
    if not hotwords:
        return []
    result, seen = [], set()
    for raw in hotwords:
        if not isinstance(raw, str):
            continue
        term = ' '.join(raw.replace(',', ' ').replace('\n', ' ').split()).strip()
        if not term or len(term) > MAX_HOTWORD_CHARS:
            continue
        key = term.casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(term)
        if len(result) >= MAX_HOTWORDS:
            break
    return result


def generate(model, samples, hotwords=None):
    limit = min(SETTINGS['maxTokens'], max(SETTINGS['minTokens'],
                round(len(samples) / 16000 * SETTINGS['tokensPerSecond']) + SETTINGS['tokenReserve']))
    clean = sanitize_hotwords(hotwords)
    kwargs = {'max_tokens': limit, 'temperature': SETTINGS['temperature'], 'verbose': False}
    if clean:
        kwargs['hotwords'] = ', '.join(clean)
    try:
        output = model.generate(samples, **kwargs)
    except TypeError:
        # Backward compatibility for mock/stub models that omit the hotwords kwarg.
        kwargs.pop('hotwords', None)
        output = model.generate(samples, **kwargs)
    return output, limit


def canonical_offsets(text):
    chars, offsets = [], []
    for offset, character in enumerate(text):
        for normalized in unicodedata.normalize('NFKC', character).casefold():
            if unicodedata.category(normalized)[0] in ('L', 'N'):
                chars.append(normalized)
                offsets.append(offset)
    return ''.join(chars), offsets


def align(model, samples, text, languages, start_ms, end_ms):
    """Attach real alignment spans only when all recognized wording is covered."""
    codes = {language for language in languages if isinstance(language, str) and language}
    if len(codes) != 1:
        return None
    source, offsets = canonical_offsets(text)
    if not source:
        return None
    try:
        output = model.generate(samples, text=text, language=next(iter(codes)))
    except ImportError as error:
        # mlx-audio wraps lazy imports of its optional Japanese and Korean tokenizers.
        missing = error.__cause__ or error.__context__ or error
        if isinstance(missing, ModuleNotFoundError) and missing.name in ('nagisa', 'soynlp'):
            return None
        raise
    except (ValueError, RuntimeError, IndexError, TypeError):
        return None
    tokens = [(item, canonical_offsets(item.text)[0]) for item in output.items]
    if ''.join(chars for _, chars in tokens) != source:
        return None
    rows, position, previous = [], 0, 0
    duration_ms = end_ms - start_ms
    for item, chars in tokens:
        if not chars:
            continue
        start, end = item.start_time * 1000, item.end_time * 1000
        if not (math.isfinite(start) and math.isfinite(end) and
                previous <= start <= end <= duration_ms + SETTINGS['alignmentPaddingMs']):
            return None
        left = offsets[position] if position else 0
        position += len(chars)
        right = offsets[position] if position < len(offsets) else len(text)
        if left >= right or start >= duration_ms:
            return None
        rows.append({'startMs': start_ms + start, 'endMs': min(start_ms + end, end_ms),
                     'text': text[left:right]})
        previous = start
    return rows
