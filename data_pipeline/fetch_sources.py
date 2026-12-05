"""Acquire public, accession- or taxon-scoped source snapshots for this corpus."""

import argparse
import csv
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib

from scope import COHORTS, MAMMAL, PLANTS_YEAST, PROLOC_LABELS

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".work/data-cache"
UNIPROT = "https://rest.uniprot.org"
CONTROLS = ("P42212", "P01308", "P00918")
EVIDENCE = {
    "1mso.sifts.json": "https://www.ebi.ac.uk/pdbe/api/mappings/uniprot/1mso",
    "gfp-score-set.json": "https://api.mavedb.org/api/v1/score-sets/urn%3Amavedb%3A00000080-a-2",
    "gfp-scores.csv": "https://api.mavedb.org/api/v1/score-sets/urn%3Amavedb%3A00000080-a-2/scores",
}


def fetch(url, data=None):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": "educational-protein-localization/1"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=90) as response:
                return response.read(), response.headers
        except urllib.error.HTTPError as error:
            if error.code not in (429, 500, 502, 503, 504) or attempt == 3:
                detail = error.read(2000).decode("utf-8", errors="replace")
                raise RuntimeError(f"Public data service HTTP {error.code}: {detail}") from error
            time.sleep(min(int(error.headers.get("Retry-After", 2 ** attempt)), 30))
        except (urllib.error.URLError, http.client.RemoteDisconnected, TimeoutError, ConnectionError):
            if attempt == 3 or data is not None:
                raise
            time.sleep(2 ** attempt)


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(data)
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def source_hash(path):
    opener = gzip.open if path.name.endswith(".dat.gz") else open
    h = hashlib.sha256()
    with opener(path, "rb") as stream:
        for block in iter(lambda: stream.read(1024*1024), b""):
            h.update(block)
    return h.hexdigest()


def restore():
    """Recover only bytes that match the shipped lock. Keep existing files on drift."""
    lock = json.loads((ROOT / "data_pipeline/sources.lock.json").read_bytes())
    for item in lock["references"] + lock["auxiliary"]:
        path = (ROOT / item["path"]).resolve()
        if path.is_file():
            try:
                if source_hash(path) == item["sha256"]:
                    continue
            except (OSError, EOFError, zlib.error):
                pass
        if CACHE.resolve() not in path.parents:
            raise ValueError(f"The original project input is required: {item['path']}")
        if path.name == "uniref50.tsv":
            data = "accession\tuniref50\n" + "".join(
                f"{acc}\t{cluster}\n" for acc,clusters in sorted(lock["uniref50_memberships"].items())
                for cluster in sorted(clusters))
            raw = data.encode()
        elif item.get("entries") == 0:
            raw = b""
        else:
            url = item.get("url") or EVIDENCE.get(path.name)
            if not url and path.parent.name == "swissprot" and path.stem in CONTROLS:
                url = f"{UNIPROT}/uniprotkb/{path.stem}.json"
            if not url or urllib.parse.urlsplit(url).hostname not in {
                    "rest.uniprot.org", "www.ebi.ac.uk", "api.mavedb.org"}:
                raise ValueError(f"Restore the archived source bytes for {item['path']}")
            raw, _ = fetch(url)
            if path.name.endswith(".dat.gz") and raw.startswith(b"\x1f\x8b"):
                raw = gzip.decompress(raw)
        if hashlib.sha256(raw).hexdigest() != item["sha256"]:
            raise ValueError(f"Upstream source changed. Restore the archived snapshot for {item['path']}")
        if path.name.endswith(".dat.gz"):
            encoded = gzip.compress(raw, compresslevel=6, mtime=0)
            if item.get("url"):
                meta = {k: item[k] for k in ("url", "release", "entries")}
                meta["content_sha256"] = item["sha256"]
                save(path.with_suffix(".source.json"), (json.dumps(meta, indent=2) + "\n").encode())
        else:
            encoded = raw
        save(path, encoded)
        print("Restored", item["path"], flush=True)


def taxa_query(taxa):
    return "(" + " OR ".join("organism_id:" + str(t) for t in sorted(taxa)) + ")"


def store_flat(name, query):
    path = CACHE / "flat" / (name + ".dat.gz")
    params = urllib.parse.urlencode({"query": query, "format": "txt", "compressed": "true"})
    url = f"{UNIPROT}/uniprotkb/stream?{params}"
    receipt = path.with_suffix(".source.json")
    if path.exists() and receipt.exists() and json.loads(receipt.read_bytes())["url"] == url:
        return
    wire, headers = fetch(url)
    raw = gzip.decompress(wire) if wire.startswith(b"\x1f\x8b") else wire
    if raw and not (raw.startswith(b"ID   ") and raw.rstrip().endswith(b"//")):
        raise ValueError(f"Invalid UniProt flat file for {name}")
    metadata = {"url": url, "release": headers.get("X-UniProt-Release"),
                "content_sha256": hashlib.sha256(raw).hexdigest(),
                "entries": raw.count(b"\n//")}
    save(receipt, (json.dumps(metadata, indent=2) + "\n").encode())
    save(path, gzip.compress(raw, compresslevel=6, mtime=0))
    print(name, metadata["entries"], metadata["content_sha256"], flush=True)


