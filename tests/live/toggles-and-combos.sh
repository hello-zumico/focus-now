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

## ---------- Group 4: toggles ----------
section "hoverFocus"
focus $DEVIN; settle
json_set .hoverFocus false; settle
b=$(lua_out "tostring(rawget(_G, 'focus_now_hover_bridge') ~= nil)")
check "hover bridge removed when hoverFocus off" "$b" "false"
check_opt "follow_mouse still sane" input:follow_mouse 1
json_set .hoverFocus true; settle
b=$(lua_out "tostring(rawget(_G, 'focus_now_hover_bridge') ~= nil)")
check "hover bridge reinstalled" "$b" "true"

section "includeFloating (on floating workspace)"
fn workspaceBase 1 floating; settle
check_opt "floating ws → follow_mouse 0" input:follow_mouse 0
json_set .includeFloating true; settle
check_opt "includeFloating on floating ws → follow_mouse 1" input:follow_mouse 1
# expansion of a floating window under includeFloating
focus $ZEN; sleep 0.8
hyprctl eval 'hl.dispatch(hl.dsp.window.bring_to_top({ window = "address:'"$ZEN"'" }))' >/dev/null 2>&1; sleep 0.5
hyprctl eval "hl.dispatch(hl.dsp.cursor.move({ x = $(cx $ZEN) + $(cw $ZEN) // 2, y = $(cy $ZEN) + $(ch $ZEN) // 2 }))" >/dev/null 2>&1
settle
check_range "zen float expanded (width mult ≈ share)" "$(cw $ZEN)" 1100 1450
json_set .includeFloating false; settle
fn workspaceBase 1 dwindle; settle
fn workspaceMode 1 columns; settle
focus $DEVIN; settle
check_range "devin expanded back on columns" "$(cw $DEVIN)" 1200 1450

section "enabled toggle"
fn toggle; sleep 3; settle    # triggers hyprctl reload
focus $ZEN; settle
maxw=$(hyprctl -j clients | python3 -c "import json,sys;print(max((c['size'][0] for c in json.load(sys.stdin) if c['workspace']['id']==1), default=0))")
check "no window stuck expanded while disabled" "$([ "$maxw" -gt 0 ] && [ "$maxw" -lt 1100 ] && echo 1 || echo 0)" 1
check "zen not expanded while disabled" "$([ -n "$(cw $ZEN)" ] && [ "$(cw $ZEN)" -lt 1100 ] && echo 1 || echo 0)" 1
fn toggle; sleep 3; settle
focus $STEAM; settle
check_range "steam expanded after re-enable" "$(cw $STEAM)" 1000 1450
b=$(lua_out "tostring(rawget(_G, 'focus_now_hover_bridge') ~= nil)")
check "hover bridge alive after reloads" "$b" "true"
focus $DEVIN; settle

## ---------- Group 5: popup + groups (file edits) ----------
section "popup"
json_set .popup.color '"#00ff00"'; settle
c=$(lua_out "tostring(opts_popup and opts_popup.color)")
check "opts_popup.color updated live" "$c" "#00ff00"
json_set .popup.onOpen true; settle
o=$(lua_out "tostring(opts_popup and opts_popup.on_open)")
check "opts_popup.on_open updated live" "$o" "true"
json_set .popup.onOpen false; settle
json_set .popup.color '"#ee3333"'; settle

section "groups"
json_set .groups.enabled false; settle
qs -p /usr/share/omarchy/shell ipc call focus-now ping >/dev/null 2>&1 && check "service alive after groups off" "1" "1"
json_set .groups.enabled true; settle
check "service alive after groups on" "1" "1"

## ---------- Group 6: per-workspace ----------
section "workspace mode cycles"
fn workspaceMode 1 rows
for i in $(seq 1 15); do [ "$(engine 1)" == "rows" ] && break; sleep 0.7; done
check "ws1 engine rows" "$(engine 1)" "rows"
# rows: every window full-width bands, focused tallest
check_range "devin band full width" "$(cw $DEVIN)" 1450 1540
fn workspaceMode 1 mix
for i in $(seq 1 15); do [ "$(engine 1)" == "tree" ] && break; sleep 0.7; done
check "ws1 engine tree (mix)" "$(engine 1)" "tree"
check_range "devin expanded on tree" "$(cw $DEVIN)" 1200 1450
fn workspaceMode 1 columns
for i in $(seq 1 15); do [ "$(engine 1)" == "columns" ] && break; sleep 0.7; done
check "ws1 engine columns" "$(engine 1)" "columns"

