# Clairic Flash protein-localization study

On the sealed audit of **564 questions across 11 held-out protein groups**, the selected Flash readout reached **0.487 mean residue F1**, compared with **0.166** for unchanged public Flash. The paired gain was **0.322**, with a 95% protein-group bootstrap interval of **0.234–0.453**. It matched every annotated boundary on **41/564 questions (7.3%)**. The separate direct LoRA improved mean residue F1 to **0.217** and matched **11/564** exactly.

## Same questions, same coordinates

| Split | Questions | Public Flash F1 | Direct LoRA F1 | Flash readout F1 | Readout exact | Public exact |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Train | 8,832 | .118 | .242 | .837 | 51.1% | 0.01% |
| Iteration test | 778 | .065 | .133 | .337 | 6.8% | 0% |
| Held-out validation | 848 | .087 | .227 | .522 | 8.0% | 0% |
| Sealed audit | 564 | .166 | .217 | .487 | 7.3% | 0% |
| Learner-worded development challenge | 96 | .117 | .138 | .263 | 5.2% | 0% |

F1 is the arithmetic mean of each question's residue-set F1. A partially overlapping interval earns partial credit. Exact accuracy requires the entire set of endpoints and distinguishes adjacent annotated instances. All models used the full sequence and question without annotations as input. Train, iteration, validation and audit each have complete paired coverage. The learner challenge rephrases 96 existing development assertions and provides a separate wording comparison. [Complete paired results and confidence intervals](release_metrics.json) · [Frozen checkpoint choice](selection.json)

The final readout's audit residue IoU was **.429** and pooled residue F1 was **.826**. Public Flash reached **.146** and **.726**, respectively. Direct LoRA reached **.180** and **.161**. Direct LoRA improves the per-question mean while losing pooled coverage on long features. Both summaries matter because labels vary from a single residue to long intervals. On the audit, 81 readout outputs and 441 public Flash outputs were empty.

## What remains difficult

| Audit answer shape | Questions | Readout mean F1 | Complete exact |
| --- | ---: | ---: | ---: |
| One extended interval | 254 | .788 | 10.6% |
| One residue | 102 | .137 | 13.7% |
| Several intervals or isolated residues | 208 | .291 | 0.0% |
| Of these, several isolated residues | 94 | .167 | 0.0% |

The three main shape rows partition the audit. The last is a subset. For the 390 gold/predicted interval pairs where the counts matched, mean absolute start/end errors were 40.2/40.5 residues. Cases with a different interval count are ineligible for that boundary statistic. All benchmark questions have positive annotations, so the benchmark cannot estimate false-positive rates on unanswerable questions. The web app's curated negative-question checks address specific product cases. [Audit score breakdown](readout/audit/refine_slices.json) · [Audit predictions for every question](readout/audit/predictions.jsonl)

For the same 96 development targets, the readout's mean F1 fell from **.374 on original wording to .263 on conversational wording**. The paired difference was −.111 with a 95% group bootstrap interval of −.188 to −.040. Exact-set accuracy fell from 9.4% to 5.2%. These are 62 proteins in 18 groups, with individually written questions and unchanged biological labels. A wording change can move the model's predicted boundaries. The voice explorer first asks the trained readout to locate an open-ended biological site. It labels its output as an estimate and can look up evidence about those residues. When the study decoder abstains, the live viewer can show the strongest nonempty model prediction as a tentative estimate. The standard decoder produced the audit scores reported here. An annotation overlapping a prediction establishes where the two coincide. A functional interpretation requires evidence for that specific claim. [Learner benchmark](../language/README.md)

## What was trained

- **Public Flash** used the unmodified published System One runtime with an indexed sequence and a typed coordinate output. Native errors and empty results count toward every denominator. The separately evaluated unchanged BIO text-list head returned empty answers on all 778 iteration questions. The main comparison uses the public runtime.
- **Direct LoRA** adapted the final four MLP layers, selected attention projections and the released text-list head with 2,402,304 trainable parameters. It saw all 8,832 training questions for one epoch. The matched input prompt, residue-position decoder and unadapted weight path are retained. A pilot used 768 training examples. A plain rank-16 trial used an earlier 8,800-row training build and reached .102 iteration F1. [LoRA weights](../models/residue-flash-lora/adapter.safetensors) · [Run summary](trials/deep/training_summary.json)
- **Selected readout** froze all 9B Flash backbone weights. It learned 2,128,009 parameters over the backbone's forward and reversed sequence representations, conditioned on a separately encoded question. It predicts residue occupancy, boundaries, single sites and answer shape. Thirty-two epochs used cached backbone activations. Epoch 9 was selected on development. A separately fitted structured endpoint readout reached .318 iteration F1 against .337 for the selected model. [Readout weights](../models/residue-flash-readout/adapter.safetensors) · [Checkpoint manifest and hash](../models/residue-flash-readout/adapter.json) · [Epoch history](trials/readout/epochs.json)

Source annotations, coordinates, accession, group and family are excluded from model inputs. The product's fast grounded Flash path intentionally sees the verified catalog and is evaluated separately. Neither product conversation APIs nor API-billed model judging was used to create the study's labels or score predictions.

## Split and uncertainty

The release has 4,416 training assertions, 389 iteration assertions, 424 validation assertions and 282 audit assertions. Each assertion has two question phrasings. Protein aliases, exact sequences, close full-length matches, UniRef50 memberships and available source/family groups are kept together. Training uses the 165 training groups. The iteration split has 20 groups, validation 15 and audit 11. The positive-label collection is dominated by Swiss-Prot and covers a limited selection of educational protein families. An unannotated position has unknown biological status.

The release selected weights using only development results. Validation and audit were scored with the pinned checkpoints. Differences are computed on identical row IDs and biological targets, with 10,000 seeded bootstrap draws resampling whole held-out groups. This keeps paraphrases and related proteins together. Intervals describe between-group uncertainty in this sample. The 11 audit groups limit inference about new protein families. The split isolates the adaptation and model-selection data. Cloudflare has not published the full training corpus for the underlying checkpoint, so prior exposure during pretraining cannot be assessed. [Metric reconstruction](release_summary.py) · [Split and source manifest](../datasets/standardized/manifest.json)

## Compute cost

Modal posted **$23.16** for model staging, training and evaluation. The deployed inference service added **$0.10**, bringing the posted project total to **$23.26** through 13:00 UTC on December 5. The training budget was $200. Inference scales to zero between requests. [Provider billing breakdown](billing.json)

## Reproduction

Clairic Flash release `36ad68b999560f56b57ef16a22180f8cb83c6d77` was staged from the public checkpoint. The CUDA image and study jobs are in [compute/experiment.py](../compute/experiment.py). `training.run train` fits direct LoRA. `training.refine_cache` prepares frozen Flash features. `training.refine train` fits the readout. `training.refine evaluate` runs paired predictions. The immutable adapter and selected decoder are sufficient for serving, together with the pinned public Flash weights and repository code. The paired report can be regenerated without a GPU with `python3 experiments/release_summary.py`. [Pinned Flash release](https://huggingface.co/Cloudflare/clairic-flash/tree/36ad68b999560f56b57ef16a22180f8cb83c6d77)
