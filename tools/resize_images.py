#!/usr/bin/env python3
"""
Сжимает фото товаров для сайта: до 800 px по длинной стороне, JPG до ~120 КБ.

Использование:
    pip install pillow
    python3 tools/resize_images.py ПАПКА_С_ФОТО images/

Пример: python3 tools/resize_images.py ~/Downloads/cards images/
Готовые файлы появятся в images/ с тем же именем и расширением .jpg.
"""
import sys
from pathlib import Path
from PIL import Image, ImageOps

MAX_SIDE = 800
MAX_BYTES = 120 * 1024

def convert(src: Path, dst_dir: Path) -> None:
    img = ImageOps.exif_transpose(Image.open(src)).convert("RGB")
    img.thumbnail((MAX_SIDE, MAX_SIDE))
    dst = dst_dir / (src.stem + ".jpg")
    for q in (85, 80, 75, 70, 65, 60, 55, 50):
        img.save(dst, "JPEG", quality=q, optimize=True, progressive=True)
        if dst.stat().st_size <= MAX_BYTES:
            break
    print(f"{src.name} -> {dst} ({img.width}x{img.height}, {dst.stat().st_size // 1024} КБ)")

def main() -> None:
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(1)
    src_dir, dst_dir = Path(sys.argv[1]), Path(sys.argv[2])
    dst_dir.mkdir(parents=True, exist_ok=True)
    exts = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".bmp"}
    files = sorted(p for p in src_dir.iterdir() if p.suffix.lower() in exts)
    if not files:
        print("В папке нет фото")
    for f in files:
        try:
            convert(f, dst_dir)
        except Exception as e:  # noqa: BLE001
            print(f"Пропущен {f.name}: {e}")

if __name__ == "__main__":
    main()
