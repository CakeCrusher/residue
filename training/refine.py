"""Fit and serve the refined frozen-Flash residue localizer on the standardized study."""

from __future__ import annotations

import argparse
import json
import sys

from .data import SPLITS


RECIPE = """Run from the project root in the existing single-H100 image. Use the study volume
for data, cached activations and checkpoints. The parent starts the jobs. All model
access is local to the pinned release. The CPU self-check accepts the source-only copy.

python -m training.refine self-check --source-dir .work/flash-source
DATA=/study/data/release
FLASH=/study/models/clairic-flash
CACHE=/study/cache/flash-refine-v1
RUN=/study/runs/refine-w128-s17

1. Build the shared input cache on one H100. Train has 1,328 distinct sequences and
1,056 distinct questions across 8,832 rows. Sequence activations cost 16,384 bytes
per unique residue. The 394,542 distinct train-sequence residues use 6.02 GiB.
Each orientation is computed once per sequence. The cache command verifies release
weights and dataset hashes. Repeating the identical command fills missing entries.

python -u -m training.refine_cache --model-dir "$FLASH" --data-dir "$DATA" --cache-dir "$CACHE" --splits train test

For a matched prompt ablation use a separate uniform-token cache. All 61 nonempty
pilot LoRA outputs began at residue 1. In the released tokenizer, a bare initial
letter differs from the whitespace-prefixed interior letter for every supported
ASCII residue symbol. The v2 prompt uses a leading space before every residue
in the adapted sequence encoder. Then rerun the same head settings and data seed
using this cache and a fresh output directory. The unchanged paired comparator
always retains the original prompt.

python -u -m training.refine_cache --uniform-tokens --model-dir "$FLASH" --data-dir "$DATA" --cache-dir "${CACHE}-uniform" --splits train test
python -m training.refine inspect-trace --predictions experiments/pilot/paired-128/predictions.jsonl --data-dir datasets/standardized --original-data-dir .work/pilot-data

2. Fit the readout for a planned 32 epochs. A quick execution check can add
--stop-after 2. Continue that run using the identical command with --resume and
remove --stop-after. Completed-epoch checkpoints include AdamW state, seed state,
and the selected decoder. An interrupted epoch is replayed. Keep the source and
software versions fixed when resuming. Head fitting loads the feature bank once.
For a smaller memory footprint use --placement cpu or lower --batch-tokens.
Token budgets must accommodate the longest individual input in the selected splits.

python -u -m training.refine train --data-dir "$DATA" --cache-dir "$CACHE" --output-dir "$RUN" --epochs 32 --seed 17

3. A matched second trial adds an ordered single-span likelihood and a fourth
answer form. Use the same seed, dataset, feature cache and development sample.
Default width 128 trains 2,128,009 parameters; the structured variant trains
2,128,138. Both freeze all Flash parameters. A wider trial can use --width 192
--dropout 0.18 --lr 0.0005 --rank-weight 0.50 --seed 29 in its own directory.

python -u -m training.refine train --structured --data-dir "$DATA" --cache-dir "$CACHE" --output-dir "${RUN}-structured" --epochs 32 --seed 17

The measured 32-epoch readout used --batch-tokens 4096 --selection-batch-rows 24.
The measured structured trial used --epochs 24 --batch-tokens 8192
--selection-batch-rows 24. Their evaluation always served one request at a time.
Fresh runs select with --selection-batch-rows 1 to match the serving calculation.

The optional point-set trial addresses the observed single-site routing of many
multi-singleton questions. It learns query-dependent residue-letter probabilities
from training labels and a residue-wise estimate of set size. At inference it
combines predicted count and residue evidence, and permits an empty answer. It
adds 3,354 parameters at width 128 and can use the completed original feature cache.

python -u -m training.refine train --point-sets --data-dir "$DATA" --cache-dir "$CACHE" --output-dir "${RUN}-pointsets" --epochs 32 --seed 17

4. Compare on the official test/iteration split (778 rows). Four fixed decoder
settings are assessed at each epoch. The checkpoint selection score weights
overall macro residue F1 55%, overall exact 20%, single-site exact 15% and
disjoint F1 10%. This is an optimization score. See the individual measures
and denominators in epochs.json. A run directory resolves to its selected
best.json checkpoint. Use an immutable step directory to pin a specific epoch.

python -u -m training.refine evaluate --model-dir "$FLASH" --adapter-dir "$RUN" --data-dir "$DATA" --split test --cache-dir "$CACHE" --output-dir "${RUN}-paired-iteration"

An optional 64-row development diagnostic measures raw unchanged BIO tag counts,
orphan I tags, begin margins, and the rank of the gold single site. The first row
also checks prompt retention and verifies exact agreement with original base decoding.

python -u -m training.refine diagnose --model-dir "$FLASH" --data-dir "$DATA" --output-dir /study/runs/refine-bio-diagnostic --limit 64

The unchanged comparator calls FlashTagger.predict(adapted=False). Its base prompt,
windowing and original decoder are preserved. The adapted arm uses its frozen
two-direction Flash encoder and the trained readout. Only one verified backbone is
resident. Omit --cache-dir to recompute adapted features live. Paired predictions,
full metrics, and per-form scores go to predictions.jsonl, metrics.json and
refine_slices.json. Empty results and boundary-error denominators are explicit.

5. After selecting the trial and checkpoint on iteration data, set LOCKED to its
exact step directory (shown in best.json). Run the held-out validation and sealed
audit once under the locked settings. The default live path needs no extra cache.
These commands are for the final assessment. Test-loop tuning uses neither split.

python -u -m training.refine evaluate --model-dir "$FLASH" --adapter-dir "$LOCKED" --data-dir "$DATA" --split validation --final --output-dir "${RUN}-final-validation"
python -u -m training.refine evaluate --model-dir "$FLASH" --adapter-dir "$LOCKED" --data-dir "$DATA" --split audit --final --output-dir "${RUN}-final-audit"

6. Serve the selected adapter on established study requests with the same JSONL
schema as the original service. Each request has protein_id, sequence and question.
Only sequence and question enter the readout. Each response has a spans list in
1-based inclusive coordinates. An empty list is a valid answer. The positive-only
reference corpus does not establish absent-site specificity. A single-span path
cannot represent overlapping gold intervals simultaneously. Scoring retains them.

python -u -m training.refine predict --model-dir "$FLASH" --adapter-dir "$LOCKED" < requests.jsonl

The programmatic entry points are training.refine_train.train,
training.refine_service.evaluate and training.refine_service.RefinedLocalizer.load.
The serving checkpoint needs adapter.json and adapter.safetensors plus the local
Flash release. Live service requests do not require a dataset or feature cache.
"""


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("recipe", help="print cache, training, development, final evaluation and serving commands")
    trace = commands.add_parser("inspect-trace", help="measure saved development predictions and first-position concentration")
    trace.add_argument("--predictions", required=True)
    trace.add_argument("--data-dir", required=True)
    trace.add_argument("--original-data-dir", help="verify original split digest and complete matching sequences")
    fit = commands.add_parser("train", help="fit the new readout on cached genuine Flash activations")
    fit.add_argument("--data-dir", required=True)
    fit.add_argument("--cache-dir", required=True)
    fit.add_argument("--output-dir", required=True)
    fit.add_argument("--seed", type=int, default=17, help="initialization, dropout and batch order")
    fit.add_argument("--data-seed", type=int, default=17, help="fixed uniform selection for sample limits")
    fit.add_argument("--train-limit", type=int, help="default all train rows")
    fit.add_argument("--dev-limit", type=int, help="default all test/iteration rows")
    fit.add_argument("--epochs", type=int, default=32)
    fit.add_argument("--stop-after", type=int, help="stop after this many completed epochs of the planned schedule")
    fit.add_argument("--lr", type=float, default=8e-4)
    fit.add_argument("--decay", type=float, default=0.02)
    fit.add_argument("--rank-weight", type=float, default=0.35)
    fit.add_argument("--structured", action="store_true",
                     help="add ordered endpoint likelihood and a learned single-interval decoding mode")
    fit.add_argument("--point-sets", action="store_true",
                     help="train question-conditioned residue-letter scores and cardinality-calibrated sets of points")
    fit.add_argument("--width", type=int, default=128)
    fit.add_argument("--blocks", type=int, default=5)
    fit.add_argument("--dropout", type=float, default=0.12)
    fit.add_argument("--batch-rows", type=int, default=24)
    fit.add_argument("--batch-tokens", type=int, default=4096)
    fit.add_argument("--selection-batch-rows", type=int,
                     help="default 1 for service parity; use 24 to reproduce initial batched selection")
    fit.add_argument("--placement", choices=("auto", "device", "cpu"), default="auto",
                     help="where to keep the shared BF16 feature tensors during head fitting")
    fit.add_argument("--resume", action="store_true")
    ev = commands.add_parser("evaluate", help="paired unchanged Flash and saved readout on the same rows")
    diag = commands.add_parser("diagnose", help="inspect unchanged BIO logits on test/iteration rows")
    diag.add_argument("--model-dir", default="/study/models/clairic-flash")
    diag.add_argument("--data-dir", required=True)
    diag.add_argument("--output-dir", required=True)
    diag.add_argument("--limit", type=int, default=64)
    diag.add_argument("--seed", type=int, default=17)
    serve = commands.add_parser("predict", help="read requests from stdin and return one spans object per line")
    for command in (ev, serve):
        command.add_argument("--model-dir", default="/study/models/clairic-flash")
        command.add_argument("--adapter-dir", required=True, help="run with best.json or immutable step directory")
    ev.add_argument("--data-dir", required=True)
    ev.add_argument("--output-dir", required=True)
    ev.add_argument("--split", choices=SPLITS, default="test")
    ev.add_argument("--limit", type=int, help="default the complete requested split")
    ev.add_argument("--seed", type=int, default=17)
    ev.add_argument("--cache-dir", help="optional prepared features for the adapted arm only; default live")
    ev.add_argument("--resume", action="store_true")
    ev.add_argument("--final", action="store_true", help="evaluate locked checkpoint on held-out validation or sealed audit")
    check = commands.add_parser("self-check", help="offline CPU checks with small in-memory test features")
    check.add_argument("--source-dir", help="also run the released tokenizer and a tiny Flash architecture fixture")
    args = vars(parser.parse_args(argv))
    command = args.pop("command")
    if command == "recipe":
        print(RECIPE)
        return
    if command == "train":
        from .refine_train import train
        result = train(**args)
    elif command == "inspect-trace":
        from .refine_metrics import inspect_trace
        result = inspect_trace(**args)
    elif command == "diagnose":
        from .refine_diagnose import diagnose
        result = diagnose(**args)
    elif command == "evaluate":
        from .refine_service import evaluate
        result = evaluate(**args)
    elif command == "self-check":
        from .test_refine import self_check
        result = self_check(**args)
    else:
        from .refine_service import RefinedLocalizer
        service = RefinedLocalizer.load(**args)
        for line in sys.stdin:
            print(json.dumps(service.predict(**json.loads(line)), allow_nan=False), flush=True)
        return
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
