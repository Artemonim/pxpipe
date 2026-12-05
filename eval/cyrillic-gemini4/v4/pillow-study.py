"""Measure a Pillow port on the same text, TTF, layout and PNG page grid as Node."""

import base64
from concurrent.futures import ThreadPoolExecutor
import io
import json
import math
import statistics
import sys
import time

from PIL import Image, ImageChops, ImageDraw, ImageFont, __version__ as pillow_version


def render(text, spec, font_path):
    """Render independently wrapped pages and encode each grayscale PNG."""
    font = ImageFont.truetype(font_path, spec["fontPx"])
    width, height = spec["width"], spec["height"]
    cols = spec.get("cols", max(10, (width - 2 * spec["padX"]) // spec["cellW"]))
    rows = spec.get("rows", max(1, (height - 2 * spec["padY"]) // spec["lineH"]))
    if "baseline" in spec:
        text = " ¶ ".join(s.expandtabs(4) for s in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"))
    lines = []
    for line in text.replace("\r\n", "\n").split("\n"):
        lines.extend([line[i:i + cols] for i in range(0, len(line), cols)] or [""])
    pages = []
    for i in range(0, len(lines), rows):
        page = Image.new("L", (width, height), color=255)
        pen = ImageDraw.Draw(page)
        for j, line in enumerate(lines[i:i + rows]):
            y = spec["padY"] + j * spec["lineH"]
            if "baseline" in spec:
                for col, glyph in enumerate(line):
                    pen.text((spec["padX"] + col * spec["cellW"], y + spec["baseline"]),
                             glyph, font=font, fill=0, anchor="ls")
            else:
                pen.text((spec["padX"], y), line, font=font, fill=0, anchor="la")
        blob = io.BytesIO()
        page.save(blob, format="PNG")
        pages.append(blob.getvalue())
    return pages


def compare(sample, geometry, font, page_key="pages"):
    """Count absolute grayscale differences after decoding both encodings."""
    node = [base64.b64decode(s, validate=True) for s in sample[page_key]]
    pillow = render(sample["text"], geometry, font)
    totals = [0] * 256
    ink_union = 0
    for left, right in zip(node, pillow):
        with Image.open(io.BytesIO(left)) as a, Image.open(io.BytesIO(right)) as b:
            left_gray, right_gray = a.convert("L"), b.convert("L")
            histogram = ImageChops.difference(left_gray, right_gray).histogram()
            ink_union += sum(ImageChops.darker(left_gray, right_gray).histogram()[:255])
        totals = [old + count for old, count in zip(totals, histogram)]
    pixels = sum(totals)
    return {"node_pages": len(node), "pillow_pages": len(pillow),
            "paired_pixels": pixels, "different_pixels": pixels - totals[0], "union_ink_pixels": ink_union,
            "mean_absolute_gray_difference": sum(i * c for i, c in enumerate(totals)) / pixels if pixels else None,
            "node_png_bytes": sum(map(len, node)), "pillow_png_bytes": sum(map(len, pillow))}


def benchmark(workloads, geometry, font, workers):
    """Measure warm batch throughput and per-chat service latency through PNG encoding."""
    def one(text):
        start = time.perf_counter()
        render(text, geometry, font)
        return (time.perf_counter() - start) * 1000

    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(one, workloads))
        start = time.perf_counter()
        latencies = list(pool.map(one, workloads))
        wall = time.perf_counter() - start
    return {"workers": workers, "jobs": len(workloads), "batch_wall_s": wall, "jobs_per_s": len(workloads) / wall,
            "service_p50_ms": statistics.median(latencies),
            "service_p95_ms": sorted(latencies)[math.ceil(.95 * len(latencies)) - 1]}


def main():
    """Consume only the public samples sent by the Node entry point."""
    data = json.load(sys.stdin)
    spec, font = data["geometry"], data["font"]
    comparisons = {k: compare(v, spec, font) for k, v in data["samples"].items()}
    atlas = {k: {"unsupported_codepoints_n": v["atlas_unsupported_n"],
                 "comparison": compare(v, data["atlasGeometry"], font, "atlas_pages") if "atlas_pages" in v else None}
             for k, v in data["samples"].items()}
    workloads = data["workloads"]
    if len(workloads) != 10 or len(set(workloads)) != 10 or not all(workloads):
        raise ValueError("Expected ten distinct, nonempty synthetic chat texts.")
    gil_status = getattr(sys, "_is_gil_enabled", None)
    print(json.dumps({"python": sys.version.split()[0], "pillow": pillow_version,
                      "canvas_comparison": comparisons, "g3t_comparison": atlas,
                      "gil_enabled": gil_status() if gil_status is not None else None,
                      "workload_utf8_bytes": [len(text.encode("utf-8")) for text in workloads],
                      "benchmarks": [benchmark(workloads, spec, font, n) for n in (1, 10, 10, 1)]}))


if __name__ == "__main__":
    main()
