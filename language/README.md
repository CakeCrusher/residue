# Paired learner-wording benchmark

This iteration-test benchmark measures how a span model responds when a learner asks for the same annotation in different words. Each of the 96 assertions has one original question and one individually written conversational question on the same full protein sequence. The 96 pairs cover 62 proteins and all 18 eligible test groups.

| File | Rows | Use |
| --- | --- | --- |
| [Learner test questions](../datasets/learner/test.jsonl.gz) | 96 | Score the conversational wording |
| [Paired original test questions](../datasets/learner/paired_original/test.jsonl.gz) | 96 | Score the original wording on exactly the same targets |
| [Optional train-only wording](../datasets/learner/train.jsonl.gz) | 240 | Add one wording each for 240 existing training assertions on 217 proteins in 127 groups |
| [Manifest](../datasets/learner/manifest.json) | | Input and output hashes, counts by source, kind, group, taxon and answer shape, template use and overlap checks |

The gzip files use the standardized JSONL row format for the study's `SplitData` loader. Pass the desired gzip file wherever the standardized split file is used. The test files have identical row order. Join them by `provenance.assertion_id`. For prediction files keyed by question ID, the learner row's `provenance.wording.original_question_id` is the paired original's `id`. Use only the question and sequence as model input.

## Coverage and sampling

| Annotation kind | Test assertions | Optional train assertions |
| --- | --- | --- |
| Active site or signature match | 18 | 28 |
| Processing | 18 | 36 |
| Secondary structure | 18 | 32 |
| Modification | 18 | 28 |
| Domain | 14 | 26 |
| Binding | 6 | 36 |
| Topology | 3 | 22 |
| Motif | 1 | 8 |
| Disulfide bond | 0 | 8 |
| Repeat | 0 | 16 |

Eligibility uses the upstream Arabidopsis, baker's yeast, food-grain and food-plant cohorts plus the listed human actins, fibrillar collagens and alpha-crystallins. The challenge includes 56 plant, 23 yeast and 17 human structural-protein assertions. The eligible test pool has 341 distinct assertions. The challenge includes all eligible binding, topology and motif assertions and all five ProLoc signature matches. In total, 91 challenge annotations come from Swiss-Prot and five from ProLoc. Kind and source counts describe this deliberately balanced selection.

The seed is `learner-spans-v1/20261205`. The original control for each assertion is the lexicographically smallest source question ID. Selection fills fixed kind-by-source quotas, starting with the smallest ratio of available assertions to quota. Within each stratum, it favors underrepresented feature subtypes and groups, then considers overall group use, protein use, answer shape and taxon. A seeded SHA-256 digest of the split and assertion ID breaks ties. A single sequence can contribute multiple assertions, each with a different complete set of intervals. [Selection procedure and quotas](selection.py)

The challenge has 25 single-residue answers, 46 single-range answers, 11 sets of residue positions, 13 sets of ranges and one answer combining positions and ranges. A ProLoc active-site signature asks for the full InterPro match. A Swiss-Prot active-site role asks for the residues assigned that role. Named domains keep their feature labels, and chloroplast and thylakoid transit peptides keep their distinct targeting annotations. Nineteen questions mention a taxon from the protein record and carry a `taxon_mention` tag.

## Wording and biological provenance

The 96 learner questions were written individually in this subscription Codex session and checked against their source questions, labels and answer shapes. The frozen wording file records both source IDs. The 240 optional training rows use 55 Codex-authored templates filled deterministically from training annotations. They produce 181 distinct question texts. The same wording can occur on different training proteins. When adding these rows to training, sampling an assertion before choosing a wording can preserve the study's original assertion weights. [Frozen challenge wording](challenge.jsonl) · [Training templates](training.py)

Each rewrite has a new question ID. Its `provenance.wording.method` is `individually_authored_codex` or `deterministic_template`. Template rows also record `template_id`. The original question was constructed by the upstream standardization pipeline. The biological evidence comes from the source record. Every row retains its original accession, sequence, source, group, split, kind, feature, assertion ID, evidence and ordered intervals. Offsets are one-based and inclusive. A span from `a` to `b` selects `sequence[a-1:b]`. The native features preserve adjacent instances and disulfide pairings. The scored disulfide spans are individual cysteine endpoints. An unlisted position has unknown biological status.

UniProtKB/Swiss-Prot feature annotations and UniRef50 memberships are credited to the UniProt Consortium. ProLoc v2 is credited to Peishuo Liu, Jiaxin Fan, Mianzhi Pan and Jianbing Zhang. Its rows retain the native sample and cluster, InterPro identifier and matched interval. The upstream pipeline identifies these resources as CC BY 4.0. This release selects assertions and adds educational wording. [UniProt attribution](https://www.uniprot.org/help/license) · [ProLoc v2](https://zenodo.org/records/20740242) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

## Paired measurement

1. Run the same frozen checkpoint, sequence windowing, decoder and threshold on both test files. Express predictions on the full reference sequence. Require one prediction per question ID, and distinguish a missing prediction record from an explicit empty prediction. Report paired coverage.
2. For each assertion, score exact agreement with the complete set of annotated intervals. Report original and learner exact-set accuracy and the **drop in percentage points**, calculated as 100 times the mean of original correctness minus learner correctness across the 96 pairs. Also give counts of originally correct answers lost and originally incorrect answers recovered.
3. For partial credit, compute exact-interval F1 per assertion as twice the number of matching intervals divided by the total number of predicted and annotated intervals. Average over assertions and take the same paired difference. Two collagen modification questions supply 251 of the 460 target intervals, so pooling all intervals gives those two questions over half the target weight.
4. For uncertainty, bootstrap the 18 original protein groups with replacement, keeping every pair in a sampled group together with its multiplicity. Recompute the paired drop for each of 10,000 draws and report the 2.5th and 97.5th percentiles. Show pair counts with breakdowns by kind, answer shape, and optionally taxon mention. The single motif question and five ProLoc examples support descriptive reporting. For an augmentation comparison, repeat this paired analysis at each checkpoint.

## Reproduction

From the repository root, rebuild and then verify the saved artifacts with Python's standard library.

```sh
python3 -B language/build.py
python3 -B language/build.py --check
```

The only biological inputs are `datasets/standardized/train.jsonl.gz` and `datasets/standardized/test.jsonl.gz`, pinned by compressed-file SHA-256. The builder also uses the local source scope and coordinate definitions. Verification recomputes both original IDs from their content, reconstructs the original record from every rewrite, compares all fields, checks intervals against native feature locations, and reopens each gzip. Train/test isolation checks cover the eligible parts of both input splits and the two derived wording sets. They compare IDs, accessions and aliases, full sequences, exact sequence/interval targets, assertion IDs, groups, UniRef50 memberships and native ProLoc clusters. The manifest records zero overlaps on every check and zero verbatim challenge questions in the eligible originals or the optional training wording.