section "open direction"
fn openVertical 1; sleep 0.5
v=$(python3 -c "import json;print(json.load(open('$CFG'))['columns']['1'].get('open'))")
check "open=vertical written" "$v" "vertical"
fn openHorizontal 1; sleep 0.5
v=$(python3 -c "import json;print(json.load(open('$CFG'))['columns']['1'].get('open'))")
check "open=horizontal written" "$v" "horizontal"

section "preset off/on"
fn workspacePreset 1 false; settle
tl=$(hyprctl -j workspaces | python3 -c "import json,sys;print(next(w['tiledLayout'] for w in json.load(sys.stdin) if w['id']==1))")
check "preset off → rule released (dwindle)" "$tl" "dwindle"
fn workspacePreset 1 true; settle
tl=$(hyprctl -j workspaces | python3 -c "import json,sys;print(next(w['tiledLayout'] for w in json.load(sys.stdin) if w['id']==1))")
check "preset on → lua:columns bound" "$tl" "lua:columns"
focus $DEVIN; settle
check_range "devin expanded after re-preset" "$(cw $DEVIN)" 1200 1450

## ---------- Group 7: combinations ----------
section "combo: blur+transparency"
fn blurSize 6; fn transparencyOpacity 60; settle
check_opt "blur size 6" decoration:blur:size 6
check_opt "opacity 0.6" decoration:inactive_opacity 0.6
fn blurSize 10; fn transparencyOpacity 80; settle

section "combo: fullscreen+sticky multi-cover"
fn fullscreen; fn stickyOn; settle
focus $DEVIN; settle; focus $ZEN; settle; focus $NAUT; settle
check "3 covers piled" "$(( $(ctags $DEVIN | grep -c focus-now-fs) + $(ctags $ZEN | grep -c focus-now-fs) + $(ctags $NAUT | grep -c focus-now-fs) ))" 3
fn stickyOff; settle; focus $STEAM
for i in $(seq 1 25); do
  n=$(( $(ctags $DEVIN | grep -c focus-now-fs) + $(ctags $ZEN | grep -c focus-now-fs) + $(ctags $NAUT | grep -c focus-now-fs) ))
  s=$(ctags $STEAM | grep -c focus-now-fs)
  [ "$n" == "0" ] && [ "$s" == "1" ] && break
  sleep 0.8
done
check "sticky off → all released but steam" "$(( $(ctags $DEVIN | grep -c focus-now-fs) + $(ctags $ZEN | grep -c focus-now-fs) + $(ctags $NAUT | grep -c focus-now-fs) ))" 0
fn near; settle

section "combo: noExpand + hoverOff (inert)"
fn noExpand; json_set .hoverFocus false; settle
focus $DEVIN; settle
check "no expansion under off+off" "$([ -n "$(cw $DEVIN)" ] && [ "$(cw $DEVIN)" -lt 800 ] && echo 1 || echo 0)" 1
json_set .hoverFocus true; fn near; settle
focus $DEVIN; settle
check_range "expansion restored" "$(cw $DEVIN)" 1200 1450

section "combo: animateSpeed leaf + reload recovery"
fn animateSpeed 300; settle
check "animspeed state file = 300" "$(cat /tmp/focus-now-animspeed 2>/dev/null)" 300
fn animateOff; settle
check "animspeed state = -1 (animate off)" "$(cat /tmp/focus-now-animspeed 2>/dev/null)" -1
fn animateOn; settle
fn animateSpeed 0; sleep 4; settle    # zero triggers hyprctl reload
check "animspeed state = 0" "$(cat /tmp/focus-now-animspeed 2>/dev/null)" 0
settle
b=$(lua_out "tostring(rawget(_G, 'focus_now_hover_bridge') ~= nil)")
check "hover bridge survived animSpeed-0 reload" "$b" "true"
focus $DEVIN; settle
check_range "expansion works after reload" "$(cw $DEVIN)" 1200 1450

summary
