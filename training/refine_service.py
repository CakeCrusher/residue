"""One-backbone refinement service and the study's matched, traceable paired evaluation."""

from __future__ import annotations

import json
import threading
from dataclasses import asdict
from importlib.metadata import version
from pathlib import Path

import torch

from .checkpoints import open_checkpoint
from .data import SplitData, spans_from_json, spans_to_json, validate_input
from .evaluation import evaluate_pairs
from .localization import PROMPT_VERSION
from .refine_cache import FINAL_FILES, FeatureCache, FlashFeatures, key, study_split
from .refine_head import RefineConfig, decode, form_names, forward, inputs, letter_ids
from .refine_metrics import EndpointScores
from .refine_train import AdapterWeights, GROUPS, groups
from .release import REPO, REVISION, file_sha256
from .storage import write_json
from .visual_decode import display_candidate


def selected_checkpoint(adapter_dir, *, repo=REPO, revision=REVISION):
    root = Path(adapter_dir)
    if not (root / "adapter.json").is_file():
        choice = json.loads((root / "best.json").read_text())["checkpoint"]
        if not isinstance(choice, str) or not choice.startswith("step-") or not choice[5:].isdigit():
            raise ValueError("invalid iteration-selected checkpoint name")
        root = root / choice
    return open_checkpoint(root, repo=repo, revision=revision)


class RefinedLocalizer:
    """Synchronous service. Load the selected readout and one actual Flash instance."""

    def __init__(self, extractor, model, manifest, cache=None):
        self.extractor, self.model, self.manifest, self.cache = extractor, model, manifest, cache
        if extractor.spec != model.config.features or (cache is not None and cache.spec != extractor.spec):
            raise ValueError("encoder, cache and trained readout must use identical feature specifications")
        self.model.net.eval()
        self.lock = threading.RLock()

    @classmethod
    def load(cls, model_dir, adapter_dir, *, device="cuda", cache_dir=None):
        path, manifest = selected_checkpoint(adapter_dir)
        config = RefineConfig.unpack(manifest["config"])
        cache = FeatureCache(cache_dir) if cache_dir is not None else None
        extractor = FlashFeatures.load(model_dir, config.features, device)
        model = AdapterWeights(config, device)
        model.restore(path)
        return cls(extractor, model, manifest, cache)

    @torch.inference_mode()
    def _predict_inputs(self, sequence, question, *, visual=False):
        seq = sequence.upper()
        if self.cache is None:
            residues = self.extractor.sequence(seq)
            query = self.extractor.question(question)
        else:
            residues = self.cache.read("sequence", seq)
            query = self.cache.read("question", question)
        packed = inputs([residues], [query], [letter_ids(seq)], self.model.device)
        tokens, shapes, counts, _ = forward(self.model.net, packed)[:4]
        tokens, shapes, counts = (v[0].cpu().numpy() for v in (tokens, shapes, counts))
        hits = decode(tokens, shapes, float(counts), self.model.config.decoder, point_sets=self.model.config.point_sets)
        tentative = visual and not hits
        if tentative:
            hits = display_candidate(tokens, shapes, self.model.config.decoder)
        spans = spans_to_json(hits)
        form = form_names(len(shapes))[int(shapes.argmax())]
        details = {"predicted_form": form, "predicted_log1p_count": float(counts),
                   "max_point_logit": float(tokens[:, 3].max()), "sequence_sha256": key(seq)}
        if visual:
            details["selection"] = "best_available" if tentative else "standard"
        return spans, details

    def predict(self, protein_id: str, sequence: str, question: str, *, visual=False):
        validate_input(protein_id, sequence, question)
        with self.lock:
            spans, details = self._predict_inputs(sequence, question, visual=visual)
        return {"spans": spans, **({"selection": details["selection"]} if visual else {})}


