# Protein localization corpus

The four compressed UTF-8 JSONL files live in `datasets/standardized/`. Use `train` for fitting, `test` for iteration, `validation` for held-out validation and `audit` for a sealed final evaluation. The manifest gives the counts, feature frequencies, source permissions and SHA-256 digests for this release.

## Reproduce the release

Run from the project root with Python 3.9 or later on macOS or Linux. Building and verifying use the Python standard library and the local source snapshots.

```sh
python3 data_pipeline/build.py
python3 data_pipeline/verify.py
```

Run `python3 -m unittest discover -s data_pipeline` for the repeat, disulfide, catalytic-role and modification regression cases.

If the cache needs to be restored, run `python3 data_pipeline/fetch_sources.py restore`. It uses the committed source lock and the official public data services. It checks the content digest before publishing each recovered input. Retain `.work/data-cache/` with the release for long-term replay. A later upstream revision can require the original cached bytes. The original ProLoc files and worked examples are project inputs under `datasets/`.

To prepare a new release, populate its public sources and explicitly update the lock.

```sh
python3 data_pipeline/fetch_sources.py reviewed
python3 data_pipeline/fetch_sources.py proloc-members
python3 data_pipeline/fetch_sources.py controls
python3 data_pipeline/fetch_sources.py evidence
python3 data_pipeline/fetch_sources.py clusters
python3 data_pipeline/build.py --update-lock
python3 data_pipeline/verify.py
```

The acquisition script scopes UniProt queries to the taxon and accession lists in `scope.py`. It stores the public source files, query receipts and UniRef membership table in `.work/data-cache/`. The default build replays only the locked inputs. It uses stable row ordering, zero-timestamp gzip headers and whole-group split assignments.

## Read a row

`sequence` is the complete source reference. For each `{"start": a, "end": b}`, the corresponding Python slice is `sequence[a - 1:b]`. A singleton selects one residue. Each separately annotated instance retains its own boundaries, including neighboring instances. The native feature records preserve individual bond pairings and repeated domain names. Questions always have positive source evidence.

Each `id` identifies a question phrasing. `provenance.assertion_id` links alternative phrasings of the same biological answer. For metrics over distinct annotations, aggregate by this field. `group` is the unit of split isolation.

Row size includes the complete UTF-8 JSON object and its line ending. Medians below refer to this standardized release. The original ProLoc source has 407,986 records before cohort, coordinate and evidence checks.

| Source | Questions | Median row bytes | Median sequence length | Row byte range |
| --- | ---: | ---: | ---: | ---: |
| Swiss-Prot | 10,968 | 1,329 | 269 | 857–18,940 |
| ProLoc | 46 | 1,538.5 | 393 | 1,369–1,937 |
| MaveDB | 4 | 3,308 | 237 | 3,162–3,437 |
| M-CSA | 2 | 1,371.5 | 260 | 1,361–1,382 |
| PDBe/SIFTS | 2 | 1,038 | 110 | 1,031–1,045 |

## Source and split decisions

- **ProLoc.** The build scans all three original files and checks their published digests. Inclusion requires an eligible UniProt accession or secondary accession, an identical full sequence and a selected InterPro feature. It omits annotations whose candidate counts or native bounds leave repeat coverage ambiguous. A ProLoc site can cover a signature motif. Each row cites its native sample and cluster.
- **Swiss-Prot.** Reviewed records supply canonical coordinates for selected housekeeping, photosynthetic, food and structural proteins. The importer checks sequence length and CRC64, retains native evidence codes and groups copies of a named feature within an entry. It omits fuzzy locations and conflicting answer sets. Only residue endpoints are labeled for disulfide bonds. The supplied GFP, insulin and carbonic anhydrase examples are checked against the corresponding reviewed records.
- **Structures and assays.** The insulin example uses the two exact PDBe/SIFTS author-chain mappings for 1MSO. The GFP comparison translates the published MaveDB target, checks its offset and sequence difference against canonical GFP, and recomputes the measured Tyr-to-Phe comparison from the score table. Its row carries the measurements, variant identifiers and barcode counts. Its coordinates refer to the assay reference.
- **Isolation.** Connected components unite exact sequences, accession aliases, source clusters, family memberships and full-length near duplicates. The GFP assay and canonical reference share a component. Public worked examples stay in training or the iteration test. The lock preserves prior split assignments. If new evidence joins two previously published splits, the build withholds the entire connected component from the updated release.
