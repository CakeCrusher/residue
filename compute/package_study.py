"""Build the public study page and bounded downloads alongside the Vite assets."""
from __future__ import annotations

import html
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "web/dist"
OUT = DIST / "study"


def archive(name, files):
    destination = OUT / name
    with ZipFile(destination, "w", compression=ZIP_DEFLATED, compresslevel=6) as out:
        for path in sorted(set(files)):
            rel = path.relative_to(ROOT).as_posix()
            info = ZipInfo(rel, (2026, 12, 5, 0, 0, 0))
            info.external_attr = 0o100644 << 16
            out.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=6)
    size = destination.stat().st_size
    if size > 25 * 1024**2:
        raise ValueError(f"{name} exceeds the Workers static-asset limit")
    return f"{size / 1_000_000:.1f} MB"


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    data = ROOT / "datasets"
    report = ROOT / "experiments"
    files = list((data / "standardized").glob("*.json*"))
    files += list((data / "learner").rglob("*.json*"))
    files += [ROOT / "data_pipeline/README.md", ROOT / "language/README.md"]
    corpus_size = archive("ground-truth.zip", files)
    models = list((ROOT / "models").glob("residue-flash-*/*.json"))
    models += list((ROOT / "models").glob("residue-flash-*/*.safetensors"))
    models += list((ROOT / "training").glob("*.py")) + list((ROOT / "training").glob("*.txt"))
    models += [ROOT / "compute" / f for f in ("__init__.py", "runtime.py", "experiment.py", "stage.py", "submit.py")]
    models += [ROOT / "training/README.md", report / "selection.json", report / "REPORT.md",
               report / "release_metrics.json", report / "billing.json"]
    models.extend((report / "trials").glob("*/*.json"))
    model_size = archive("flash-adapters.zip", models)
    evaluation = [report / "release_summary.py", report / "summarize.py", report / "selection.json",
                  report / "release_metrics.json", report / "REPORT.md", report / "billing.json",
                  report / "readout/audit/refine_slices.json",
                  ROOT / "training/metrics.py", ROOT / "training/data.py", ROOT / "training/__init__.py"]
    for arm in ("deep", "readout"):
        evaluation.extend((report / arm).glob("*/predictions.jsonl"))
    evaluation.append(report / "native/test/predictions.jsonl")
    evaluation_size = archive("evaluation.zip", evaluation)
    summaries = json.loads((report / "release_metrics.json").read_text())
    (OUT / "metrics.json").write_bytes((report / "release_metrics.json").read_bytes())
    sources = json.loads((data / "standardized/manifest.json").read_text())
    (OUT / "manifest.json").write_text(json.dumps(sources, indent=2))
    css_link = re.search(r'href="([^"]+\.css)"', (DIST / "index.html").read_text())
    if not css_link:
        raise ValueError("Build the viewer before building the study page")
    rows = []
    for key, title in [("train", "Training"), ("test", "Iteration test"), ("validation", "Held-out validation"),
                       ("audit", "Sealed audit"), ("learner", "Learner wording")]:
        primary = summaries[key]["readout"]
        lora = summaries[key]["lora"]["means"]["residue_f1"]["candidate"]
        pair = primary["means"]["residue_f1"]
        rows.append(f'<tr><th scope="row">{title}</th><td>{primary["rows"]:,}</td><td>{pair["control"]:.3f}</td>'
                    f'<td>{lora:.3f}</td><td>{pair["candidate"]:.3f}</td></tr>')
    template = (ROOT / "web/study.html").read_text()
    replacements = {"CSS": html.escape(css_link[1], quote=True), "TABLE": "\n".join(rows),
                    "CORPUS_SIZE": corpus_size, "MODEL_SIZE": model_size, "EVALUATION_SIZE": evaluation_size}
    for key, value in replacements.items():
        template = template.replace("{{" + key + "}}", value)
    (OUT / "index.html").write_text(template, encoding="utf-8")
    print(f"Study downloads ready. Corpus {corpus_size}, adapters {model_size}, evaluation {evaluation_size}.")


if __name__ == "__main__":
    main()
