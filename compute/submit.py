"""Submit a single durable study call and return its service handle immediately."""

import argparse
import json
import os
from pathlib import Path

import modal


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--record", type=Path, required=True)
    parser.add_argument("--native", action="store_true")
    parser.add_argument("arguments", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    cli = args.arguments[1:] if args.arguments[:1] == ["--"] else args.arguments
    if not cli or args.record.exists():
        parser.error("Specify a training command and a fresh local record path")
    if args.native:
        os.environ["RESIDUE_NATIVE"] = "1"
    from .experiment import app, paired_job

    with modal.enable_output(), app.run(detach=True):
        call = paired_job.spawn(cli)
        record = {"app": app.app_id, "call": call.object_id, "arguments": cli}
        args.record.parent.mkdir(parents=True, exist_ok=True)
        args.record.write_text(json.dumps(record, indent=2) + "\n")
        print(f"Submitted {call.object_id} to {app.app_id}", flush=True)


if __name__ == "__main__":
    main()
