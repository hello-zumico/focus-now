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
FWANT=$(python3 -c "import json,subprocess
c=json.load(open('/home/eb/.config/omarchy/focus-now.json'))
m=c.get('widthMultiplier',0.85)
e=(c.get('columns',{}).get('1') or {}).get('floating',{})
m=e.get('widthMultiplier',m)
ms=json.loads(subprocess.check_output(['hyprctl','-j','monitors']))
wa=[round((x['width']-x['reserved'][0]-x['reserved'][2])/x['scale']) for x in ms if x.get('focused')][0]
print(int(wa*m)-40, int(wa*m)+40)")
read FLO FHI <<< "$FWANT"
float_expand_check "zen float expanded (width mult ≈ share)" $ZEN $FLO $FHI
# per-workspace floating share override (columns.1.floating.widthMultiplier)
json_set .columns.1.floating.widthMultiplier 0.5; settle
float_expand_check "zen float per-ws mult 0.5 (~768)" $ZEN 640 880
json_set .columns.1.floating '{}'; settle
json_set .includeFloating false; settle
fn workspaceBase 1 dwindle; settle
fn workspaceMode 1 columns; settle
focus $DEVIN; settle
expand_check "devin expanded back on columns" $DEVIN 1200 1450

section "multipliers (global)"
json_set .widthMultiplier 0.5; settle
expand_check "devin expansion ~0.5 share" $DEVIN 640 880
check_range "siblings absorb the slack (~245)" "$(cw $ZEN)" 180 330
json_set .widthMultiplier 0.95; settle
expand_check "devin expansion ~0.95 share" $DEVIN 1200 1450

section "enabled toggle"
fn toggle; sleep 3; settle    # triggers hyprctl reload
focus $ZEN; settle
# disable releases ws1's lua binding back to a real layout — poll for it
ok=0
for i in $(seq 1 30); do
  tl=$(hyprctl -j workspaces | python3 -c "import json,sys;print(next(w['tiledLayout'] for w in json.load(sys.stdin) if w['id']==1))")
  [ "$tl" != "lua:columns" ] && [ "$tl" != "lua:tree" ] && [ "$tl" != "lua:rows" ] && { ok=1; break; }
  sleep 0.5
done
check "ws1 released to real layout while disabled" "$ok" 1
fn toggle; sleep 3; settle
focus $STEAM; settle
expand_check "steam expanded after re-enable" $STEAM 1000 1450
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
check_opt "groups off → render_titles restored" group:groupbar:render_titles 1
json_set .groups.enabled true; settle
check_opt "groups on → groupbar enabled" group:groupbar:enabled 1
check_opt "groups on → render_titles hidden" group:groupbar:render_titles 0
check_opt "groups on → indicator_height 0" group:groupbar:indicator_height 0
json_set .groups.height 40; settle
check_opt "groups height 40" group:groupbar:height 40
json_set .groups.height 26; settle
json_set .groups.orientation '"vertical"'; settle
check_opt "groups vertical → stacked" group:groupbar:stacked 1
json_set .groups.orientation '"horizontal"'; settle
check_opt "groups horizontal → unstacked" group:groupbar:stacked 0
json_set .groups.position '"left"'; settle
check_opt "groups left → gradients off" group:groupbar:gradients 0
json_set .groups.position '"top"'; settle
check_opt "groups top → gradients on" group:groupbar:gradients 1
json_set .groups.borderActive '"#00ff00"'; settle
check_opt "groups borderActive applied" group:col:border_active "ff00ff00 0deg"
json_set .groups.borderActive '"#f5c211"'; settle
json_set .groups.borderInactive '"#112233"'; settle
check_opt "groups borderInactive applied" group:col:border_inactive "ff112233 0deg"
json_set .groups.borderInactive '"#8a6d00"'; settle
json_set .groups.height 60; settle
check_opt "groups height clamps at 48" group:groupbar:height 48
json_set .groups.height 5; settle
check_opt "groups height clamps at 16" group:groupbar:height 16
json_set .groups.height 26; settle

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
expand_check "devin expanded on tree" $DEVIN 1200 1450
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
expand_check "devin expanded after re-preset" $DEVIN 1200 1450

section "workspace base scrolling"
fn workspaceBase 1 scrolling; settle
tl=$(hyprctl -j workspaces | python3 -c "import json,sys;print(next(w['tiledLayout'] for w in json.load(sys.stdin) if w['id']==1))")
check "base scrolling → scrolling layout" "$tl" "scrolling"
fn workspaceBase 1 dwindle; settle
fn workspaceMode 1 columns; settle
focus $DEVIN; settle
expand_check "expansion back after base cycle" $DEVIN 1200 1450

## ---------- Group 7: combinations ----------
section "combo: blur+transparency"
fn blurSize 6; fn transparencyOpacity 60; settle
check_opt "blur size 6" decoration:blur:size 6
check_opt "opacity 0.6" decoration:inactive_opacity 0.6
fn blurSize 10; fn transparencyOpacity 80; settle

section "combo: fullscreen+sticky multi-cover"
fn fullscreen; fn stickyOn; settle
# covers land via a debounced apply — poll each instead of racing the queue
for a in $DEVIN $ZEN $NAUT; do
  focus $a
  for i in $(seq 1 40); do [ "$(ctags $a | grep -c focus-now-fs)" == "1" ] && break; sleep 0.4; done
done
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
focus $ZEN; settle
check "no expansion under off+off" "$([ -n "$(cw $ZEN)" ] && [ "$(cw $ZEN)" -lt 800 ] && echo 1 || echo 0)" 1
json_set .hoverFocus true; fn near; settle
focus $DEVIN; settle
expand_check "expansion restored" $DEVIN 1200 1450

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
expand_check "expansion works after reload" $DEVIN 1200 1450

summary
