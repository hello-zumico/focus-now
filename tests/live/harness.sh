#!/bin/bash
# focus-now live settings test harness
FN="qs -p /usr/share/omarchy/shell ipc call focus-now"
PASS=0; FAIL=0; declare -a FAILURES

check() { # desc, actual, expected
  if [ "$2" == "$3" ]; then PASS=$((PASS+1)); echo "  PASS $1 = $2";
  else FAIL=$((FAIL+1)); FAILURES+=("$1: got '$2' want '$3'"); echo "  FAIL $1 — got '$2' want '$3'"; fi
}
check_range() { # desc, actual, min, max
  if [ -n "$2" ] && [ "$2" -ge "$3" ] && [ "$2" -le "$4" ]; then PASS=$((PASS+1)); echo "  PASS $1 = $2 (in $3..$4)";
  else FAIL=$((FAIL+1)); FAILURES+=("$1: got '$2' want $3..$4"); echo "  FAIL $1 — got '$2' want $3..$4"; fi
}
fn() { $FN "$@" 2>/dev/null | tail -1; }
getopt_raw() { hyprctl -j getoption "$1" 2>/dev/null | python3 -c "
import json,sys
d=json.load(sys.stdin)
if not d.get('set'): print('unset')
elif 'bool' in d: print(1 if d['bool'] else 0)
elif 'int' in d: print(d['int'])
elif 'float' in d: print(round(d['float'],4))
elif 'gradient' in d: print(d['gradient'])
else: print(d.get('str') or d.get('custom') or '?')" 2>/dev/null; }

float_expand_check() { # desc, addr, min, max — floating expansion needs
  # focus + pointer inside; poll ~30s re-running the focus/raise/warp cycle
  local w a=$2
  local o=$(other_addr $a)
  for i in $(seq 1 40); do
    w=$(cw "$a")
    [ -n "$w" ] && [ "$w" -ge "$3" ] && [ "$w" -le "$4" ] && {
      [ $i -gt 1 ] && { RETRIED=$((RETRIED+1)); echo "  PASS(retry$i) $1 = $w (in $3..$4)"; PASS=$((PASS+1)); } || check_range "$1" "$w" "$3" "$4"
      return
    }
    case $i in
      1|10|20|30)
        [ -n "$o" ] && focus "$o"
        sleep 0.3
        focus "$a"; sleep 0.4
        hyprctl eval 'hl.dispatch(hl.dsp.window.bring_to_top({ window = "address:'"$a"'" }))' >/dev/null 2>&1; sleep 0.4
        hyprctl eval "hl.dispatch(hl.dsp.cursor.move({ x = $(cx $a) + $(cw $a) // 2, y = $(cy $a) + $(ch $a) // 2 }))" >/dev/null 2>&1
        ;;
    esac
    sleep 0.5
  done
  check_range "$1" "$w" "$3" "$4"
}


cover_check() { # desc, addr — poll ~25s for the fs cover tag
  local n=0
  for i in $(seq 1 50); do
    n=$(ctags "$2" | grep -c focus-now-fs)
    [ "$n" == "1" ] && break
    sleep 0.5
  done
  check "$1" "$n" 1
}

release_check() { # desc, addr — poll ~25s for the cover tag to clear
  local n=1
  for i in $(seq 1 50); do
    n=$(ctags "$2" | grep -c focus-now-fs)
    [ "$n" == "0" ] && break
    sleep 0.5
  done
  check "$1" "$n" 0
}

getopt_() { for i in 1 2 3 4 5 6; do v=$(getopt_raw "$1"); [ -n "$v" ] && { echo "$v"; return; }; sleep 0.5; done; }
cfield() { # addr, python expr on client dict c
  hyprctl -j clients | python3 -c "
import json,sys
addr='$1'
for c in json.load(sys.stdin):
    if c['address']==addr: print($2); break" 2>/dev/null
}
cw() { cfield "$1" "c['size'][0]"; }          # width
cy() { cfield "$1" "c['at'][1]"; }
ch() { cfield "$1" "c['size'][1]"; }
cx() { cfield "$1" "c['at'][0]"; }
ctags() { cfield "$1" "','.join(c['tags'])"; }
cfloat() { cfield "$1" "c['floating']"; }
focus() { # poll until the address is actually active (eval channel can drop calls mid-apply)
  for i in $(seq 1 15); do
    hyprctl eval "hl.dispatch(hl.dsp.focus({ window = \"address:$1\" }))" >/dev/null 2>&1
    sleep 0.4
    [ "$(active)" == "$1" ] && return 0
  done
  echo "  WARN focus $1 never landed"; return 1
}
active() { hyprctl -j activewindow | python3 -c "import json,sys;print(json.load(sys.stdin)['address'])" 2>/dev/null; }
lua() { hyprctl eval "$1" >/dev/null 2>&1; }
lua_out() { rm -f /tmp/luaout; hyprctl eval "hl.exec_cmd('echo \\\"' .. ($1) .. '\\\" > /tmp/luaout')" >/dev/null 2>&1; sleep 0.3; sed 's/^"//;s/"$//' /tmp/luaout 2>/dev/null; }
poll() { # condition_cmd, tries, interval — return 0 when condition true
  for i in $(seq 1 ${2:-20}); do eval "$1" && return 0; sleep ${3:-0.5}; done; return 1; }
