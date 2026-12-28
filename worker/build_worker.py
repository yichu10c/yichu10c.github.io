"""Embed the KB into worker.template.js -> worker.js.

Usage: python build_worker.py <kb_dir> <template.js> <out.js>
"""
import json
import sys
from pathlib import Path

PRIORITY = ["resume.md", "experience.md", "projects.md", "skills.md",
            "about.md", "education.md", "contact.md"]


def load_kb(kb_dir: Path) -> str:
    parts = []
    for name in PRIORITY:
        path = kb_dir / name
        if path.exists():
            title = path.stem.replace("_", " ").title()
            parts.append(f"## {title}\n\n{path.read_text(encoding='utf-8')}")
    return "\n\n---\n\n".join(parts)


def main() -> int:
    kb_dir, template_path, out_path = (Path(p) for p in sys.argv[1:4])
    kb = load_kb(kb_dir)
    if not kb:
        print(f"ERROR: no KB files found in {kb_dir}")
        return 1

    template = template_path.read_text(encoding="utf-8")
    if "__KB_JSON__" not in template:
        print("ERROR: __KB_JSON__ placeholder missing from template")
        return 1

    out = template.replace("__KB_JSON__", json.dumps(kb, ensure_ascii=False))
    out_path.write_text(out, encoding="utf-8")

    print(f"kb_dir:      {kb_dir}")
    print(f"kb files:    {len([p for p in PRIORITY if (kb_dir / p).exists()])}")
    print(f"kb chars:    {len(kb)}")
    print(f"wrote:       {out_path} ({out_path.stat().st_size} bytes)")
    print(f"placeholder gone: {'__KB_JSON__' not in out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
