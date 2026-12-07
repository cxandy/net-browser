#!/usr/bin/env bash
# 拉取 tesseract 语言包到项目 tessdata/（屏幕 OCR 用）。
# 系统 tesseract 自带 eng/osd，但中文模型 chi_sim 通常需要单独安装。
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p tessdata
SYS_TESSDATA="${SYS_TESSDATA:-/usr/share/tesseract-ocr/5/tessdata}"

fetch() {
  local name="$1" size="$2"
  if [ -f "tessdata/$name" ] && [ "$(stat -c%s "tessdata/$name" 2>/dev/null || echo 0)" -ge "$size" ]; then
    echo "✓ $name 已存在"
    return 0
  fi
  for url in \
    "https://raw.githubusercontent.com/tesseract-ocr/tessdata/main/$name" \
    "https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata@main/$name" \
    "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/$name"; do
    echo "  尝试下载 $name：$url"
    if curl -fL --connect-timeout 15 -m 600 -o "tessdata/$name.part" "$url" \
      && [ "$(stat -c%s "tessdata/$name.part")" -ge "$size" ]; then
      mv "tessdata/$name.part" "tessdata/$name"
      echo "✓ $name 下载完成"
      return 0
    fi
    rm -f "tessdata/$name.part"
  done
  echo "✗ $name 下载失败，请手动放置到 tessdata/" >&2
  return 1
}

# eng / osd 优先从系统目录复制，体积小、免下载
for name in eng osd; do
  if [ ! -f "tessdata/$name.traineddata" ] && [ -f "$SYS_TESSDATA/$name.traineddata" ]; then
    cp "$SYS_TESSDATA/$name.traineddata" "tessdata/$name.traineddata"
    echo "✓ $name 从系统复制"
  fi
done

fetch chi_sim.traineddata 20000000
fetch eng.traineddata 3000000 || true
fetch osd.traineddata 5000000 || true

ls -lh tessdata/*.traineddata 2>/dev/null || true
echo "OCR 语言包已就绪：$PWD/tessdata"
