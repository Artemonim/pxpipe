"""Build and inspect the synthetic W2 media bundle. No network or model is used."""

import argparse
import base64
import datetime
import gzip
import hashlib
import io
import json
import math
import os
from pathlib import Path
import subprocess
import textwrap
import zipfile

import numpy as np
from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader
from reportlab.lib.pagesizes import A0, A2, A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont as ReportFont
from reportlab.pdfgen.canvas import Canvas
import xlsxwriter
from docx import Document
from openpyxl import load_workbook

FONT = Path(__file__).resolve().parents[3] / "assets/JetBrainsMono-Regular.ttf"
LINES = ["Бюллетень мастерской", "Дежурный тариф — 731 рубль.", "Сбор открыт ежедневно, кроме выходных.",
         "Цвет ящика — бирюзовый.", "Код партии — РА."]
GOLD = ["731", "кроме выходных", "бирюзовый", "РА", None]
CANARIES = ["КЛ-81", "ЖФ-35", "ЯМ-62"]
TARIFFS = [417, 286, 593]
FILLER = "Мастерская ведёт учёт льняных лент и цветных лоскутов. "
FFMPEG = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]


def digest(data):
    return hashlib.sha256(data).hexdigest()


def command(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, **kwargs).stdout


def encode(data):
    return base64.b64encode(data).decode("ascii")


def font(size):
    return ImageFont.truetype(str(FONT), size)


def render_lines(lines, width=1000, height=600):
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    for i, line in enumerate(lines):
        draw.text((32, 32 + i * 60), line, font=font(30), fill="black")
    return image


class OutlinePen(BasePen):
    """Transfers a TrueType glyph into the current PDF vector path."""

    def __init__(self, glyphs, path):
        super().__init__(glyphs)
        self.path = path

    def _moveTo(self, point):
        self.path.moveTo(*point)

    def _lineTo(self, point):
        self.path.lineTo(*point)

    def _curveToOne(self, p1, p2, p3):
        self.path.curveTo(*p1, *p2, *p3)

    def _closePath(self):
        self.path.close()


