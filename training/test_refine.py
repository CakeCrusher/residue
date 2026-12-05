"""Offline unit/integration checks; no study accuracy is estimated from fixtures."""

from __future__ import annotations

import gzip
import json
import math
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import torch

from .checkpoints import open_checkpoint
from .data import SplitData
from .evaluation import evaluate_pairs
from .fit import seed_torch
from .localization import tag_record, windows
from .model import FlashTagger, ModelConfig
from .refine_cache import FeatureCache, FeatureSpec, FlashFeatures, key, study_split
from .refine_head import (Decoder, RefineConfig, decode, forward, inputs, interval_path,
                          letter_ids, single_interval, single_interval_loss, targets)
from .refine_service import RefinedLocalizer, RefinedPair, paired_slices, selected_checkpoint
from .refine_train import AdapterWeights, batches, fit


def _all_paths(first, n):
    yield ()
    for a in range(first, n):
        for b in range(a, n):
            for tail in _all_paths(b + 1, n):
                yield ((a + 1, b + 1),) + tail


def _decoder_check():
    gen = np.random.default_rng(19)
    decoder = Decoder()
    for n in range(1, 8):
        logits = gen.normal(size=(n, 4))
        def objective(path):
            return sum(sum(logits[a - 1:b, 0] - decoder.coverage_threshold)
                       + decoder.edge_weight * (logits[a - 1, 1] + logits[b - 1, 2])
                       - decoder.open_cost for a, b in path)
        best = max(map(objective, _all_paths(0, n)))
        assert abs(objective(interval_path(logits, decoder)) - best) < 1e-6
    logits = np.full((6, 4), -12.0)
    assert decode(logits, [9, 0, 0], 0, decoder) == []
    assert decode(logits, [0, 0, 9], 1e20, decoder) == []
    logits[[0, 1, 5]] = [[5, 5, 5, 2], [5, 6, 6, 1], [5, 7, 7, 3]]
    assert decode(logits, [0, 0, 9], 0, decoder) == [(1, 1), (2, 2), (6, 6)]
    assert decode(logits, [9, 0, 0], 1e20, decoder) == [(6, 6)]
    assert decode(logits, [0, 9, 0], math.log1p(2), decoder) == [(1, 1), (6, 6)]
    assert decode(logits, [9, 0, 0], math.log1p(1), decoder, point_sets=True) == [(1, 1), (6, 6)]
    assert decode(np.full((3, 4), -40.0), [9, 0, 0], 90, decoder, point_sets=True) == []
    logits[2, 0] = np.nan
    try:
        decode(logits, [1, 2, 3], 0, decoder)
    except ValueError:
        pass
    else:
        raise AssertionError("nonfinite logit accepted")
    t, shape, _ = targets(6, [(1, 1), (2, 2), (5, 6)])
    assert shape == 2 and t[:, 1].tolist() == [1, 1, 0, 0, 1, 0]
    assert t[:, 2].tolist() == [1, 1, 0, 0, 0, 1]
    assert targets(6, [])[1] == -1
    assert targets(6, [(1, 1), (3, 5)], structured=True)[1] == 3
    # Compare the normalized training loss and exact decoder against every feasible
    # interval plus null. Long inputs exercise the length-dependent body weight.
    for n in (3, 17):
        raw = torch.randn(1, n, 4, generator=torch.Generator().manual_seed(n), requires_grad=True)
        tensor, form, _ = targets(n, [(2, 3)], structured=True)
        mask = torch.ones(1, n, dtype=torch.bool)
        loss = single_interval_loss(raw, tensor[None], mask, torch.tensor([form]))
        def span_score(a, b):
            body = raw[0, a:b + 1, 0].sum() * min(1.0, 3 / math.sqrt(n))
            return body + decoder.edge_weight * (raw[0, a, 1] + raw[0, b, 2]) - decoder.open_cost
        spans = [(a, b) for b in range(n) for a in range(b + 1)]
        scores = torch.stack([raw.new_zeros(())] + [span_score(a, b) for a, b in spans])
        expected = (scores.logsumexp(0) - span_score(1, 2)) / math.log1p(n)
        torch.testing.assert_close(loss, expected)
        best = int(scores.argmax())
        result = single_interval(raw[0].detach().numpy(), decoder)
        assert result == ([(spans[best - 1][0] + 1, spans[best - 1][1] + 1)] if best else [])
        loss.backward()
        assert torch.isfinite(raw.grad).all()
    try:
        study_split("/directory-that-does-not-exist", "audit")
    except ValueError as error:
        assert "final assessment" in str(error)
    else:
        raise AssertionError("audit opened during development")


