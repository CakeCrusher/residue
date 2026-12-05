"""Inspect the unchanged release BIO readout on the designated development split."""

from __future__ import annotations

from collections import Counter
from pathlib import Path

import torch

from .localization import gold_tags, tag_record, windows
from .model import FlashTagger, ModelConfig
from .refine_cache import study_split
from .storage import bind_run, run_lock, write_json


@torch.inference_mode()
def observed(tagger, sequence, question):
    parts = []
    with tagger.adapted(False):
        for w in windows(len(sequence), tagger.config.window, tagger.config.halo):
            parts.append(tagger._logits(sequence, question, w)[w.owned].float().cpu())
    logits = torch.cat(parts)
    if not torch.isfinite(logits).all().item():
        raise FloatingPointError("invalid unchanged BIO logits")
    return logits


def inspect_bio(tagger, data):
    confusion = torch.zeros(3, 3, dtype=torch.long)
    sums = torch.zeros(3, 3, dtype=torch.float64)
    totals = Counter()
    per_row = []
    question_check = None
    for row in data.rows():
        # Only these two strings cross the model boundary. Gold is joined after the
        # unchanged model has emitted scores for the whole sequence.
        logits = observed(tagger, row.sequence, row.question)
        predicted = logits.argmax(1)
        target = torch.tensor(gold_tags(len(row.sequence), row.spans))
        confusion += torch.bincount(3 * target + predicted, minlength=9).reshape(3, 3)
        sums.index_add_(0, target, logits.double())
        labels = predicted.tolist()
        counts = Counter(labels)
        active, orphan = False, 0
        for label in labels:
            if label == 1:
                active = True
            elif label == 0:
                active = False
            elif not active:
                orphan += 1
        totals.update({"rows": 1, "residues": len(labels), "outside": counts[0], "begin": counts[1],
                       "inside": counts[2], "orphan_inside": orphan, "rows_all_outside": counts[0] == len(labels),
                       "rows_without_begin": counts[1] == 0, "rows_with_orphan_inside": orphan > 0})
        detail = {"id": row.id, "positions": len(labels), "gold_spans": len(row.spans), "predicted_begins": counts[1],
                  "predicted_inside": counts[2], "orphan_inside": orphan,
                  "max_begin_minus_outside": (logits[:, 1] - logits[:, 0]).max().item(),
                  "max_inside_minus_outside": (logits[:, 2] - logits[:, 0]).max().item()}
        if len(row.spans) == 1 and row.spans[0][0] == row.spans[0][1]:
            pos = row.spans[0][0] - 1
            begin = logits[:, 1] - logits[:, 0]
            # Average rank for tied scores.
            rank = 1 + (begin > begin[pos]).sum().item() + ((begin == begin[pos]).sum().item() - 1) / 2
            detail["gold_point_begin_rank"] = rank
            totals.update({"single_site_rows": 1, "single_site_reciprocal_rank_sum": 1 / rank})
        if question_check is None:
            window = next(windows(len(row.sequence), tagger.config.window, tagger.config.halo))
            item = tagger.cm.encode_record(tagger.tokenizer, tag_record(row.sequence, row.question, window), max_length=65273)
            before = tagger.tokenizer.decode(item.input_ids[:item.input_start])
            after = tagger.tokenizer.decode(item.input_ids[item.input_start + len(item.offsets):])
            question_check = {"prefix_contains_question": row.question in before, "suffix_contains_question": row.question in after}
            offsets = [(i, i + 1) for i in range(len(labels))]
            _, decoded = tagger.cm.decode_spans(labels, offsets, row.sequence)
            unchanged = tagger.predict(row.sequence, row.question, adapted=False)
            if [(a + 1, b) for a, b in decoded] != [(s["start"], s["end"]) for s in unchanged]:
                raise AssertionError("diagnostic argmax decode differs from unchanged FlashTagger.predict")
        per_row.append(detail)
    means = [((sums[i] / confusion[i].sum()).tolist() if confusion[i].sum() else None) for i in range(3)]
    sites = totals["single_site_rows"]
    mrr = totals.pop("single_site_reciprocal_rank_sum", 0.0) / sites if sites else None
    return {"label_order": ["outside", "begin", "inside"], "counts": dict(totals),
            "confusion_gold_by_predicted": confusion.tolist(), "mean_logits_by_gold_tag": means,
            "single_site_begin_mean_reciprocal_rank": mrr, "first_prompt": question_check, "examples": per_row}


def diagnose(data_dir, model_dir, output_dir, *, limit=64, seed=17):
    data = study_split(data_dir, "test", limit, seed)
    tagger = FlashTagger.load(model_dir, ModelConfig())
    identity = {"repo": tagger.repo, "revision": tagger.revision, "data": data.manifest(),
                "mode": "unchanged lexical BIO", "diagnostic_version": 1}
    out = Path(output_dir)
    with run_lock(out):
        bind_run(out, identity, resume=False)
        result = inspect_bio(tagger, data)
        write_json(out / "bio_diagnostics.json", {"run": identity, **result})
    return {k: v for k, v in result.items() if k != "examples"}
