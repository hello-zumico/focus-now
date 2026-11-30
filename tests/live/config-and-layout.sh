#!/bin/bash
source "$(dirname "$0")/harness.sh"
CFG=/home/eb/.config/omarchy/focus-now.json
json_set() { python3 - "$CFG" "$1" "$2" <<'PY'
import json,sys
p,expr,val=sys.argv[1],sys.argv[2],sys.argv[3]
d=json.load(open(p))
keys=expr.strip('.').split('.')
o=d
for k in keys[:-1]:
    o=o.setdefault(k,{})
try: o[keys[-1]]=json.loads(val)
except: o[keys[-1]]=val
json.dump(d,open(p,'w'),indent=2)
PY
}
CFGJ() { python3 -c "import json;d=json.load(open('$CFG'));$1"; }

## ---------- Group 1: config-observable ----------
section "blur"
fn blurEnabled off; settle; check_opt "blurEnabled off → blur:enabled" decoration:blur:enabled 0
fn blurEnabled on;  settle; check_opt "blurEnabled on → blur:enabled" decoration:blur:enabled 1
fn blurSize 4;      settle; check_opt "blurSize 4" decoration:blur:size 4
fn blurPasses 3;    settle; check_opt "blurPasses 3" decoration:blur:passes 3
fn blurSize 10; fn blurPasses 2; settle

section "transparency"
fn transparencyOpacity 50; settle; check_opt "opacity 50 → inactive_opacity 0.5" decoration:inactive_opacity 0.5
fn transparencyEnabled off; settle; check_opt "transparency off → inactive_opacity 1" decoration:inactive_opacity 1
fn transparencyEnabled on; settle; check_opt "opacity re-applied 0.5" decoration:inactive_opacity 0.5
fn transparencyOpacity 80; settle

section "mouseRefocus (file)"
json_set .mouseRefocus true; settle
check_opt "mouseRefocus on → mouse_refocus" input:mouse_refocus 1
check_opt "mouseRefocus on → no_warps" cursor:no_warps 0
json_set .mouseRefocus false; settle
check_opt "mouseRefocus off → mouse_refocus" input:mouse_refocus 0
check_opt "mouseRefocus off → no_warps" cursor:no_warps 1

## ---------- Group 2: layout settings ----------
section "collapseSize"
focus $STEAM; settle
fn collapseSize 100; settle   # emit may need a refresh; collapse applies on next apply
focus $ZEN; settle
# poll for the sibling to LAND in the sliver range — >=85 alone is satisfied
# by a still-expanded window on the first read.
for i in $(seq 1 40); do w=$(cw $DEVIN); [ -n "$w" ] && [ "$w" -ge 85 ] && [ "$w" -le 130 ] && break; sleep 0.5; done
check_range "zen sibling sliver ~100" "$(cw $DEVIN)" 85 130
fn collapseSize 57; settle

section "expandMode near"
fn near; settle
focus $DEVIN; settle
expand_check "devin expanded ~1328" $DEVIN 1200 1450
for i in $(seq 1 40); do w=$(cw $ZEN); [ -n "$w" ] && [ "$w" -ge 10 ] && [ "$w" -le 60 ] && break; sleep 0.5; done
check_range "zen collapsed ~32" "$(cw $ZEN)" 10 60

section "expandMode off"
fn noExpand; settle
focus $STEAM; settle
w=$(cw $STEAM)
check "steam NOT expanded under expand=off" "$([ -n "$w" ] && [ "$w" -lt 800 ] && echo 1 || echo 0)" 1
fn near; settle

section "expandMode fullscreen"
fn fullscreen; settle
focus $NAUT; settle
cover_check "naut covered tag" $NAUT
for i in $(seq 1 30); do [ "$(cfloat $NAUT)" == "True" ] && break; sleep 0.5; done
check "naut floating" "$(cfloat $NAUT)" "True"
for i in $(seq 1 30); do [ "$(cx $NAUT)" == "0" ] && break; sleep 0.5; done
check "naut at 0,0" "$(cx $NAUT)" 0
check_range "naut cover width" "$(cw $NAUT)" 1500 1560

section "stickyFullscreen"
focus $DEVIN; settle
cover_check "devin covered" $DEVIN
fn stickyOn; settle
focus $ZEN; settle
cover_check "devin stays covered under sticky" $DEVIN
for i in $(seq 1 30); do [ "$(cfloat $DEVIN)" == "True" ] && break; sleep 0.5; done
check "devin still floating under sticky" "$(cfloat $DEVIN)" "True"
cover_check "zen covered under sticky" $ZEN
fn stickyOff; settle
focus $STEAM
for i in $(seq 1 30); do
  [ "$(ctags $DEVIN | grep -c focus-now-fs)" == "0" ] && [ "$(ctags $ZEN | grep -c focus-now-fs)" == "0" ] && [ "$(ctags $STEAM | grep -c focus-now-fs)" == "1" ] && break
  sleep 0.8
done
release_check "devin released when sticky off" $DEVIN
release_check "zen released when sticky off" $ZEN
cover_check "steam covered" $STEAM
fn near; settle; focus $DEVIN; settle

## ---------- Group 3: timing ----------
section "hoverDelay"
fn hoverDelay 100; settle
focus $ZEN
t0=$(date +%s%N)
for i in $(seq 1 40); do w=$(cw $ZEN); [ -n "$w" ] && [ "$w" -gt 1000 ] && break; sleep 0.05; done
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
check_range "expansion lands fast w/ 100ms delay" "$ms" 0 1500
fn hoverDelay 2000; settle
# hoverDelay is the service's focus-event debounce — a dispatch focus runs the
# same path (synthetic cursor warps can't produce real pointer-enter events).
# Precondition: steam must be a collapsed sliver, else the first width poll
# reads a stale expansion and exits the loop instantly.
focus $NAUT; settle
for i in $(seq 1 30); do w=$(cw $STEAM); [ -n "$w" ] && [ "$w" -lt 400 ] && break; sleep 0.4; done
t0=$(date +%s%N)
focus $STEAM
for i in $(seq 1 300); do w=$(cw $STEAM); [ -n "$w" ] && [ "$w" -gt 1000 ] && break; sleep 0.05; done
ms=$(( ($(date +%s%N) - t0) / 1000000 ))
check_range "steam expansion respects ~2.5s delay" "$ms" 1500 24000
check "steam eventually expanded" "$([ -n "$(cw $STEAM)" ] && [ "$(cw $STEAM)" -gt 1000 ] && echo 1 || echo 0)" 1
fn hoverDelay 120; settle

section "fullscreenDelay"
fn fullscreen; settle; focus $DEVIN; settle
check "devin covered for delay test" "$(ctags $DEVIN | grep -c focus-now-fs)" 1
fn fullscreenDelay 2000; settle
for i in $(seq 1 8); do
  hyprctl eval 'hl.dispatch(hl.dsp.window.float({window="address:'$DEVIN'",action="toggle"}))' >/dev/null 2>&1
  sleep 0.5
  [ "$(cfloat $DEVIN)" == "False" ] && break
done
sleep 0.7
check "devin tiled during hold" "$(cfloat $DEVIN)" "False"
check "devin tag stripped during hold" "$(ctags $DEVIN | grep -c focus-now-fs)" 0
sleep 3
check "devin re-covered after 2s hold" "$(ctags $DEVIN | grep -c focus-now-fs)" 1
fn fullscreenDelay 5000; fn near; settle; focus $DEVIN; settle

summary
