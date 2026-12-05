# Flash residue localization

This package trains a LoRA adapter on the original Cloudflare/clairic-flash release, revision
`36ad68b999560f56b57ef16a22180f8cb83c6d77`. All model execution is local to the provisioned
GPU. The loader checks the four backbone shards and the separate typed head against their published
Git LFS SHA-256 digests. The backbone index contains 19,306,216,416 tensor bytes. The head
file is another 261,485,564 bytes. [Release files](https://huggingface.co/Cloudflare/clairic-flash/tree/36ad68b999560f56b57ef16a22180f8cb83c6d77)

## GPU environment

Use Linux x86_64, Python 3.11 or 3.12, and a CUDA-enabled PyTorch build on an H100. Install
`training/requirements.txt` for training, adapter serving and the matched evaluation. Full
evaluation also needs `training/requirements-native.txt`, which includes Cloudflare's pinned
runtime dependencies and CUDA 13 FlashInfer wheels. The optional accelerated Gated DeltaNet
kernels are included in the release requirements. Core training can use the Transformers
PyTorch implementation. [Release requirements](https://huggingface.co/Cloudflare/clairic-flash/blob/36ad68b999560f56b57ef16a22180f8cb83c6d77/requirements.txt)

The parent stages the complete pinned snapshot on the GPU volume, including the tokenizer,
processor, chat template, runtime Python, head and all shards. Pass that directory as
`--model-dir`. An existing Hugging Face cache snapshot directory also works. For reference,
the parent's remote staging call is `snapshot_download("Cloudflare/clairic-flash", revision="36ad68b999560f56b57ef16a22180f8cb83c6d77")`.

## First run

The commands below run from the repository root. `FLASH_DIR` is the staged snapshot,
`DATA_DIR` contains the four standardized gzip files, and `RUN_DIR` is a fresh output directory
on persistent storage. The first 16-example run fits four optimizer updates with at most one
window's activations live at a time. Its H100 wall time has not been measured.

```sh
python -m training.run self-check
python -m training.run self-check --source-dir "$FLASH_DIR"
python -m training.run train --model-dir "$FLASH_DIR" --data-dir "$DATA_DIR" \
  --output-dir "$RUN_DIR" --limit 16 --grad-accum 4 --save-every 1
python -m training.run evaluate --model-dir "$FLASH_DIR" --adapter-dir "$RUN_DIR" \
  --data-dir "$DATA_DIR" --output-dir "$RUN_DIR/test-8" --split test --limit 8
```

For a larger experiment, use a fresh training directory. The defaults are 256 uniformly sampled
training rows, seed 17, one epoch, accumulation over four examples, and rank 16. Use
`--limit all` to stream the entire split. The training entry point opens only `train.jsonl.gz`
and validates every row's declared split. The readout supports empty answers even in a training
corpus containing only positive examples.

Each completed checkpoint stores the adapter, optimizer, RNG states and row cursor. To stage a run,
set `--max-steps 4` on the first call. Re-run the same training arguments with `--resume` and
a larger step cap, or omit the cap to finish the planned epochs. A changed dataset digest,
sample seed, architecture or training schedule requires a fresh run. Evaluation resumes in the
same output directory with `--resume`. Use a different output directory for each split and
variant set. Reserve `audit` for the final assessment. `python training/run.py` also works.

## What the comparisons measure

| Prediction key | Weights and extraction method |
| --- | --- |
| `base` | Original Flash backbone and original lexical typed head. Cloudflare's text-list encoder and BIO tag logits on one token per residue. |
| `adapted` | Same backbone, head, prompt, windows and BIO decoder. LoRA is enabled on the final backbone MLP down projection and the existing tag query and key projections. |
| `native` | A separate load of the original weights through Cloudflare's public `load_release_model` and `systemone`. A typed nullable text field returns structural coordinates from an indexed sequence. |

The reported paired delta is `adapted − base`. The public extraction result is a separate
reference. `--paired-only` explicitly selects the first two columns on a core-only image.
Full evaluation holds two backbone instances on the GPU so the released inference kernels
and their caches stay isolated from the adapter. Both loaders select SDPA. Cloudflare's
public runtime constructs grammar-constrained autoregressive tasks for ordinary text fields.
Other field types can use the separate typed head. [Release loader](https://huggingface.co/Cloudflare/clairic-flash/blob/36ad68b999560f56b57ef16a22180f8cb83c6d77/clairic_model.py) · [Public field routing](https://huggingface.co/Cloudflare/clairic-flash/blob/36ad68b999560f56b57ef16a22180f8cb83c6d77/clairic_runtime/ar.py)

For the matched pair, the input contains one space-separated residue per token. The code checks
the tokenizer's exact character offsets on every window. Questions go into the release's evidence
field template. The model predicts outside, begin or inside at each residue. Inference applies
the release's BIO decoder to structural residue positions. An empty list represents no answer.
Distinct adjacent segments and repeated residue strings keep separate positions. Overlapping
gold annotations supervise their union in BIO training. Exact-match evaluation retains all
distinct original intervals and reports how many examples contained overlaps. [Released BIO head and decoder](https://huggingface.co/Cloudflare/clairic-flash/blob/36ad68b999560f56b57ef16a22180f8cb83c6d77/clairic_runtime/model.py)

Sequences up to the configured window length use their full context. Longer inputs use
disjoint scoring regions with context on both sides (defaults of 1,024 residues and a 64-residue
halo). Every residue contributes once to loss and prediction. Decoding once over the assembled
BIO labels allows a span to cross a window boundary. The training loss is per-example weighted
cross entropy with outside/begin/inside weights of 1/12/4. GPU tensors use the current prompt
length and no full-vocabulary LM logits are materialized for the matched pair.

The public native request includes a position for every residue and asks for comma-separated
inclusive ranges or null. It enables `knowledge` so a coordinate string can be assembled from
separate positions in the document. Its decoder validates bounds and records raw values,
completeness and truncation for each window. Invalid native output receives zero macro credit
and is counted explicitly. It never searches for the first occurrence of a repeated substring.

## Artifacts and metrics

The training run contains `step-*/adapter.safetensors`, `adapter.json`, optimizer state,
`latest.json` and `training_summary.json`. The summary includes the actual row count, counts
by source, trainable parameter count and update norms. Service loading needs only the base
snapshot, `adapter.json` and `adapter.safetensors` from a checkpoint.

Evaluation writes one line per selected record to `predictions.jsonl` with ID, source, group,
question, gold intervals, every model's predictions and per-example scores. `metrics.json`
includes totals, sample coverage by source, sequence lengths, empty/multispan counts, overall
and per-source metrics, and paired F1 win/tie/loss counts. Counts of zero remain visible for
sources absent from a uniform subsample. Training and evaluation manifests record the digest
of the uncompressed split. Sample limits use a seeded uniform draw without replacement.

- Exact match compares sorted sets of 1-based inclusive intervals. Residue F1 and IoU
  use the union of covered positions, then average over examples. Two valid empty sets score 1.
- Boundary errors compare starts and ends in positional order on nonempty examples with equal
  segment counts. `offset_pairs` gives the denominator. Signed error is prediction minus gold.
- Micro residue F1 pools residue counts. Interrupted evaluation preserves paired rows and
  recomputes aggregates on resume.

## Service and programmatic entry points

```python
from training.fit import train
from training.inference import Localizer, evaluate

service = Localizer.load(model_dir=flash_dir, adapter_dir=run_dir)
reply = service.predict(protein_id=protein_id, sequence=sequence, question=question)
# Example response shape: {"spans": [{"start": 12, "end": 18}]}
```

Use `training.fit.train(...)` and `training.inference.evaluate(...)` with the same named
settings as the CLI. The CLI also accepts JSONL requests on stdin via `predict --model-dir DIR`
with one of `--adapter-dir RUN`, `--base`, or `--native`. Each response is
`{"spans": [...]}` in the same 1-based inclusive schema. For synchronous public native serving,
use `training.native.NativeExtractor.load(model_dir)` and call `close()` on shutdown. Invoke
synchronous models in a worker thread when the service runs an asyncio event loop.

The standard-library self-check exercises split validation, window coverage, metrics and a
torn prediction-file resume. `self-check --source-dir DIR` adds the genuine release tokenizer
and lexical head code with a tiny randomly initialized hybrid backbone. It checks all three
LoRA updates, exact restoration of unadapted logits, checkpoint reload and optimizer resumption.
This fixture yields no estimate of Flash accuracy or GPU throughput.
