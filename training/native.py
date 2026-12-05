"""Reference baseline using the pinned release's public systemone function."""

import threading

from .data import spans_to_json, validate_input
from .localization import FIELD, native_intervals, native_request, windows
from .release import inspect_release, release_module


class NativeExtractor:
    def __init__(self, model_dir, config, device):
        self.config = config
        self._lock = threading.Lock()
        self.release = release_module(model_dir, "clairic_model")
        # An independent load keeps the reference runtime's patched CUDA kernels and caches
        # isolated from the trainable Transformers instance. SDPA is an official loader option.
        self.model, self.processor = self.release.load_release_model(
            model_dir, device=device, attn_implementation={"text_config": "sdpa", "vision_config": "sdpa"},
            batch_size=1, text_batch_size=1,
        )

    @classmethod
    def load(cls, model_dir, *, device="cuda", window=1024, halo=64):
        from .model import ModelConfig
        inspect_release(model_dir)
        return cls(model_dir, ModelConfig(window=window, halo=halo), device)

    def predict(self, protein_id, sequence, question):
        validate_input(protein_id, sequence, question)
        with self._lock:
            result = self.predict_details(sequence, question)
        if not result["decode_ok"]:
            raise ValueError("native extraction returned incomplete or invalid coordinates")
        return {"spans": result["spans"]}

    def predict_details(self, sequence, question):
        spans, details = [], []
        continuing = []
        for w in windows(len(sequence), self.config.window, self.config.halo):
            request = native_request(sequence, question, w)
            result = self.release.systemone(self.model, self.processor, request)
            answer = result["answers"][FIELD]
            detail = {"window": [w.start + 1, w.stop], "core": [w.core_start + 1, w.core_stop],
                      "value": answer["value"], "valid": answer["valid"], "complete": answer["complete"],
                      "truncated": result["truncated"]}
            details.append(detail)
            try:
                if result["truncated"] or not answer["valid"] or not answer["complete"]:
                    raise ValueError("incomplete or invalid public extraction")
                intervals = native_intervals(answer["value"], w)
            except ValueError as exc:
                detail["error"] = str(exc)
                continuing = []
                continue
            next_continuing = []
            for start, end in intervals:
                if end <= w.core_start or start > w.core_stop:
                    continue
                # Join a segment across a seam only if evidence on both sides crosses it.
                if start <= w.core_start and continuing:
                    index = continuing.pop(0)
                    spans[index] = (spans[index][0], min(end, w.core_stop))
                else:
                    index = len(spans)
                    spans.append((max(start, w.core_start + 1), min(end, w.core_stop)))
                if end > w.core_stop:
                    next_continuing.append(index)
            continuing = next_continuing
        return {"spans": spans_to_json(spans), "decode_ok": all("error" not in d for d in details),
                "windows": details}

    def close(self):
        self.model.close()
