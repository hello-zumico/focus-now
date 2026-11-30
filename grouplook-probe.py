#!/usr/bin/env python3
"""Capture the user's groupbar options before the overlay first applies.

The captured baseline persists to /tmp/focus-now-grouplook.json: a service
restart while the overlay is applied would otherwise probe the suppressed
values and "restore" them on disable, making the override permanent. If the
live options already match the overlay's own signature (no titles, all-zero
indicator/gap sizes), emit __overlay__ so the service marks the look applied
and a later disable restores defaults instead of the suppressed state.

The gradient getoption hex prints ABGR (alpha first); the lambda flips it
back to the rgba(rrggbbaa) form hl.config accepts.
"""
import json
import subprocess

STATE = "/tmp/focus-now-grouplook.json"

try:
    saved = open(STATE).read()
    if saved.strip():
        print(saved)
        raise SystemExit
except SystemExit:
    raise
except Exception:
    pass


def get(key):
    return json.loads(subprocess.check_output(
        ["hyprctl", "getoption", "group:groupbar:" + key, "-j"]))


o = {}
for k in ["enabled", "stacked", "render_titles", "gradients", "keep_upper_gap"]:
    o[k] = get(k)["bool"]
for k in ["height", "indicator_height", "indicator_gap", "gaps_out"]:
    o[k] = get(k)["int"]
for k in ["col.active", "col.inactive", "col.locked_active", "col.locked_inactive"]:
    h = get(k).get("gradient", "000000ff").split()[0]
    o[k] = "rgba(" + h[2:8] + h[0:2] + ")"

if not (o["render_titles"] or o["indicator_height"] or o["indicator_gap"] or o["gaps_out"]):
    print("__overlay__")
else:
    text = json.dumps(o)
    print(text)
    try:
        open(STATE, "w").write(text)
    except Exception:
        pass