section() { echo; echo "=== $1 ==="; }
summary() { echo; echo "TOTALS: $PASS pass, $FAIL fail"; for f in "${FAILURES[@]}"; do echo "  FAILED: $f"; done; }

# Resolve window addresses by class on ws1 (adjust classes to your session)
addr_of() { hyprctl -j clients | python3 -c "
import json,sys
for c in json.load(sys.stdin):
    if c['workspace']['id']==1 and '$1' in c['class'].lower(): print(c['address']); break" 2>/dev/null; }
DEVIN=$(addr_of devin); ZEN=$(addr_of zen); NAUT=$(addr_of naut); STEAM=$(addr_of steam); OMARCHIST=$(addr_of omarchist)
echo "windows: DEVIN=$DEVIN ZEN=$ZEN NAUT=$NAUT STEAM=$STEAM"
engine() { awk -v n="$1" '$1=="ws"&&$2==n{print $3}' /home/eb/.local/state/focus-now-columns.txt; }

# settle: wait until no apply.js in flight and the trace is quiet ~1s
settle() {
  local i s
  for i in $(seq 1 150); do
    pgrep -f "node.*apply\.js" >/dev/null 2>&1 && { sleep 0.3; continue; }
    s=$(stat -c %s /tmp/focus-now-trace.log 2>/dev/null)
    sleep 1
    [ "$(stat -c %s /tmp/focus-now-trace.log 2>/dev/null)" == "$s" ] && ! pgrep -f "node.*apply\.js" >/dev/null 2>&1 && return 0
  done
  echo "  WARN settle timed out"; return 1
}
# settle_until: poll a condition for up to ~40s, settling first
settle_until() { settle; poll "$1" 40 0.8; }

# check_opt: poll a hyprctl option until it reaches expected (config writes
# propagate through the FileView reload pipeline — no apply activity to settle on)
check_opt() { # desc, option, expected
  local v
  for i in $(seq 1 40); do
    v=$(getopt_ "$2")
    [ "$v" == "1.0" ] && v=1
    [ "$v" == "$3" ] && { check "$1" "$v" "$3"; return; }
    sleep 0.6
  done
  check "$1" "$v" "$3"
}

# expand_check: focus + settle + width assert, retried — a focus event swallowed
# by transition churn converges on retry; a real expansion defect fails all tries.
RETRIED=0
other_addr() { # pick any ws1 window that isn't $1 — used to blur focus for a real event
  hyprctl -j clients | python3 -c "import json,sys
ws=[c for c in json.load(sys.stdin) if c['workspace']['id']==1 and c['address']!='$1']
print(ws[0]['address'] if ws else '')"
}

expand_check() { # desc, addr, min, max — poll up to ~30s; if the target is
  # already focused, blur to a sibling first so the refocus is a real event
  local w a=$2
  for i in $(seq 1 40); do
    w=$(cw "$a")
    [ -n "$w" ] && [ "$w" -ge "$3" ] && [ "$w" -le "$4" ] && {
      [ $i -gt 1 ] && { RETRIED=$((RETRIED+1)); echo "  PASS(retry$i) $1 = $w (in $3..$4)"; PASS=$((PASS+1)); } || check_range "$1" "$w" "$3" "$4"
      return
    }
    case $i in
      1) [ "$(active)" == "$a" ] && { local o=$(other_addr $a); [ -n "$o" ] && focus $o; } ;;
      5|15|25) focus "$a" ;;
      *) sleep 0.5 ;;
    esac
    sleep 0.3
  done
  check_range "$1" "$w" "$3" "$4"
}