class RefinedPair:
    def __init__(self, service):
        self.service = service
        baseline = service.extractor.tagger.config
        self.identity = {
            "repo": service.manifest["repo"], "revision": service.manifest["revision"],
            "prompt_version": PROMPT_VERSION, "adapter": service.manifest,
            "variants": {
                "base": "FlashTagger.predict(adapted=False), original lexical BIO head, prompt and decoder",
                "adapted": "Frozen Flash middle/final sequence states in two directions, pooled question, trained residue/endpoint head",
            },
            "base_window": asdict(baseline), "refined_features": asdict(service.extractor.spec),
            "adapted_input_mode": "prepared Flash cache" if service.cache is not None else "live Flash backbone",
            "trainable_parameters": service.manifest["trainable_parameters"], "trainable_backbone_parameters": 0,
            "selected_decoder": asdict(service.model.config.decoder),
            "software": {p: version(p) for p in ("torch", "transformers", "safetensors", "numpy")},
        }

    def predict_variants(self, protein_id, sequence, question):
        validate_input(protein_id, sequence, question)
        with self.service.lock:
            # Keep the established prediction method intact. It owns tokenization, windows
            # and final decoding, including how it treats orphan inside tags.
            base = self.service.extractor.tagger.predict(sequence, question, adapted=False)
            adapted, details = self.service._predict_inputs(sequence, question)
        return {"base": {"spans": base}, "adapted": {"spans": adapted, **details}}


def paired_slices(directory):
    directory = Path(directory)
    by_group = {name: {v: EndpointScores() for v in ("base", "adapted")} for name in GROUPS}
    with (directory / "predictions.jsonl").open() as stream:
        for line in stream:
            row = json.loads(line)
            spans = spans_from_json(row["gold"], row["sequence_length"])
            predictions = {v: spans_from_json(details["spans"], row["sequence_length"])
                           for v, details in row["predictions"].items()}
            for name in ("all", *groups(spans)):
                for variant, stats in by_group[name].items():
                    stats.observe(spans, predictions[variant], row["scores"][variant])
    result = {}
    for name, stats in by_group.items():
        a, b = stats["adapted"].summary(), stats["base"].summary()
        change = {k: a[k] - b[k] if a[k] is not None and b[k] is not None else None
                  for k in ("residue_f1", "exact_match", "residue_iou", "start_mae", "end_mae",
                            "micro_residue_precision", "micro_residue_recall", "micro_exact_span_f1")}
        result[name] = {"base": b, "adapted": a, "adapted_minus_base": change}
    write_json(directory / "refine_slices.json", result)
    return result


def evaluate(data_dir, model_dir, adapter_dir, output_dir, *, split="test", limit=None, seed=17,
             resume=False, final=False, cache_dir=None, device="cuda"):
    # The paired paraphrase challenge uses the same frozen development assertions.
    # Admit its two exact files in evaluation only. The training loader stays pinned.
    wording_files = {
        "96b30b9bd8a2b5b9536ed22ae75d629867039a351f8fa4de0984916623c2f44a",
        "4772bc0788093ed682bc14bb66f063580d59343aa7b76fa4c54e6faeeb7c2e06",
    }
    if split == "test" and file_sha256(Path(data_dir) / "test.jsonl.gz") in wording_files:
        data = SplitData(data_dir, split, limit, seed)
        data.refine_snapshot = key(json.dumps(FINAL_FILES, sort_keys=True))
    else:
        data = study_split(data_dir, split, limit, seed, final=final)
    path, manifest = selected_checkpoint(adapter_dir)
    config = RefineConfig.unpack(manifest["config"])
    if config.study_snapshot and config.study_snapshot != data.refine_snapshot:
        raise ValueError("paired evaluation and fitted readout refer to different standardized snapshots")
    service = RefinedLocalizer.load(model_dir, path, device=device, cache_dir=cache_dir)
    result = evaluate_pairs(RefinedPair(service), data, output_dir, resume=resume)
    slices = paired_slices(output_dir)
    return {"metrics": result, "single_site": slices["single_site"], "disjoint": slices["disjoint"]}
