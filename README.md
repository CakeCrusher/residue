# Residue

Ask a question about a protein and watch the structure move. Residue is a voice-guided 3D explorer for people who are new to biology. Choose green fluorescent protein, insulin, calmodulin, or carbonic anhydrase II. Turn on the microphone and ask something in your own words, like “Where does the green light come from?”

[Open the live demo](https://residue-protein-studio.noemica.workers.dev/) · [Presentation](https://residue-protein-studio.noemica.workers.dev/pitch/) · [Model study and downloads](https://residue-protein-studio.noemica.workers.dev/study/)

![Green fluorescent protein in the Residue explorer](qa/results/explorer-desktop.jpg)

## What we built

GPT Live teaches while the visitor explores a measured protein structure. Every 400 ms, the browser checks for new words from either speaker. Jev decides whether a visual would help. The protein localizer then reads the question and the complete amino acid sequence and predicts one or more residue ranges. All ranges from one prediction appear together. Each stretch has a color that follows it through small refinements. GPT Live receives the same colors and residue numbers shown in the 3D and sequence views. The camera holds through an explanation and eases to a new region when there is enough evidence of a change in subject. Recently selected positions take stronger evidence to replace. GPT Live receives the updated view silently, so it can explain exactly what the visitor is looking at. The viewer can also check a selection against UniProt and the Protein Data Bank. [Try a three-color selection](https://residue-protein-studio.noemica.workers.dev/?protein=P42212&range=23,26-28,65) · [Voice test and results](qa/results/live-highlight-colors.json)

We trained a 2.13-million-parameter readout on Modal using the frozen 9B Cloudflare Clairic Flash backbone. We assembled 11,022 labeled questions, grouped related proteins before splitting, and selected the checkpoint on the development split. The deployed model can point beyond the annotated examples.

## How much did training help?

| Sealed audit · 564 questions from 11 held-out protein groups | Mean residue F1 |
| --- | ---: |
| Unmodified Clairic Flash | 0.166 |
| Direct LoRA fine-tuning | 0.217 |
| Clairic Flash with our trained readout | **0.487** |

F1 scores how well the selected amino acids overlap the labeled set, averaged across questions. The readout matched every annotated boundary on 41 of 564 questions. Treat a highlighted region as a prediction. [Evaluation and limitations](experiments/REPORT.md) · [Weights](models/residue-flash-readout) · [Labeled data and attribution](datasets/standardized/manifest.json)

## Run it

These commands start the viewer from the repository root with Node.js 22.12 or newer.

```sh
npm --prefix web ci
npm --prefix web run dev
```

Open the local URL printed by Vite for the molecular viewer. For voice and inference, build the frontend and start the Cloudflare Worker from `web/` with `wrangler dev`. Configure `OPENAI_API_KEY`, `TYPESAFE_API_KEY`, `TUNED_URL`, and `TUNED_SECRET` as Worker secrets in your own environment.

The browser and Worker tests run with `node --test --test-concurrency=1 web/test/*.mjs`. The paired evaluation can be recomputed from the published predictions on a CPU with `python3 experiments/release_summary.py`. [Training and inference](training/README.md) · [Modal serving code](compute/serve.py) · [Structure sources](structures/README.md)
