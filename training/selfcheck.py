"""Offline checks. All model tensors used here are tiny, randomly initialized fixtures."""

from __future__ import annotations

import gzip
import json
import tempfile
from pathlib import Path

from .data import SplitData
from .evaluation import evaluate_pairs
from .localization import gold_tags, native_intervals, windows
from .metrics import score


def _write_rows(root, split):
    rows = [("ACACAC", [(1, 2), (3, 4)]), ("MA", []), ("AC" * 14, [(4, 21), (25, 25)])]
    with gzip.open(root / f"{split}.jsonl.gz", "wt") as stream:
        for i, (sequence, spans) in enumerate(rows):
            row = {"id": str(i), "protein_id": f"fixture-{i}", "sequence": sequence,
                   "question": "Locate the marked example intervals.", "group": f"g{i}", "split": split,
                   "source": "fixture", "spans": [{"start": a, "end": b} for a, b in spans]}
            stream.write(json.dumps(row) + "\n")


class _Interrupted(Exception):
    pass


class _Predictions:
    identity = {"variants": {"base": "test fixture", "adapted": "test fixture"}}

    def __init__(self, interrupt=False):
        self.interrupt = interrupt
        self.calls = 0

    def predict_variants(self, protein_id, sequence, question):
        self.calls += 1
        if self.interrupt and self.calls == 2:
            raise _Interrupted()
        return {"base": {"spans": []}, "adapted": {"spans": [{"start": 1, "end": 1}]}}


def _offline(root):
    _write_rows(root, "train")
    _write_rows(root, "test")
    data = SplitData(root, "test")
    assert [e.id for e in data.rows(3)] == [e.id for e in data.rows(3)]
    assert SplitData(root, "test", limit=2, seed=4).count == 2
    assert gold_tags(6, [(1, 2), (3, 4), (6, 6)]) == [1, 2, 1, 2, 0, 1]
    assert score([], [])["exact_match"] == score([], [])["residue_f1"] == 1
    adj = score([(1, 2), (3, 4)], [(1, 4)])
    assert adj["exact_match"] == 0 and adj["residue_iou"] == adj["residue_f1"] == 1
    shifted = score([(5, 7)], [(6, 8)])
    assert shifted["residue_iou"] == 0.5 and shifted["start_signed_error_sum"] == 1
    w = list(windows(3011, 96, 8))
    assert [i for part in w for i in range(part.core_start, part.core_stop)] == list(range(3011))
    assert all(win.stop - win.start <= 96 for win in w)
    assert native_intervals("1-1,3-3", w[0]) == [(1, 1), (3, 3)]
    try:
        native_intervals("9-1", w[0])
    except ValueError:
        pass
    else:
        raise AssertionError("an inverted public coordinate passed validation")
    out = root / "evaluation"
    try:
        evaluate_pairs(_Predictions(True), data, out)
    except _Interrupted:
        pass
    else:
        raise AssertionError("resume fixture did not interrupt")
    with (out / "predictions.jsonl.partial").open("ab") as stream:
        stream.write(b'{"interrupted":')
    engine = _Predictions()
    result = evaluate_pairs(engine, data, out, resume=True)
    assert engine.calls == 2 and result["coverage"]["rows"] == 3
    assert result == evaluate_pairs(_Predictions(), data, root / "clean-evaluation")
    assert len((out / "predictions.jsonl").read_text().splitlines()) == 3
    with gzip.open(root / "validation.jsonl.gz", "wt") as stream:
        stream.write(json.dumps({"split": "train"}) + "\n")
    try:
        SplitData(root, "validation")
    except ValueError as exc:
        assert "declares split" in str(exc)
    else:
        raise AssertionError("incorrect split label passed validation")


