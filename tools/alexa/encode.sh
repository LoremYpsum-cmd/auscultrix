#!/bin/sh
# WAV recordings (alexa/audio-wav) → MP3 for Alexa (alexa/audio), at −20 LUFS
# (the panel plays at about −28 LUFS; a speaker needs more level next to the voice).
set -e
cd "$(dirname "$0")/../.."
mkdir -p alexa/audio
for w in alexa/audio-wav/*.wav; do
  id=$(basename "$w" .wav)
  ffmpeg -v error -y -i "$w" -af loudnorm=I=-20:TP=-1.5:LRA=11 -ar 44100 -c:a libmp3lame -b:a 80k "alexa/audio/$id.mp3"
  echo "$id.mp3"
done