class FixtureFeatures:
    def __init__(self):
        self.spec = FeatureSpec(repo="synthetic-test", revision="seed-31", hidden=16, window=16, halo=2)
        self.tagger = SimpleNamespace(config=ModelConfig(), predict=lambda seq, q, adapted: [])

    def feature(self, text, shape):
        gen = torch.Generator().manual_seed(int(key(text)[:15], 16))
        return torch.randn(shape, generator=gen).bfloat16()

    def sequence(self, text):
        return self.feature(text, (len(text), 32))

    def question(self, text):
        return self.feature(text, (16,))


def _data(root):
    examples = [
        ("ACACA", "Mark the example points.", [(1, 1), (5, 5)]),
        ("ACACA", "Mark the example interval.", [(1, 4)]),
        ("MAM", "Mark the example point.", [(2, 2)]),
        ("AC" * 13, "Mark the example intervals.", [(1, 3), (4, 9), (22, 22)]),
        ("ACD", "Find the unmarked example.", []),
    ]
    for split in ("train", "test"):
        with gzip.open(root / f"{split}.jsonl.gz", "wt") as out:
            for i, (s, q, hits) in enumerate(examples):
                row = {"id": str(i), "split": split, "source": "unit-test", "group": "unit-test",
                       "protein_id": f"id-{i}", "sequence": s, "question": q,
                       "spans": [{"start": a, "end": b} for a, b in hits]}
                out.write(json.dumps(row) + "\n")
    return SplitData(root, "train"), SplitData(root, "test")