def proloc_members():
    ids = set()
    for p in sorted((ROOT / "datasets/proloc").glob("*.jsonl.gz")):
        with gzip.open(p, "rt", encoding="utf-8") as stream:
            for line in stream:
                row = json.loads(line)
                if row["interpro_id"] in PROLOC_LABELS:
                    ids.update(row["source_protein_ids"])
                    ids.add(row["protein_id"])
    ordered = sorted(ids)
    for i in range(0, len(ordered), 35):
        batch = ordered[i:i + 35]
        query = "(" + " OR ".join("accession:" + a for a in batch) + ") AND " + taxa_query(PLANTS_YEAST)
        store_flat("membership-" + hashlib.sha256(query.encode()).hexdigest()[:16], query)


def reference_paths():
    paths = [*CACHE.glob("*.dat"), *CACHE.glob("*.dat.gz"),
             *(CACHE / "flat").glob("*.dat.gz"), *(CACHE / "swissprot").glob("*.json")]
    return sorted(paths)


def cluster_memberships():
    from references import load_files
    accessions = set(load_files(reference_paths()))
    if not accessions:
        raise ValueError("Acquire the reviewed reference snapshots first")
    output = CACHE / "clusters" / "uniref50.tsv"
    pairs = set()
    if output.exists():
        with output.open(encoding="utf-8") as f:
            pairs.update((r["accession"], r["uniref50"]) for r in csv.DictReader(f, delimiter="\t")
                         if r["accession"] in accessions)
    needed = sorted(accessions - {a for a,_ in pairs})
    if needed:
        pairs.update(request_clusters(needed))
    missing = accessions - {a for a,_ in pairs}
    if missing:
        raise ValueError(f"Missing UniRef50 memberships for {len(missing)} scoped accessions")
    content = "accession\tuniref50\n" + "".join(f"{a}\t{b}\n" for a,b in sorted(pairs))
    save(output, content.encode())
    print(f"UniRef50 memberships: {len(pairs)} for {len(accessions)} requested accessions")


def request_clusters(accessions):
    body = urllib.parse.urlencode({"from": "UniProtKB_AC-ID", "to": "UniRef50",
                                   "ids": ",".join(accessions)}).encode()
    receipt = CACHE / "clusters" / ("job-" + hashlib.sha256(body).hexdigest()[:20] + ".txt")
    if receipt.exists() and time.time() - receipt.stat().st_mtime < 5 * 86400:
        job = receipt.read_text().strip()
    else:
        job = json.loads(fetch(UNIPROT + "/idmapping/run", body)[0])["jobId"]
        save(receipt, (job + "\n").encode())
    for _ in range(120):
        try:
            status = json.loads(fetch(f"{UNIPROT}/idmapping/status/{job}")[0]).get("jobStatus")
        except RuntimeError as error:
            if '"jobStatus":"ERROR"' in str(error):
                receipt.unlink(missing_ok=True)
            raise
        if not status or status == "FINISHED":
            break
        if status not in ("RUNNING", "NEW"):
            raise ValueError(f"UniRef mapping job status: {status}")
        time.sleep(3)
    else:
        raise TimeoutError("Timed out waiting for UniRef membership data")
    url = json.loads(fetch(f"{UNIPROT}/idmapping/details/{job}")[0])["redirectURL"]
    url += ("&" if "?" in url else "?") + "format=tsv&fields=id&size=500"
    pairs = set()
    while url:
        raw, headers = fetch(url)
        lines = raw.decode().splitlines()
        for line in lines[1:]:
            acc, cluster = line.split("\t", 1)
            if not re.fullmatch(r"UniRef50_[A-Za-z0-9_-]+", cluster):
                raise ValueError(f"Unexpected UniRef50 mapping for {acc}: {cluster!r}")
            pairs.add((acc, cluster))
        nxt = re.search(r'<([^>]+)>; rel="next"', headers.get("Link", ""))
        url = nxt[1] if nxt else None
    if not pairs:
        raise ValueError("UniProt returned an empty mapping")
    return pairs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", choices=["restore", "controls", "reviewed", "proloc-members", "evidence", "clusters"])
    args = parser.parse_args()
    if args.source == "restore":
        restore()
    elif args.source == "reviewed":
        for name, taxa in COHORTS.items():
            store_flat(name, "reviewed:true AND " + taxa_query(taxa))
        choices = " OR ".join("accession:" + a for a in sorted(MAMMAL))
        store_flat("mammalian-references", f"reviewed:true AND organism_id:9606 AND ({choices})")
    elif args.source == "proloc-members":
        proloc_members()
    elif args.source == "clusters":
        cluster_memberships()
    elif args.source == "evidence":
        for name, url in EVIDENCE.items():
            path = CACHE / "evidence" / name
            if not path.exists():
                raw, _ = fetch(url)
                if name.endswith(".json"):
                    json.loads(raw)
                elif b"hgvs_pro" not in raw.splitlines()[0]:
                    raise ValueError("Missing protein substitution column in score set")
                save(path, raw)
            print(name, hashlib.sha256(path.read_bytes()).hexdigest(), flush=True)
    else:
        for accession in CONTROLS:
            path = CACHE / "swissprot" / (accession + ".json")
            if not path.is_file():
                raw, _ = fetch(f"{UNIPROT}/uniprotkb/{accession}.json")
                if json.loads(raw)["primaryAccession"] != accession:
                    raise ValueError("Unexpected accession returned by UniProt")
                save(path, raw)
            print(accession, hashlib.sha256(path.read_bytes()).hexdigest(), flush=True)


if __name__ == "__main__":
    main()
