#!/usr/bin/env bash
# Renders the video of the app (docs/index.html?video=1) and encodes it.
#
#   bash render.sh                  frames 2160x2700 at 30 fps (2x supersampling, frames/), then encodes:
#                                     out/egouts-lille-1080x1350.mp4   H.264 crf 18 (LinkedIn)
#                                     ../docs/media/egouts-lille.mp4   H.264 crf 27 (web)
#                                     ../docs/media/poster.jpg         1080x1350, frame at POSTER_T
#                                     out/thumbnail.jpg                1080x1350, frame at THUMB_T
#   bash render.sh --preview        540x675 at 15 fps (frames/preview/) -> out/preview-540x675.mp4
#   bash render.sh --range 12:20    only the frames of that time range (s), no encoding
#   bash render.sh --resume         keep the frames already on disk
#   bash render.sh --encode         encoding only, from the frames on disk
#
# Needs: node (npm install in this folder), /usr/bin/google-chrome (or CHROME=...), ffmpeg.
set -euo pipefail
cd "$(dirname "$0")"

MODE=full
RANGE=""
RESUME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --preview) MODE=preview ;;
    --encode) MODE=encode ;;
    --range) RANGE="$2"; shift ;;
    --resume) RESUME="--skip-existing" ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

FPS=30
DURATION=45
POSTER_T=3.0     # the street photo, the ring on the cover and its tag
THUMB_T=18.0     # under the street: the pipe, the shaft and the estimated depth
OUT_W=1080
OUT_H=1350
# RGB screenshots to BT.709 video range, tagged as such.
COLOR="out_color_matrix=bt709:out_range=tv"
TAGS=(-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv)

mkdir -p out ../docs/media

encode() {  # encode <input pattern> <fps> <crf> <output>
  ffmpeg -hide_banner -loglevel error -y -framerate "$2" -i "$1" \
    -vf "scale=${OUT_W}:${OUT_H}:flags=lanczos:${COLOR},format=yuv420p" \
    -c:v libx264 -preset slow -crf "$3" -profile:v high -pix_fmt yuv420p "${TAGS[@]}" \
    -movflags +faststart "$4"
  echo "$4 ($(du -h "$4" | cut -f1))"
}

still() {  # still <time s> <output>
  local f
  f=$(printf 'frames/f%05d.png' "$(python3 -c "print(round($1 * $FPS))")")
  ffmpeg -hide_banner -loglevel error -y -i "$f" -vf "scale=${OUT_W}:${OUT_H}:flags=lanczos" -q:v 2 "$2"
  echo "$2 (from $f)"
}

if [ "$MODE" = preview ]; then
  node capture.mjs --preview --format jpeg ${RANGE:+--range "$RANGE"} $RESUME
  [ -n "$RANGE" ] && exit 0
  # 675 is odd and yuv420p needs even sizes: one more row.
  ffmpeg -hide_banner -loglevel error -y -framerate 15 -i frames/preview/f%05d.jpg \
    -vf "scale=540:676:flags=lanczos:${COLOR},format=yuv420p" -c:v libx264 -preset medium -crf 21 -pix_fmt yuv420p -movflags +faststart \
    out/preview-540x675.mp4
  echo "out/preview-540x675.mp4"
  exit 0
fi

if [ "$MODE" = full ]; then
  node capture.mjs --format png ${RANGE:+--range "$RANGE"} $RESUME
  [ -n "$RANGE" ] && exit 0
fi

# Encoding: every frame must be there.
N=$((DURATION * FPS))
HAVE=$(find frames -maxdepth 1 -name 'f*.png' | wc -l)
if [ "$HAVE" -lt "$N" ]; then
  echo "only $HAVE of $N frames in frames/: render the missing ones first (--resume)" >&2
  exit 1
fi
encode 'frames/f%05d.png' "$FPS" 18 out/egouts-lille-1080x1350.mp4
encode 'frames/f%05d.png' "$FPS" 27 out/egouts-lille-web.mp4
cp out/egouts-lille-web.mp4 ../docs/media/egouts-lille.mp4
echo "../docs/media/egouts-lille.mp4"
still "$POSTER_T" ../docs/media/poster.jpg
still "$THUMB_T" out/thumbnail.jpg