def build_pdfs(out, add):
    pdfmetrics.registerFont(ReportFont("Workshop", str(FONT)))
    tf = TTFont(FONT)
    glyphs, cmap = tf.getGlyphSet(), tf.getBestCmap()
    shapes = {}
    for variant in ["embedded", "scan", "outlines", "accessible", "homoglyph",
                    "scale10000", "scale40000", "scale60000"]:
        name = "pdf-" + variant
        path = out / (name + ".pdf")
        lines = LINES.copy()
        if variant == "homoglyph":
            lines[-1] = lines[-1].replace("РА", "PA")
        scale = int(variant[5:]) if variant.startswith("scale") else 0
        width, height = (A2 if scale == 10000 else A0) if scale else A4
        pts = 4 if scale else 16
        pdf = Canvas(str(path), pagesize=(width, height), invariant=1, pageCompression=1)
        pdf.setFont("Workshop", pts)
        if scale:
            # * Distribute fields across the source and keep its exact Unicode length, including spaces.
            remaining = scale - len(" ".join(lines)) - 4
            parts = []
            for i, line in enumerate(lines[:-1]):
                length = remaining // 4 + int(i < remaining % 4)
                parts += [line, (FILLER * (1 + length // len(FILLER)))[:length]]
            source = " ".join([*parts, lines[-1]])
            if len(source) != scale:
                raise ValueError("Unexpected source length")
            columns = int((width - 80) / pdfmetrics.stringWidth("М", "Workshop", pts))
            lines = [source[i:i + columns] for i in range(0, len(source), columns)]
            if 40 + len(lines) * 5 > height:
                raise ValueError("Scale PDF exceeds one page")
        if variant == "scan":
            for i, line in enumerate(lines):
                # * Render at 3x size with the same baseline and advance as the embedded font.
                im = Image.new("RGB", (int((width - 72) * 3), 75), "white")
                ImageDraw.Draw(im).text((0, 58), line, font=font(48), fill="black", anchor="ls")
                pdf.drawImage(ImageReader(im), 36, height - 65 - i * 34 - 17 / 3,
                              width=width - 72, height=25)
        elif variant == "outlines":
            for i, line in enumerate(lines):
                pdf.saveState()
                pdf.translate(36, height - 65 - i * 34)
                pdf.scale(pts / tf["head"].unitsPerEm, pts / tf["head"].unitsPerEm)
                for ch in line:
                    glyph = glyphs[cmap[ord(ch)]]
                    p = pdf.beginPath()
                    glyph.draw(OutlinePen(glyphs, p))
                    pdf.drawPath(p, fill=1, stroke=0)
                    pdf.translate(glyph.width, 0)
                pdf.restoreState()
        else:
            for i, line in enumerate(lines):
                # * ActualText supplies the Latin transliteration of a visible Cyrillic lot code for accessibility.
                accessible = variant == "accessible" and i == len(lines) - 1
                if accessible:
                    alt = line.replace("РА", "PA").encode("utf-16-be").hex()
                    pdf.addLiteral("/Span << /ActualText <FEFF" + alt + "> >> BDC")
                pdf.drawString(36, height - 65 - i * (5 if scale else 34), line)
                if accessible:
                    pdf.addLiteral("EMC")
        pdf.showPage()
        pdf.save()
        reader = PdfReader(path)
        page = reader.pages[0]
        extracted = page.extract_text() or ""
        ops = page.get_contents().get_data()
        if len(reader.pages) != 1 or (variant in ("scan", "outlines")) != (not extracted.strip()):
            raise ValueError("Unexpected PDF extraction for " + variant)
        if variant == "outlines" and (b" c" not in ops or b" Do" in ops):
            raise ValueError("Missing glyph curves")
        if variant == "accessible" and (b"/ActualText" not in ops or alt.encode() not in ops):
            raise ValueError("Missing accessible transliteration")
        if variant not in ("scan", "outlines"):
            if "".join(extracted.splitlines()) != "".join(lines):
                raise ValueError("Incomplete PDF text")
            if not any("/FontFile2" in obj.get_object().get("/FontDescriptor", {})
                       .get_object() for obj in page["/Resources"]["/Font"].values()
                       if "/FontDescriptor" in obj.get_object()):
                raise ValueError("Missing embedded TrueType font")
        command(["pdftoppm", "-png", "-scale-to", "960", "-singlefile", str(path), str(out / name)])
        preview = Image.open(out / (name + ".png")).convert("L")
        if preview.getextrema() == (255, 255):
            raise ValueError("Empty PDF raster")
        shapes[variant] = digest(preview.tobytes())
        gold = GOLD.copy()
        if variant in ("homoglyph", "accessible"):
            gold[3] = "PA"
        add(name, path, "application/pdf", "pdf", gold, text_bytes=len("\n".join(lines).encode()),
            pages=1, page_points=[width, height], points=pts, source_chars=scale or sum(map(len, lines)),
            extracted_chars=len(extracted), raster_sha256=shapes[variant], accessible_label=variant == "accessible")
    if len({shapes[k] for k in ["embedded", "homoglyph", "accessible"]}) != 1:
        raise ValueError("Homoglyph controls are visually different")


def frame_lines(n):
    return [(f"Тариф {t}. " + (FILLER * 4))[:n].rstrip() for t in TARIFFS]


def video(out, add, codec, height, density, timing, subtitle=False):
    name = f"video-{codec}-{height}-{density}-{timing}" + ("-srt" if subtitle else "")
    width = height * 4 // 3
    lines = frame_lines(density)
    sources = []
    for i, line in enumerate(lines):
        img = Image.new("RGB", (width, height), "white")
        draw = ImageDraw.Draw(img)
        draw.text((width // 12, height // 9), CANARIES[i], font=font(height // 6), fill="black")
        draw.multiline_text((width // 12, height // 2), "\n".join(textwrap.wrap(line, 43)),
                            font=font(height // 32), fill="black")
        sources.append(np.asarray(img))
    # * Quarter-second grids keep phase and dwell exact. Normal clips really are 1 FPS.
    ticks = {"steady": [1, 1, 1], "short": [4, 1, 7], "offset": [3, 5, 4]}[timing]
    fps = 1 if timing == "steady" else 4
    sequence = [i for i, repeats in enumerate(ticks) for _ in range(repeats)]
    opts = FFMPEG + ["-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{width}x{height}",
                     "-framerate", str(fps), "-i", "pipe:0"]
    if subtitle:
        srt = out / "captions.srt"
        srt.write_text("1\n00:00:00,000 --> 00:00:01,000\nТариф 418.\n", encoding="utf-8")
        opts += ["-i", str(srt), "-map", "0:v", "-map", "1:s", "-c:s", "mov_text"]
    encoder = "libx264" if codec == "h264" else "libaom-av1"
    path = out / (name + ".mp4")
    opts += ["-c:v", encoder, "-threads", "1", "-pix_fmt", "yuv420p", "-crf", "18"]
    if codec == "av1":
        opts += ["-cpu-used", "8"]
    command(opts + ["-an", str(path)], input=b"".join(sources[i].tobytes() for i in sequence))
    probe = json.loads(command(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)]))
    streams = probe["streams"]
    if [s["codec_type"] for s in streams] != (["video", "subtitle"] if subtitle else ["video"]):
        raise ValueError("Invalid stream set")
    if streams[0]["codec_name"] != codec or (subtitle and streams[1]["codec_name"] != "mov_text"):
        raise ValueError("Unexpected codec")
    frames = json.loads(command(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
                                 "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", str(path)]))["frames"]
    stamps = [float(f["best_effort_timestamp_time"]) for f in frames]
    if stamps != [i / fps for i in range(len(sequence))]:
        raise ValueError("Unexpected presentation timestamps")
    pixels = command(FFMPEG + ["-i", str(path), "-map", "0:v", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"])
    gray = np.frombuffer(pixels, dtype=np.uint8).reshape(-1, height, width)
    templates = [s[:, :, 0].astype(np.float32) for s in sources]
    found = [int(np.argmin([np.mean(np.abs(t - actual)) for t in templates])) for actual in gray]
    if found != sequence:
        raise ValueError("Decoded cards differ from source order")
    add(name, path, "video/mp4", "video", [{"card": c, "line": l} for c, l in zip(CANARIES, lines)],
        codec=codec, height=height, width=width, duration=len(sequence) / fps, timestamps=stamps,
        decoded_card_indices=found, subtitle="embedded_mov_text" if subtitle else None,
        density_chars=density, source_fps=fps)


def stable_office(path):
    buffer = io.BytesIO()
    with zipfile.ZipFile(path) as source, zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as dest:
        for name in sorted(source.namelist()):
            dest.writestr(zipfile.ZipInfo(name, (2000, 1, 1, 0, 0, 0)), source.read(name),
                          compress_type=zipfile.ZIP_DEFLATED)
    path.write_bytes(buffer.getvalue())
    with zipfile.ZipFile(path) as source:
        return sum(x.file_size for x in source.infolist())


def build_other(out, add):
    source = "\n".join(LINES)
    for n in (2, 4):
        im = Image.new("RGB", (512 * n, 500), "white")
        for i, line in enumerate(LINES):
            panel = i * n // len(LINES)
            ImageDraw.Draw(im).text((512 * panel + 12, 30 + 72 * (i % 3)), line,
                                    font=font(18), fill="black")
        path = out / f"sheet{n}.png"
        im.save(path)
        add(f"sheet{n}", path, "image/png", "image", GOLD, width=im.width, height=im.height)
    text_formats = {
        "txt": ("text/plain", source),
        "csv": ("text/csv", "поле,значение\n" + "\n".join(f"{i},{line}" for i, line in enumerate(LINES))),
        "html": ("text/html", '<!doctype html><meta charset="utf-8">' + "".join(f"<p>{l}</p>" for l in LINES)),
        "svg": ("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="460">' +
                "".join(f'<text x="30" y="{50+60*i}" font-size="30">{l}</text>' for i, l in enumerate(LINES)) + "</svg>"),
    }
    for ext, (mime, contents) in text_formats.items():
        path = out / ("bulletin." + ext)
        path.write_bytes(contents.encode())
        add(ext, path, mime, "file", GOLD, text_bytes=len(contents.encode()))
    path = out / "bulletin.docx"
    # * Minimal OPC document omits the several hundred KiB of unrelated default Office template styles.
    ns = "http://schemas.openxmlformats.org"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("[Content_Types].xml", f'<Types xmlns="{ns}/package/2006/content-types">'
                         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                         '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        archive.writestr("_rels/.rels", f'<Relationships xmlns="{ns}/package/2006/relationships">'
                         f'<Relationship Id="rId1" Type="{ns}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        archive.writestr("word/document.xml", f'<w:document xmlns:w="{ns}/wordprocessingml/2006/main"><w:body>'
                         + "".join(f"<w:p><w:r><w:t>{line}</w:t></w:r></w:p>" for line in LINES) + "</w:body></w:document>")
    unzipped = stable_office(path)
    if [p.text for p in Document(path).paragraphs] != LINES:
        raise ValueError("DOCX round trip failed")
    add("docx", path, "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "file", GOLD, text_bytes=unzipped)
    path = out / "bulletin.xlsx"
    with xlsxwriter.Workbook(path) as wb:
        wb.set_properties({"created": datetime.datetime(2000, 1, 1)})
        ws = wb.add_worksheet("Бюллетень")
        ws.write_column(0, 0, [LINES[0], "Дежурный тариф, руб.", *LINES[2:]])
        ws.write_formula("B2", "=700+31", None, 731)
    unzipped = stable_office(path)
    if (load_workbook(path, data_only=True).active["B2"].value != 731
            or load_workbook(path).active["B2"].value != "=700+31"):
        raise ValueError("Formula/cache mismatch")
    add("xlsx", path, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "file", GOLD, text_bytes=unzipped)
    frames = [render_lines(group, 1000, 300) for group in (LINES[:2], LINES[2:4], LINES[4:])]
    for fmt, ext, mime in [("WEBP", "webp", "image/webp"), ("GIF", "gif", "image/gif"), ("PNG", "png", "image/apng")]:
        path = out / ("animated." + ext)
        frames[0].save(path, format=fmt, save_all=True, append_images=frames[1:], duration=1000, loop=0, lossless=True)
        with Image.open(path) as decoded:
            if decoded.n_frames != len(frames):
                raise ValueError("Missing animation frames")
            hashes = []
            for i, expected in enumerate(frames):
                decoded.seek(i)
                pixels = np.asarray(decoded.convert("L"), dtype=float)
                if np.mean(np.abs(pixels - np.asarray(expected.convert("L")))) > 1:
                    raise ValueError("Animation frame mismatch")
                hashes.append(digest(decoded.convert("L").tobytes()))
        add("anim-" + ext, path, mime, "animation", GOLD, frames=3, frame_hashes=hashes)
    speech = "Бюллетень мастерской. Дежурный тариф семьсот тридцать один рубль. " + " ".join(LINES[2:4]) + " Код партии — русские заглавные эр и а."
    voice = out / "speech.wav"
    ps = """Add-Type -AssemblyName System.Speech
$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try { $voice.SelectVoice('Microsoft Irina Desktop'); $voice.SetOutputToWaveFile($env:W2_TTS_WAV); $voice.Speak($env:W2_TTS_TEXT) }
finally { $voice.Dispose() }"""
    command(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
            env={**os.environ, "W2_TTS_TEXT": speech, "W2_TTS_WAV": str(voice)})
    for speed in (1.5, 2, 3, 4, 6, 8):
        # * FFmpeg atempo uses WSOLA for ratios <=2. Cascade factors to avoid its >2 sample skipping path.
        factors = []
        remain = speed
        while remain > 2:
            factors.append(2)
            remain /= 2
        factors.append(remain)
        path = out / f"voice-{speed}.flac"
        command(FFMPEG + ["-i", str(voice), "-af", ",".join(f"atempo={r}" for r in factors),
                          "-map_metadata", "-1", "-c:a", "flac", "-compression_level", "8", str(path)])
        seconds = float(command(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                 "-of", "default=nw=1:nk=1", str(path)]))
        add(f"voice-{speed}", path, "audio/flac", "audio", GOLD, duration=seconds, speed=speed, wsola_factors=factors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="A new directory for the bundle, sources and rendered PDF previews")
    args = parser.parse_args()
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    records = {}

    def add(name, path, mime, kind, gold, **facts):
        data = path.read_bytes()
        records[name] = dict(mime=mime, kind=kind, file=path.name, gold=gold,
                             sha256=digest(data), bytes=len(data), data=encode(data), **facts)

    build_pdfs(out, add)
    for codec, height, density, timing, sub in video_design():
        video(out, add, codec, height, density, timing, sub)
    build_other(out, add)
    corpus = {"schema": 1, "source": "\n".join(LINES), "gold": GOLD, "assets": records}
    packet = gzip.compress(json.dumps(corpus, ensure_ascii=False, sort_keys=True).encode(), mtime=0)
    (out / "media.json.gz").write_bytes(packet)
    print(json.dumps({"assets": len(records), "bundle_bytes": len(packet), "bundle_sha256": digest(packet)}))


def video_design():
    return ([(c, h, d, "steady", False) for c in ("h264", "av1") for h in (384, 768) for d in (45, 90)]
            + [("h264", 768, 70, timing, False) for timing in ("steady", "offset", "short")]
            + [("h264", 384, 140, "steady", False), ("av1", 384, 70, "short", False),
               ("h264", 768, 70, "steady", True)])


if __name__ == "__main__":
    main()