def _tensor_check(root, source_dir):
    import torch
    from safetensors.torch import load_file
    from transformers import AutoTokenizer, Qwen3_5Config, Qwen3_5ForConditionalGeneration
    from .checkpoints import open_checkpoint
    from .fit import fit, seed_torch
    from .model import FlashTagger, ModelConfig
    from .release import inspect_release, release_module

    inspect_release(source_dir, require_weights=False)
    cm = release_module(source_dir, "clairic_runtime.model")
    tokenizer = AutoTokenizer.from_pretrained(source_dir, local_files_only=True)
    torch.set_num_threads(1)
    # Exercise the real Transformers architecture, release tokenizer, record encoder, and lexical head.
    config = Qwen3_5Config.from_pretrained(source_dir, local_files_only=True)
    text_config = config.text_config
    for attr, value in dict(hidden_size=32, intermediate_size=64, num_hidden_layers=2, num_attention_heads=2,
                            num_key_value_heads=1, head_dim=16, linear_num_key_heads=1, linear_num_value_heads=2,
                            linear_key_head_dim=16, linear_value_head_dim=16,
                            layer_types=["linear_attention", "full_attention"]).items():
        setattr(text_config, attr, value)
    text_config.rope_parameters["mrope_section"] = [1, 1, 0]
    for attr, value in dict(depth=1, hidden_size=32, intermediate_size=64, num_heads=2,
                            out_hidden_size=32, num_position_embeddings=16).items():
        setattr(config.vision_config, attr, value)

    def make_model():
        seed_torch(8)
        backbone = Qwen3_5ForConditionalGeneration(config).float()
        head = cm.ClairicHead(32, pointer_width=8, readout="lexical", route_width=16,
                              route_layers=1, route_heads=2, slot_rank=4, span_trim=True)
        return FlashTagger(backbone, head, tokenizer, cm, ModelConfig(2, 16, 2),
                           repo="synthetic-cpu-fixture", revision="seed-8")

    data = SplitData(root, "train")
    arguments = dict(epochs=2, grad_accum=2, lr=0.003, save_every=1)
    full = make_model()
    example = next(data.rows())
    w = next(windows(len(example.sequence), 16, 2))
    with torch.no_grad(), full.adapted(False):
        original = full._logits(example.sequence, example.question, w).clone()
    with torch.no_grad():
        torch.testing.assert_close(full._logits(example.sequence, example.question, w), original, rtol=0, atol=0)
    completed = fit(full, data, root / "full", max_steps=None, resume=False, **arguments)
    assert all(v > 0 for v in completed["lora_b_norms"].values())
    with torch.no_grad(), full.adapted(False):
        torch.testing.assert_close(full._logits(example.sequence, example.question, w), original, rtol=0, atol=0)
    interrupted = make_model()
    fit(interrupted, data, root / "partial", max_steps=1, resume=False, **arguments)
    resumed = make_model()
    fit(resumed, data, root / "partial", max_steps=None, resume=True, **arguments)
    for key, parameter in full.parameters().items():
        torch.testing.assert_close(parameter, resumed.parameters()[key], rtol=0, atol=0)
    saved, manifest = open_checkpoint(root / "partial", repo=resumed.repo, revision=resumed.revision)
    reloaded = make_model()
    reloaded.load_adapter(load_file(str(saved / "adapter.safetensors")))
    with torch.no_grad():
        torch.testing.assert_close(reloaded._logits(example.sequence, example.question, w),
                                   full._logits(example.sequence, example.question, w), rtol=0, atol=0)
    from .inference import Localizer, PairedPredictor
    service = Localizer(reloaded, manifest)
    paired = PairedPredictor(service)
    request = dict(protein_id=example.protein_id, sequence=example.sequence, question=example.question)
    assert service.predict(**request) == paired.predict_variants(**request)["adapted"]
    return {"fixture_optimizer_steps": completed["step"], "fixture_trainable_parameters": completed["trainable_parameters"]}


def self_check(source_dir=None):
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        _offline(root)
        result = {"cpu_data_metrics_windows_and_resume": "passed"}
        if source_dir:
            result.update(_tensor_check(root, source_dir))
            result["random_weight_cpu_forward_backward_save_reload_resume"] = "passed"
        return result
