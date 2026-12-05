"""Local Flash training, evaluation, inference and offline self-checks."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if not __package__:  # also support python training/run.py ...
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    __package__ = "training"

from .data import SPLITS


def limit_count(value):
    if value.lower() == "all":
        return None
    count = int(value)
    if count <= 0:
        raise argparse.ArgumentTypeError("use a positive count or all")
    return count


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("self-check", help="run CPU checks with synthetic examples")
    check.add_argument("--source-dir", help="also exercise the release tokenizer and typed head with tiny weights")
    inspect = commands.add_parser("inspect", help="verify the pinned release metadata")
    inspect.add_argument("--model-dir", required=True)
    inspect.add_argument("--metadata-only", action="store_true")
    fit = commands.add_parser("train", help="fit LoRA on train.jsonl.gz")
    evaluate = commands.add_parser("evaluate", help="save paired predictions and full-split coverage")
    predict = commands.add_parser("predict", help="read requests as JSONL from stdin and write JSONL responses")
    for command in (fit, evaluate, predict):
        command.add_argument("--model-dir", required=True, help="local pinned Flash snapshot")
        command.add_argument("--device", default="cuda")
    for command in (fit, evaluate):
        command.add_argument("--data-dir", default="datasets/standardized")
        command.add_argument("--output-dir", required=True)
        command.add_argument("--seed", type=int, default=17)
        command.add_argument("--resume", action="store_true")
    fit.add_argument("--limit", type=limit_count, default=256, help="uniform train sample size, or all")
    fit.add_argument("--epochs", type=int, default=1)
    fit.add_argument("--grad-accum", type=int, default=4)
    fit.add_argument("--lr", type=float, default=3e-4)
    fit.add_argument("--rank", type=int, default=16)
    fit.add_argument("--depth", type=int, default=1, help="number of final backbone MLP layers to adapt")
    fit.add_argument("--attention", action="store_true", help="also adapt Q, V and output on full attention layers within depth")
    fit.add_argument("--balanced-loss", action="store_true", help="equal total weight for each example’s foreground and background")
    fit.add_argument("--window", type=int, default=1024, help="maximum residues per forward pass")
    fit.add_argument("--halo", type=int, default=64, help="context residues per side of a long-sequence core")
    fit.add_argument("--save-every", type=int, default=8, help="checkpoint interval in optimizer updates")
    fit.add_argument("--max-steps", type=int, help="stop after this many total updates, including previous ones")
    evaluate.add_argument("--adapter-dir", required=True, help="training run or immutable checkpoint")
    mode = predict.add_mutually_exclusive_group(required=True)
    mode.add_argument("--adapter-dir", help="training run or immutable checkpoint")
    mode.add_argument("--base", action="store_true", help="unchanged matched BIO baseline")
    mode.add_argument("--native", action="store_true", help="unchanged public System One extraction baseline")
    evaluate.add_argument("--split", choices=SPLITS, default="test")
    evaluate.add_argument("--limit", type=limit_count, default=32, help="uniform eval sample size, or all")
    evaluate.add_argument("--paired-only", action="store_true", help="run the matched BIO pair only")
    args = vars(parser.parse_args(argv))
    cmd = args.pop("command")
    if cmd == "self-check":
        from .selfcheck import self_check
        result = self_check(**args)
    elif cmd == "inspect":
        from .release import inspect_release
        result = inspect_release(args["model_dir"], require_weights=not args["metadata_only"])
    elif cmd == "train":
        from .fit import train
        result = train(**args)
    elif cmd == "evaluate":
        from .inference import evaluate
        result = evaluate(**args)
    else:
        from .inference import Localizer
        from .native import NativeExtractor
        native = args.pop("native")
        args.pop("base")
        if native:
            args.pop("adapter_dir")
            model = NativeExtractor.load(**args)
        else:
            model = Localizer.load(**args)
        try:
            for line in sys.stdin:
                request = json.loads(line)
                print(json.dumps(model.predict(**request)), flush=True)
        finally:
            if native:
                model.close()
        return
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