def _train_check(root):
    features = FixtureFeatures()
    cache = FeatureCache(root / "features", features.spec)
    train, dev = _data(root)
    rows = list(train.rows())
    for row in rows:
        cache.ensure("sequence", row.sequence, features)
        cache.ensure("question", row.question, features)
        assert not cache.ensure("sequence", row.sequence, features)
        torch.testing.assert_close(cache.read("sequence", row.sequence), features.sequence(row.sequence), rtol=0, atol=0)
    for indices in batches(rows, 3, 48, 1, 2):
        assert len(indices) * max(len(rows[i].sequence) for i in indices) <= 48
    kwargs = dict(device="cpu", width=16, blocks=2, epochs=3, batch_tokens=48, batch_rows=3, seed=7)
    full = fit(cache, train, dev, root / "full", **kwargs)
    fit(cache, train, dev, root / "resumed", stop_after=1, **kwargs)
    resumed = fit(cache, train, dev, root / "resumed", resume=True, **kwargs)
    assert full == resumed
    # A canceled parent call can leave run.json before it publishes any checkpoint.
    cold = root / "before-first-epoch"
    cold.mkdir()
    (cold / "run.json").write_bytes((root / "full" / "run.json").read_bytes())
    recovered = fit(cache, train, dev, cold, resume=True, stop_after=1, **kwargs)
    structured = fit(cache, train, dev, root / "structured", structured=True, stop_after=1, **kwargs)
    assert structured["trainable_parameters"] == full["trainable_parameters"] + kwargs["width"] + 1
    points = fit(cache, train, dev, root / "sets", point_sets=True, stop_after=1, **kwargs)
    assert points["trainable_parameters"] == full["trainable_parameters"] + 26 * (kwargs["width"] + 1)
    info = dict(repo=features.spec.repo, revision=features.spec.revision)
    _, original_start = open_checkpoint(root / "full" / recovered["latest"], **info)
    _, recovered_start = open_checkpoint(cold / recovered["latest"], **info)
    assert original_start["sha256"] == recovered_start["sha256"]
    # Older run manifests lacked the new disabled options and selected in batches.
    legacy = root / "legacy-before-first"
    legacy.mkdir()
    previous = json.loads((root / "full" / "run.json").read_text())
    previous.pop("selection_batch_rows")
    for field in ("point_sets", "structured", "study_snapshot", "train_sha256", "iteration_sha256"):
        previous["readout"].pop(field)
    (legacy / "run.json").write_text(json.dumps(previous))
    restored = fit(cache, train, dev, legacy, resume=True, stop_after=1, **kwargs)
    _, legacy_manifest = open_checkpoint(legacy / restored["latest"], **info)
    assert original_start["sha256"] == legacy_manifest["sha256"]
    for name in (full["latest"], full["best"]["checkpoint"]):
        _, a = open_checkpoint(root / "full" / name, **info)
        _, b = open_checkpoint(root / "resumed" / name, **info)
        assert a["sha256"] == b["sha256"]

    path, manifest = selected_checkpoint(root / "resumed", **info)
    assert path.name == resumed["best"]["checkpoint"]
    model = AdapterWeights(RefineConfig.unpack(manifest["config"]), "cpu")
    model.restore(path)
    live, saved = (RefinedLocalizer(features, model, manifest, c) for c in (None, cache))
    request = {"protein_id": "only-an-identifier", "sequence": rows[0].sequence, "question": rows[0].question}
    rebuilt = dict(request, protein_id="different-metadata")
    assert live.predict(**request) == saved.predict(**rebuilt)
    assert set(live.predict(**request)) == {"spans"}
    paired = RefinedPair(live)
    assert paired.predict_variants(**request)["adapted"]["spans"] == live.predict(**request)["spans"]
    report = evaluate_pairs(paired, dev, root / "eval")
    assert evaluate_pairs(paired, dev, root / "eval", resume=True) == report
    checkpoint_epoch = full["best"]["epoch"] - 1
    chosen = json.loads((root / "full" / "epochs.json").read_text())[checkpoint_epoch]
    assert abs(chosen["development"]["all"]["residue_f1"] - report["models"]["adapted"]["residue_f1"]) < 1e-12
    set_path, set_manifest = selected_checkpoint(root / "sets", **info)
    set_weights = AdapterWeights(RefineConfig.unpack(set_manifest["config"]), "cpu")
    set_weights.restore(set_path)
    set_service = RefinedLocalizer(features, set_weights, set_manifest, cache)
    set_report = evaluate_pairs(RefinedPair(set_service), dev, root / "set-eval")
    set_epoch = json.loads((root / "sets" / "epochs.json").read_text())[0]
    assert abs(set_epoch["development"]["all"]["residue_f1"] - set_report["models"]["adapted"]["residue_f1"]) < 1e-12
    slices = paired_slices(root / "eval")
    assert slices["single_site"]["adapted"]["rows"] == 1 and slices["disjoint"]["adapted"]["rows"] == 2

    def pack(selected):
        return inputs([features.sequence(x.sequence) for x in selected], [features.question(x.question) for x in selected],
                      [letter_ids(x.sequence) for x in selected], torch.device("cpu"))

    model.net.eval()
    with torch.inference_mode():
        one = forward(model.net, pack([rows[0]]))
        padded = forward(model.net, pack([rows[0], rows[3]]))
        other = forward(model.net, pack([rows[1]]))
        torch.testing.assert_close(one[0][0], padded[0][0, :len(rows[0].sequence)], atol=2e-6, rtol=1e-5)
        assert not torch.equal(one[0], other[0])
    return {"fixture_epochs": full["epochs_done"], "fixture_optimizer_steps": full["step"],
            "fixture_trainable_parameters": full["trainable_parameters"],
            "bitwise_resume_and_best_selection": "passed", "live_cached_and_paired_schema": "passed",
            "pre_first_checkpoint_and_legacy_resume": "passed", "point_set_checkpoint_serving_and_selection": "passed"}


