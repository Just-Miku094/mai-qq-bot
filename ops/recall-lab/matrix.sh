#!/usr/bin/env bash
# Usage: bash matrix.sh <trees> <policy-dir> <snapshot-dir> <new-private-results> <dev|holdout>
set -euo pipefail
umask 077
[[ $# = 5 && ( $5 = dev || $5 = holdout ) ]] || exit 2
tools=$(cd "$(dirname "$0")" && pwd -P)
trees=$(realpath "$1")
policy=$(realpath "$2")
snapshot=$(realpath "$3")
mkdir -m700 -- "$4"
out=$(realpath "$4")
phase=$5
label=$phase
if [[ $label = holdout ]];then label=hold;fi
mkdir -m700 "$out"/{home,tmp,data}
export TMPDIR="$out/tmp" HOME="$out/home" QQ_AGENT_DATA_DIR="$out/data"
export QQ_AGENT_SKIP_INDEX_WARM=1 QQ_AGENT_SKIP_NETWORK_PROBES=1 QQ_AGENT_SKIP_ACP_AUTO_PRUNE=1
cd "$tools"
python3 -IB freeze/audit.py "$snapshot" >"$out/integrity.json"
for turn in 1 2; do
  modes=(baseline entity bm25 guard exact)
  if [[ $turn = 2 ]];then modes=(exact guard bm25 entity baseline);fi
  for mode in "${modes[@]}";do
    echo "$phase $turn $mode"
    root="$trees/$mode"
    for series in cases unlabeled;do
      REPLAY_PRIVATE_FLAGS=1 node --no-warnings real.mjs "$root" "$policy" "$snapshot" "$phase" "$series" >"$out/$mode-$turn-$series.json"
    done
    node --no-warnings safety/synthetic.mjs --app "$root" --split "$label" >"$out/$mode-$turn-synthetic.json"
  done
done
echo complete >"$out/finished"
