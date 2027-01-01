#!/usr/bin/env python3
"""Structural quality checks for Engineering Notes. Does not certify accuracy."""
import argparse
from pathlib import Path
import re
import sys
import yaml

def check(root):
    errors, warnings = [], []
    posts = sorted((root / "_posts").rglob("*.md"))
    if not posts:
        return ["_posts: no notes found"], []
    tracks = yaml.safe_load((root / "_data/learning_tracks.yml").read_text(encoding="utf-8"))
    ids = [t["id"] for t in tracks]
    if len(set(ids)) != len(ids):
        errors.append("_data/learning_tracks.yml: duplicate track ID")
    slugs = set()
    seen_order = set()
    records = []
    def issue(path, message):
        errors.append(f"{path}: {message}")
    for p in posts:
        path = p.relative_to(root)
        m = re.fullmatch(r"\d{4}-\d{2}-\d{2}-(.+)\.md", p.name)
        if not m:
            issue(path, "expected YYYY-MM-DD-slug.md")
            continue
        slug = m.group(1)
        if slug in slugs:
            issue(path, "duplicate URL slug")
        slugs.add(slug)
        raw = p.read_text(encoding="utf-8")
        fm = re.match(r"\A---\n(.*?)\n---\n(.*)\Z", raw, re.S)
        if not fm:
            issue(path, "missing YAML front matter")
            continue
        try:
            data = yaml.safe_load(fm.group(1))
        except yaml.YAMLError as e:
            issue(path, f"invalid YAML: {e}")
            continue
        if not isinstance(data, dict):
            issue(path, "front matter must be a mapping")
            continue
        body = fm.group(2)
        records.append((path, body))
        for key in ("title", "description", "short_title", "quick_example", "reading_route"):
            if not isinstance(data.get(key), str) or not data[key].strip():
                issue(path, f"missing/non-string {key}")
        tags = data.get("tags")
        if not isinstance(tags, list) or not tags or any(not isinstance(x, str) or not x.strip() for x in tags):
            issue(path, "tags must be a nonempty string list")
        track = data.get("track")
        if track not in ids:
            issue(path, f"unknown track {track!r}")
        order = data.get("study_order")
        if type(order) is not int or order < 0:
            issue(path, "study_order must be a nonnegative integer")
        else:
            k = (str(track), order)
            if k in seen_order:
                issue(path, "duplicate study_order in this track")
            seen_order.add(k)
        if data.get("level") not in ("기초", "중급", "심화"):
            issue(path, "level must be 기초, 중급 or 심화")
        minutes = data.get("study_minutes")
        if type(minutes) is not int or not 1 <= minutes <= 120:
            issue(path, "study_minutes must be an integer from 1 to 120")
        takeaways = data.get("takeaways")
        if not isinstance(takeaways, list) or not 2 <= len(takeaways) <= 4 or any(not isinstance(x, str) or not x.strip() for x in takeaways):
            issue(path, "takeaways requires 2–4 nonempty strings")
        glossary = data.get("glossary")
        if not isinstance(glossary, list) or not 1 <= len(glossary) <= 5 or any(not isinstance(x, dict) or not all(isinstance(x.get(k), str) and x[k].strip() for k in ("term", "definition")) for x in glossary):
            issue(path, "glossary requires 1–5 term/definition mappings")
        if len(re.findall(r"(?m)^\s*```", body)) % 2:
            issue(path, "unbalanced triple-backtick fences")
        plain = re.sub(r"(?ms)^```[^\n]*\n.*?^```\s*$", "", body)
        if len(re.findall(r"(?m)^## ", plain)) < 2:
            issue(path, "add at least two H2 sections")
        if not re.search(r"https?://", plain):
            issue(path, "include source/reference links")
        for image in re.findall(r"<img\b[^>]*>", plain, re.S):
            if not re.search(r'\balt="[^"]+"', image):
                issue(path, "HTML image missing meaningful alt")
        if any(not alt.strip() for alt in re.findall(r"!\[([^\]]*)\]\(", plain)):
            issue(path, "Markdown image missing alt")
        # A warning, not a proof of poor quality; review long paragraphs manually.
        paras = plain.split("\n\n")
        for para in paras:
            q = para.strip()
            if len(q) > 350 and "\n" not in q and not q.startswith(("#", "|", "<", "-", ">")):
                warnings.append(f"{path}: long paragraph ({len(q)} chars): {q[:36]}…")
    for path, body in records:
        for rel in re.findall(r"""['"](/assets/[^'"]+)['"]\s*\|\s*relative_url""", body):
            if not (root / rel.lstrip("/")).is_file():
                issue(path, f"missing asset {rel}")
        for slug in re.findall(r"""['"]/notes/([^/'"]+)/?['"]\s*\|\s*relative_url""", body):
            if slug not in slugs:
                issue(path, f"broken note link {slug}")
    return errors, warnings

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    try:
        errors, warnings = check(args.root)
    except (OSError, ValueError, TypeError, KeyError, yaml.YAMLError) as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1
    for warning in warnings:
        print("WARN:", warning)
    for error in errors:
        print("ERROR:", error, file=sys.stderr)
    print(f"Learning notes: {len(errors)} error(s), {len(warnings)} warning(s)")
    return int(bool(errors))

if __name__ == "__main__":
    sys.exit(main())
