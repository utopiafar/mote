#!/usr/bin/env python3
import argparse
import json
import os
import sys
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1', DO_NOT_TRACK='1', PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK='True')

parser = argparse.ArgumentParser()
parser.add_argument('--model-root', required=True)
args = parser.parse_args()
root = Path(args.model_root)
workers = Path(__file__).resolve().parent.parent / 'workers'
sys.path.insert(0, str(workers))

from mote_ocr import recognize_image
from paddlex.inference.pipelines import create_pipeline, load_pipeline_config

config = load_pipeline_config('OCR')
config['use_doc_preprocessor'] = False
config['use_textline_orientation'] = False
config['SubModules']['TextDetection'].update(model_name='PP-OCRv5_mobile_det', model_dir=str(root / 'det'))
config['SubModules']['TextRecognition'].update(model_name='PP-OCRv5_mobile_rec', model_dir=str(root / 'rec'))
pipeline = create_pipeline(config=config, engine='onnxruntime', device='cpu')

for line in sys.stdin:
    try:
        request = json.loads(line)
        image = Path(request['imagePath']).read_bytes()
        transcript = recognize_image(image, pipeline.predict)
        response = {'ok': True, 'transcript': transcript}
    except Exception:
        response = {'ok': False}
    sys.stdout.write(json.dumps(response, ensure_ascii=False) + '\n')
    sys.stdout.flush()