def _release_check(root, source_dir):
    from transformers import AutoTokenizer, Qwen3_5Config, Qwen3_5ForConditionalGeneration
    from .release import inspect_release, release_module
    inspect_release(source_dir, require_weights=False)
    cm = release_module(source_dir, "clairic_runtime.model")
    tokenizer = AutoTokenizer.from_pretrained(source_dir, local_files_only=True)
    cfg = Qwen3_5Config.from_pretrained(source_dir, local_files_only=True)
    text = cfg.text_config
    for name, value in dict(hidden_size=32, intermediate_size=64, num_hidden_layers=2,
                            num_attention_heads=2, num_key_value_heads=1, head_dim=16,
                            linear_num_key_heads=1, linear_num_value_heads=2, linear_key_head_dim=16,
                            linear_value_head_dim=16, layer_types=["linear_attention", "full_attention"]).items():
        setattr(text, name, value)
    text.rope_parameters["mrope_section"] = [1, 1, 0]
    for name, value in dict(depth=1, hidden_size=32, intermediate_size=64, num_heads=2,
                            out_hidden_size=32, num_position_embeddings=16).items():
        setattr(cfg.vision_config, name, value)
    seed_torch(31)
    backbone = Qwen3_5ForConditionalGeneration(cfg).float()
    head = cm.ClairicHead(32, pointer_width=8, readout="lexical", route_width=16,
                          route_layers=1, route_heads=2, slot_rank=4, span_trim=True)
    spec = FeatureSpec(hidden=32, window=16, halo=2, repo="synthetic-flash", revision="seed-31")
    tagger = FlashTagger(backbone, head, tokenizer, cm, ModelConfig(2, 16, 2), repo=spec.repo, revision=spec.revision)
    question, sequence = "Locate the example intervals.", "MACADCEFACADM"
    w = next(windows(len(sequence), 16, 2))
    item = cm.encode_record(tokenizer, tag_record(sequence, question, w))
    assert question in tokenizer.decode(item.input_ids[:item.input_start])
    assert question in tokenizer.decode(item.input_ids[item.input_start + len(item.offsets):])
    with torch.inference_mode(), tagger.adapted(False):
        before = tagger._logits(sequence, question, w)
    extractor = FlashFeatures(tagger, spec)
    cache = FeatureCache(root / "release-features", spec)
    cache.ensure("sequence", sequence, extractor)
    cache.ensure("question", question, extractor)
    a = extractor.sequence(sequence)
    b = extractor.sequence(sequence[::-1])
    torch.testing.assert_close(a[:, :32], b.flip(0)[:, 32:], rtol=0, atol=0)
    assert extractor.sequence(sequence * 3).shape == (len(sequence) * 3, 64)
    uniform = FlashFeatures(tagger, replace(spec, version=2))
    for aa in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
        old, _ = cm._input_tokens(tokenizer, aa + " " + aa)
        new, offsets = cm._input_tokens(tokenizer, " " + aa + " " + aa)
        assert len(old) == len(new) == 2 and old[0] != old[1] and new[0] == new[1] == old[1]
        assert offsets == [(0, 2), (2, 4)]
    u = uniform.sequence(sequence)
    ur = uniform.sequence(sequence[::-1])
    torch.testing.assert_close(u[:, :32], ur.flip(0)[:, 32:], rtol=0, atol=0)
    assert uniform.sequence(sequence * 3).shape == (len(sequence) * 3, 64)
    assert not torch.equal(a, u)
    torch.testing.assert_close(extractor.question(question), uniform.question(question), rtol=0, atol=0)
    assert not torch.equal(extractor.question(question), extractor.question("Locate the example point."))
    with torch.inference_mode(), tagger.adapted(False):
        torch.testing.assert_close(before, tagger._logits(sequence, question, w), rtol=0, atol=0)
    model = AdapterWeights(RefineConfig(features=spec, width=16, blocks=2), "cpu")
    manifest = {"repo": spec.repo, "revision": spec.revision,
                "trainable_parameters": sum(p.numel() for p in model.net.parameters())}
    live, cached = (RefinedLocalizer(extractor, model, manifest, c) for c in (None, cache))
    seq_inputs = {"protein_id": "fixture", "sequence": sequence, "question": question}
    assert live.predict(**seq_inputs) == cached.predict(**seq_inputs)
    pair = RefinedPair(live).predict_variants(**seq_inputs)
    assert pair["base"]["spans"] == tagger.predict(sequence, question, adapted=False)
    assert pair["adapted"]["spans"] == live.predict(**seq_inputs)["spans"]
    from .refine_diagnose import inspect_bio
    diagnostic = inspect_bio(tagger, SplitData(root, "test", limit=2))
    assert diagnostic["counts"]["rows"] == 2
    assert all(diagnostic["first_prompt"].values())
    assert sum(map(sum, diagnostic["confusion_gold_by_predicted"])) == diagnostic["counts"]["residues"]
    return {"real_release_tokenizer_preserves_question_before_and_after_residues": "passed",
            "uniform_first_interior_token_id_all_26_letters_and_windowed_alignment": "passed",
            "tiny_flash_orientations_windows_and_live_cached_parity": "passed",
            "unchanged_base_logits_bitwise": "passed"}


def self_check(source_dir=None):
    torch.set_num_threads(1)
    _decoder_check()
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        results = {"interval_dp_matches_exhaustive_search": "passed", "null_and_nonfinite_checks": "passed",
                   "structured_span_likelihood_and_decoder_match_enumeration": "passed",
                   **_train_check(root)}
        if source_dir:
            results.update(_release_check(root, source_dir))
        return results


class RefinedChecks(unittest.TestCase):
    def test_refined_pipeline(self):
        self_check()


if __name__ == "__main__":
    unittest.main()
