
## Apply architecture

The dwindle path in apply.js is a **single-shot batch**: pins are
bounded by a persistent pin-memory (`/tmp/focus-now-pins.json`, keyed by
hyprctl-path + workspace + member spec). Invariants:

- A resize target attempted twice is accepted wherever it landed — never
  re-attempted. Ordinary residue is accepted after the first attempt.
- The pin spec is position-ordered along the comb axis, so a movewindow
  reshuffle earns every member a fresh attempt budget.
- Pins emit shallow→deep along the comb axis (lean direction detected by a
  probe pin, cached per spec); each pin reserves deeper leaves' shares
  plus ~12px gap pads so the comb tail cannot starve.
- Focused window is free-filled when it is the deepest leaf (siblings
  pinned to collapseSize leave it the remainder); elsewhere it gets a
  feasible-bounded pin capped by `span − Σ sibling floors`.
- Corrective sweep is shrink-only; nothing ever grows back (no rebounds).
- Damage (≤0 or under floor) escalation ladder per window set, 15s
  cooldowns: flatten ≤2 → mode-cycle rebuild ≤1 → bandNormalize ≤1,
  then only invisible absolute rescues (uncapped — a hidden window must
  always be recovered).

## The arithmetic wall and the band fallback

Dwindle clamps make `collapseSize` undeliverable on the column axis at
high window counts: `Σ(siblings)×(collapseSize+~12px pads) + focused`
exceeds the span, so ~1–2 leaves always squeeze ≤0 — every restructure
relocates the wedge rather than eliminating it, and root orientation is
fixed so movetoroot/togglesplit chains re-columize whatever they move.

`bandNormalize` is the terminal rung: it switches the workspace to the
flat **lua:rows** layout (every leaf a full-width band, collapse on the
height axis, exact-rect `geom` layoutmsg — no clamps). It calls the
service's own `workspaceMode` IPC via `hl.exec_cmd` (stays on the
hyprctl-eval channel so tests' hyprctl mock intercepts it), which writes
`columns.<ws>.mode="rows"` in `~/.config/omarchy/focus-now.json` — without
that write the service's reconcile loop re-asserts the dwindle preset and
reverts the rule. Fallback: `hl.workspace_rule` + the same config write.

Non-comb (mixed band/column) trees get shrink-only sibling pins with no
focused pixel pin; wedge recovery uses a bounded movetoroot (rescN ≤3
damaged applies per spec, per-leaf 30s cooldown).

## lua:tree — the dwindle emulator

`mode="mix"` no longer targets real dwindle: `workspaceDesiredLayout` maps
mix to **lua:tree**, a lua-registered binary-split layout in columns.lua
that emulates dwindle semantics (split-focused insert by aspect,
togglesplit flips the parent split, directional move swaps leaf position,
resize adjusts the nearest ancestor ratio, movetoroot promotes) while
rendering by ratio subdivision — leaves can never clamp or go negative,
so the entire wedge/ladder/budget machinery is bypassed on managed
workspaces.

The apply contract is the **`sizes`** verb (`sizes a:w,h ...`): apply.js
runs the same `Model.layoutTargets` planner as dwindle (which emits
per-window sizes, not positions).

**Collapse contract — do not regress:** `tree_solve_render` renders
EVERY non-focused subtree at its collapse minimum (`collapseSize` +
border/gap pads) and free-fills the focused subtree with the remainder —
the same "siblings pinned to collapseSize" rule the dwindle path uses.
Demand sizes only contribute each leaf's minimum and focused flag; a
large non-focused demand is deliberately ignored. The same contract
applies inside `tree_leaf_place`: the focused leaf always fills its
solved box (geom overrides are bypassed for it), and any leaf's geom
rect is clamped INTO the box — a stale exact rect must never leave the
focused window under-expanded with empty margins, nor pop a collapsed
leaf out of its cell. This was once "fixed"
into demand-proportional splits (siblings kept ~40% shares) and the
user rejected it: non-focused windows must ALWAYS be slivers at the
collapse size, focus switches collapse the old leaf and expand the new
one. If every window renders as a big square-ish panel instead, the
cause is `sizes`/`geom` emits being dropped (e.g. the hover-release
freeze — see `verb_frozen`) leaving the resting 50/50 ratios, NOT the
split math. **Expansion follows focus, never the pointer:** while the
freeze is armed (pointer off every window), an apply whose target is
still the active window is a deliberate focus change — dock click,
keybind, IPC — and must clear `hover_released` via
`focus_now_set_hover_release(false)` before emitting; a stale
hover-armed apply fails `active() == requestedAddress` and stays
frozen. Oversubscribed minimums fall back to `tree_grid_render`.
Node ratios are never mutated by the overlay; they persist into the
tree (serialized as `t` lines in the state file) so the resting
arrangement survives `hyprctl reload`.

Shrink-refusal floors (unshrinkable clients): some clients — heavy
browsers mid-reflow, Electron/Qt minimum-size windows — cannot or will
not render at the collapse sliver. A self-rescheduling 1s watchdog
(`shrink_watchdog`) compares each placed leaf's live client size
against the `cw`/`ch` target recorded in `placed_rects`; >24px excess
on either axis for 4s sustained records the live size as that leaf's
floor in `leaf_min_overrides` (module GLOBAL, capped at half the
monitor per axis) — the solver then gives the leaf a wider compartment
and the window STAYS TILED. NEVER float refusers: the previous
float-them-as-dialogs design is why windows (devin-desktop, omawrite)
"popped out of the layout on their own" — focus churn collapsed a
min-size app, it physically could not comply, and 4s later it was a
floating window the user never asked for. Floating main windows read
as the desktop randomly popping windows out.

Detection rules, all hard-won:
- Refusal requires EVIDENCE OF DELIVERY: oversize only counts when
  `placed_rects[a].at` (stamped on every real place dispatch) is within
  4s. Non-conformance without a recent configure is a skipped/bailed
  apply, not refusal — the client was never even asked.
- Only a STATIC oversize is evidence: ANY significant size change
  between ticks (>8px either direction) resets the clock. A client
  whose size moves is in flux (booting VM cycling resolutions,
  mid-reflow browser), and a floor recorded from a moving target is
  a bogus snapshot. qemu once floored at exactly the half-monitor cap
  this way: squeezed while its guest boot-churned, then stuck because
  the floor itself prevented ever re-testing smaller — the circular
  trap. Earlier "shrinking resets" alone was insufficient: zen once
  recorded 1536x864 (pre-collapse full size) as a "minimum", minimums
  oversubscribed the workarea, the grid fallback's own assert killed
  the render, and the workspace froze at resting ratios — the
  recurring "windows split into 4 panes" report. Any floor near
  full-screen is always bogus.
- STARTUP GRACE: no refusal accrues in a window's first 20s —
  configures are not timely during init (fn_opened_at).
- Sustained time is 8s (was 4s): scaling a VM display or reflowing
  a heavy page is expensive; busy-but-compliant clients need slack.
- EXONERATION (`leaf_compliant`, module global, per-axis {w,h}): a
  client honoring a genuinely small cell (either target axis <=120px)
  has proven it can shrink — that axis's floor clears and is never
  recorded again. This is what breaks the circular trap permanently.
- EXPIRY: floors older than 15min (ov.at) are dropped and retested —
  the circular trap means nothing else can heal a bogus recording;
  genuine static refusers re-record within seconds, exonerated
  compliers never do.
- Only the exceeding axis earns a floor; the other axis would inherit
  a bogus minimum from whatever size the client happened to be at.
- Decay: a compliant client rendering below its recorded floor proves
  the floor overshot, so the watchdog relaxes it toward the observed
  size. Decay mostly heals freeze/stale states — static-only evidence,
  exoneration and expiry are the real defenses.
- Every entry in the watchdog tick is inside its OWN pcall:
  `hl.get_windows` hands out mid-teardown windows whose field access
  raises, and one bad entry aborting the loop starves the decay pass
  for every entry after it. The tick body is pcalled too, and the
  chain reschedules BEFORE the body — one error must never kill it.
- Overrides and exoneration prune on window close; when a solve fails
  the umbrella clears overrides for that tree (genuine refusers
  re-record within seconds).

Small fixed-size windows are DIALOGS — float them: a client small on
both axes (<=700x500) refusing shrink in both axes is a fixed-size
dialog trapped in the tiling layout. Tiling one is pure harm: collapsed
it is a useless sliver, and focused its frame jumps to the expanded box
while the client stays small — the window leaps out from under the
cursor and hover focus instantly lands on whatever rearranged
underneath (devin's 388x125 "Can't Connect" electron dialog always lost
focus to virt-manager: click it, it jumps, the pointer is suddenly over
virt-manager's sliver, micro-drift completes the theft). The watchdog
floats+centers these instead of flooring them; the startup grace is
skipped for the both-small-both-axes case because the evidence is
unambiguous and 20s of unusable dialog is worse. Main windows escape
the rule by size (devin 833x613, qemu 768x432) or by complying.
Note the evidence limit: bothExcess needs a both-small squeeze target
(37x37 corner sliver), so detection fires when the leaf rotates through
one — usually seconds to minutes of normal focus churn.

The render must never die: `tree_solve_render`/`tree_grid_render` run
inside a pcall in `recalculate` — any failure falls back to the
resting ratio render and clears the tree's overrides. A dead render
leaves every window frozen at its last commit indefinitely because
idle workspaces get no structural recalculate; this was the visible
mechanism behind the sporadic 4-pane freeze.

The 4-pane freeze — cause-independent protection (all hard-won):
- The WHOLE recalculate body is wrapped, not just the solve: a raise in
  `live_addrs`/`tree_reconcile`/focus bookkeeping killed the render
  before the solve's own pcall ever ran, with zero evidence. Every
  failure now logs RECALC-FAIL to /tmp/focus-now-render-debug.log.
- Every window-object probe in the target loops (`live_addrs`, the
  reconcile floating scan, the insert loop, `tree_focused`) is pcalled
  — ONE mid-teardown object in ctx.targets used to abort the entire
  render. Dead targets are treated as absent; the tree GC reaps them.
- `tree_focused` falls back to the compositor's ACTIVE window when no
  leaf carries focus_history_id — a focused-less solve renders resting
  panes, the exact freeze symptom, without tripping any error path.
- Persistent failure escalates: `attempt_recovery` fires after 5s of
  continuous failure (throttled to once/60s) — clears the tree's
  floors, drops sizes/geom/drag state, releases the hover freeze, and
  rebuilds the structure fresh from live windows (`st.tree = nil` —
  tree_leaves/tree_insert handle it). Both the outer umbrella and the
  inner solve-fail path feed it; the failure timer clears on the first
  successful solve. Recursion is bounded: the retried inner hitting
  recovery again is throttle-blocked.
- Renders log SOLVE-FAIL / NO-FOCUSED-LEAF / VERB-FROZEN / RECALC-FAIL
  / TREE-REBUILD to /tmp/focus-now-render-debug.log — if panes are ever
  seen again, that file names the culprit.

Ghost-member pruning (closed/moved windows): `window.destroy` is a
TRAP — its payload is an expired `HL.Window` object whose every field
access errors (verified live: `tostring` prints `HL.Window(expired)`,
`w.address` raises). Prune on `window.close`/`window.kill` instead —
both fire with valid objects before teardown. `closing_addrs` (4s
stamp) stops the reconcile insert loops from re-adding the window in
the close→destroy gap while it still appears in ctx.targets; a vetoed
close re-enters when the stamp ages out. `prune_everywhere` calls
`save_state()` — renders do NOT serialize, so without it the prune is
memory-only and the next reload resurrects the ghost from the stale
file (it then steals its collapse minimum until the multi-pass GC's
>5s two-render fuse completes, which idle workspaces never reach).
`validate_loaded_state` runs once at module end and drops every
serialized member that is not a live window — covers pre-fix ghosts
and full compositor restarts (addresses never survive those).

Deployment caveat: the service copies `columns.lua` from the plugin dir
to `~/.config/hypr/focus-now-columns.lua` on start — edits to the
generated file are overwritten. Edit `columns.lua` in the repo and copy
to BOTH the plugin dir and `~/.config/hypr/`.

Post-reload invisible windows (compositor-domain, mitigated):
`hyprctl reload` thrashes every window through rapid reconfigures
(layout unload -> fallback -> reload -> reclaim) and on this machine's
hyprland fork (0.57.2-12, fractional scale 1.25) some clients end up
with surfaces that NEVER paint again — wallpaper shows inside their
compartments while hyprctl reports correct positions; the user reads it
as "gaps in the tiling". Per-window stochastic (one devin window
invisible while its sibling painted fine), and identical-rect
re-placement is a compositor no-op so nothing self-heals. Never try to
repair it with `debug.damage_tracking` — the workaround (trails fix,
omarchy#21134) is a suspect in making repaint behavior worse and is
removed. The mitigation is `surface_refresh` in columns.lua: after
load and after every config.reloaded re-arm, cycle every tiled window
float-on/float-off (350ms each), then restore focus. Only the FLOAT
TRANSITION unsticks dead surfaces — verified live on genuinely stuck
windows (folio, virt-manager): resize-only renegotiation reached
clients but never revived them, while a float toggle made them paint
immediately and keep painting after re-tiling. External resizes of
tiled windows are rejected outright anyway (never lands a frame; the
compositor treats tiled sizes as layout-owned), so neither the direct
dispatcher nor layout-place inflation can substitute. Cost: the tree
re-inserts each window — arrangements can shuffle; acceptable for a
once-per-reload pass. Gotchas, all bitten: `fullscreen` on window
objects is a NUMBER and lua treats 0 as truthy — `not w.fullscreen`
filters out EVERY window (use `(w.fullscreen or 0) == 0`); the refresh
must be a module global (not local) to stay eval-reachable for live
verification; floating test probes must outlive the 8s popup-on-open
grace or the unfloat machinery re-tiles them mid-test.

Lua runtime errors vanish: they flash in the compositor's error overlay
and NOTHING logs them — not the hyprland log, not the journal, not
configerrors (verified by hunting all three after a user sighting). Every
hl.on handler in columns.lua is wrapped in fn_protect, which xpcalls the
body and writes error + traceback to /tmp/focus-now-errors.log. When the
user reports red error bars, READ THAT FILE FIRST. Hard-won ordering
lesson: a lua module load aborts at the FIRST runtime error and
everything after that line silently never registers — handlers, timers,
whole subsystems. fn_protect was once inserted at its first-use anchor
deep in the file while hl.on registrations hundreds of lines earlier
referenced it — the module died at load with "attempt to call a nil
value" and most of focus-now was secretly dead until the next deploy.
loadfile() syntax checks do NOT catch this — only a real compositor
load does, so verify deploys by watching for the error overlay (red
banner, top of screen) after every reload, not just by linting. Note hl.get_window on
a dead address returns nil cleanly (verified live) — the expired-object
danger is field access on objects captured BEFORE teardown, not lookup.

Tagged dialogs are MODAL-ISH: windows tagged focus-now-dialog (tiny
open-floats, storm-floated transients) pin focus on their workspace —
any window.active event moving focus to a non-dialog window on the same
workspace re-focuses the dialog (hl.dsp.focus, NOT hl.dsp.window.focus —
the latter does not exist and fails silently). Other workspaces are
exempt so workspace switching keeps working; recursion is structurally
impossible since the re-focus fires the handler with the dialog itself,
which takes the raise branch. The dialog also bring_to_top's on focus
(same zero-arg caveat as pop) and gets an amber border via the
focus-now-dialog-border windowrule — visually distinct from the red pop
frame, written twice so it survives focus loss. Verified live: zenity
probes float+tag at open, programmatic focus theft snaps back to the
dialog within a second, amber frame renders. Escape hatch for the user
is the dialog's own close button — that IS the modal contract.

Tiny windows must float AT OPEN: anything opening with either dimension
under 350px is a dialog (type specimen: devin's 388x125 "Can't Connect"
electron popup). The shrink-refusal watchdog eventually proves fixed-size
nature and floats them, but only after ~4s of collapse-sliver squeezing
and expansion jumps — during which the window churns out from under the
cursor and hover focus bounces to whatever rearranged beneath, so the
user physically cannot reach the dismiss button. The window.open handler
floats+centers them before the tree ever claims them. No lua-exposed
size hints exist (min_size/max_size/resizable all nil on HL.Window) —
open-time size is the only fast signal — BUT size at the open event is a
phantom for many clients: folio (the file manager) maps small and resizes
to real geometry within a frame or two, so checking synchronously at open
tags full-size apps as dialogs (the "everything opens with a yellow
border" regression). The check runs at +250ms instead, and a 1.5s
reversal scan untags+re-tiles any tracked float that outgrows the tiny
bounds within its first 10s — self-healing even if the timing races.
Verified both directions live: folio tiles untagged, zenity floats.

Steam windows cannot be force-tiled: Omarchy floats the whole steam
class and re-tiles ONLY the exact-title "Steam" main window, and that
split is load-bearing. Steam's secondary windows are fixed-size CEF
dialogs whose transients die in a tiling — the Special Offers popup,
force-tiled by unfloat_popup, never held focus for even a second during
the rearrangement churn and Steam withdrew the window outright (gone
from clients and the dock, not merely hidden). unfloat_popup exempts
class steam unless the title is exactly "Steam". Verified live: main
client tiles, sign-in/settings float at natural size and survive.
Settings does survive tiling, but the popups do not — never "simplify"
the exemption away.

Transient-loop breaker tuning (hard-won): the burst detector floats+tags
openers when a workspace sees rapid window opens — the target is RESPAWN
STORMS (~1 open per 150ms — apps destroying/recreating modal windows).
The count threshold must be >=5: at 2-in-2s it tripped on Steam's normal
startup (main window + offers open together), floating every Steam window
including the 1411x720 main window, and there is NO clearing path — they
stayed floating forever. Legitimate multi-window startups never reach 5.
The size guard (skip windows >=1000 wide or >=700 tall) is the second
defense — a window that big is never a modal transient. Verified live:
5 rapid foot opens still floated+tagged; Steam restored to tiling.

Floating windows are NOT layout targets: `live_addrs` and the
`tree_reconcile` insert loop both skip `w.floating` — a floated window
is pruned from the structure on the next recalc and an unfloated one
re-enters via the normal insert. Keep it that way: the layout re-owns
the rect of every target it keeps, so a kept float's external
resizes/moves (pop-out, float rules, manual resize) get stomped back
into its cell every render.

`wrap_window_dsp` selector pitfalls (all bitten once): `args.window`
arrives as a STRING, and in two forms — `"address:0x…"` and bare
`"0x…"` (omarchy-hyprland-window-pop passes the latter). An unresolved
selector used to fall back to the active-workspace check, hijacking
the pop script's `window.resize` (no `relative` field → read as a
delta → routed to `layout resizepixel` on a non-leaf → swallowed).
`resolve_target_window` now accepts both forms; only a resolved,
non-floating target on a lua:tree workspace may map to a tree verb.

Focused pops stay on top via the `window.active` handler →
`bring_to_top` (the pop script raises once at pop time, but later
renders/focus raises can reorder it under siblings). Pop border comes
from `popup.color` + the `focus-now-pop-border` windowrule (disabled
when unset). Classic `hyprctl dispatch <string>` is shimmed to
`hl.dispatch(<string>)` — bare dispatcher names (`resizewindowpixel
exact …`) are a lua parse error and silently never run; only
`hl.dsp.*` expressions survive it.

Expand/restore must be idempotent — observed as a ~0.5s position
ping-pong on a size-clamped pop: apply expanded the window to a spot
where its real (clamped) edge left the pointer 8px outside, the hover
monitor read a leave and restored the saved rect (pointer inside),
re-entry expanded again — forever. Three guards: `floatingPlacement`
keeps the pointer inside `min(current, target)`-sized rects;
`applyFloatingMode`/`applyPopExpansion` skip the eval entirely when
the window already sits at the placement (dispatched no-ops still emit
window events that schedule the next apply); `restorePreviousFloating`
never same-window-restores a pop (the pop branch owns its rect);
`hover-monitor`'s leave check uses a 24px outward margin.
Pops are expand-only: the pop branch emits no managed mode, so the
hover monitor never spawns and `restorePreviousFloating` skips them —
the window keeps its expanded rect until popped back in. A corollary
that burned real debugging time: an armed restore makes a window look
compositor-clamped — every probe resize lands, then the next apply or
monitor tick snaps it back to the saved rect, so polls only ever see
the restored size. Suspect the restore path before suspecting client
size hints.

Render-path invariants: `place_cell`/`tree_place_client` dedupe on
`placed_rects` — an identical re-placement (emit render after the focus
render, re-emitted plan) is skipped because an equal-size configure still
reflows app content and reads as jitter; the live `t.window.size` check
re-asserts if the compositor drifted the client off the last commit. Do
NOT mute `animations:enabled` inside renders — the flag restores before
the compositor schedules the move, so the mute never covers it and its
config writes jitter the pass; `animate=off` instead disables the
`windowsMove` leaf persistently (tracked as `-1` in
`/tmp/focus-now-animspeed`, reverted by the animSpeed revert path).

## enable/disable is reload-backed; floating share is per-workspace

`opts_enabled` is read by the lua module only at load, so `setEnabled`
triggers `hyprctl reload` after the config write — disabled drops the
`general.layout` claim, every workspace rule, and the binds (dormant
claims without the reload leave workspaces frozen on lua layouts with no
expansion); enabled re-claims. The same mechanism already survives user
reloads via the `config.reloaded` re-arm handlers.

Floating expansion share is per-workspace: `columns.<ws>.floating =
{ widthMultiplier, heightMultiplier }` (panel shows the section when
`base=floating`; unset fields fall back to the global multipliers).
`normalizeColumns` only persists set fields — absent `floating` means
"follow globals", and a test asserts the key stays absent when unset.
`floatingTarget(focused, monitors, cfg, wsName)` resolves through
`floatingMultipliers`; apply.js passes the hovered window's workspace
name and loads `columns` from `focus-now.json` itself (options argv only
carries the globals).

## Explicit float rules always win (window_floats_on_own)

Popup-on-open logic never tiles a window that floats by explicit Omarchy
rule: `window_floats_on_own` reads `o.floating_apps` (populated by
omarchy's `o.window` in helpers.lua — class/title patterns of float
rules, floated tags, and patterns of tagging rules) and matches with a
small bounded regex engine (Hyprland rule matches are regexes, Lua
patterns are not — unanchored search, step-limited backtracking because
titles are untrusted). Both `popup_skip` and `unfloat_popup` consult it.
The hardcoded steam-secondary exemption predates it and stays as
documentation of WHY that split exists. `window_rule_tag` matches both
`tag` and `tag*` (rule-applied form). Note `window.active`'s pop
re-raise: `bring_to_top` takes NO selector (acts on active window) —
passing one was a continuous-error bug, do not reintroduce it.

## Pop border + config persistence invariants

`hl.window_rule`'s `border_color` is a two-color string
`"<active> <inactive>"` — a single color only paints the focused border.
The pop marker (`register_pop_rule`, mirrored by the service's
`syncPopup`) writes the configured color twice so the highlight
survives focus loss. Gradient-table form `{colors=, angle=}` is accepted
too but is still active-only; `{active=, inactive=}` is rejected.
The marker covers TWO tags: `pop` (Super+O pops) and `popup`
(floating-on-open windows tagged by the popups-on-open path when
`popup.onOpen` is true; when false those windows are unfloated instead).
`match = { floating = ... }` is not a legal matcher — tag matching is
the only way to mark floating state.

`opts_popup`/`opts_group`/`config_cache` are module GLOBALS (no `local`)
— the service's `syncPopup`/`syncGroupLook` evals write them live so
toggles take effect without a `hyprctl reload`. Any new opt the lua
reads at load needs the same live-sync or it silently ignores changes
until a reload (the popups-on-open toggle was dead for exactly this
reason).

`saveConfig` must write `Object.assign({}, merged, normalized)` minus the
synthetic `bins` — a fixed key list silently drops every key the writer
didn't know (`popup`, `colorHistory`, `floating` overrides vanished on
the next unrelated save).

A pop expands ONCE per tag instance: `/tmp/focus-now-pop-marks.json`
records the target rect plus the seed size (whatever the window sat at
when first dispatched — the pop script's 1300x900 settle size). Retry
is only earned while the window still shows that seed size — any other
size is the user's manual resize and is NEVER expanded over ("kept").
Marks prune when the window loses floating/pop state (re-pop expands
fresh) or after 1h. The dispatched expand schedules one detached
re-apply via `hl.exec_cmd("sleep 2 && exec node apply.js …")` (poprecheck
marker prevents chaining) for resizes swallowed by the script's ~1-2s
settle sequence. `hyprctl reload` strips floating/pin/pop tags — pops
must be recreated to test pop paths after any reload.

## Transparency ownership (transparency block)

Same ownership shape as blur: `focus_now_set_transparency()` writes
decoration.inactive_opacity at load and on sync; disabled is an explicit
opaque 1.0, not a restore. Omarchist's inactive_opacity override was
disabled alongside (state.json + generated lua) — dim_inactive/dim_
strength remain omarchist's and are untouched (dimming is a separate
effect from transparency). Opacity is stored as a whole percent (80 =
80%); the lua setter divides by 100. Note the pairing: blur-on-non-
focused is only visible through the translucency this feature provides
— with transparency off, unfocused windows are opaque and the blur
shows nothing.

## Blur ownership (blur block)

"Blur on non-focused" needs no per-window rule: unfocused windows are
translucent (omarchist's inactive_opacity < 1) so decoration blur shows
through them while the opaque focused window stays clear. Per-window
blur rules don't exist anyway — `blur`/`noblur` are not hl.window_rule
fields (blur only appears on layer rules) and set_prop rejects them.

`focus_now_set_blur()` owns decoration.blur.{enabled,size,passes}; it
runs at module load so a `hyprctl reload` (which re-runs every config
module, including omarchist.lua) restores the plugin's setting over
whatever omarchist wrote. Conflict: omarchist's own blur toggle
(~/.config/omarchist/hyprland/state.json) can re-assert
decoration.blur.enabled on its next config save — the lua file is
generated by the app, do not edit it without updating state.json too.

## Managed fullscreen ownership marker (+focus-now-fs tag)

The service's managedAddress/managedMode/managedFullscreenAddrs tracking
is MEMORY-ONLY — `omarchy restart shell` wipes it while the window keeps
its managed fs state. Without a durable marker the next apply sees
{fs=2,client=1} and judges it user-owned ("never touched") — the window
can NEVER leave managed fullscreen until manually unfullscreened.

Managed sets tag the window `+focus-now-fs` inside the same eval as the
fullscreen_state dispatch; every clear strips it. `allowManagedMode`
adopts a tagged window when argv tracking misses — ownership proven by
the tag, mode derived from the internal fs value (fullscreen_client is
unreliable: Electron reconciles a forced client=1 back to 0, and the
compositor may drop it across restarts).

Two invariants:
- Never clear-then-set the same window's fs in one apply — queued
  fullscreen_state dispatches apply unordered, so the {0,0} clear can
  land after the {2,1} set (leaves fs=2/client=0/untagged). In fullscreen
  mode the set alone transitions any managed state to {2,1}; the clear
  only runs for near/other modes where no re-set follows.
- The stale-tag sweep lives in the service's fullscreenReleaseProc (a
  confirmed managed-fs exit strips the tag), NOT in columns.lua's
  window.update_rules — the event payload's fullscreen field lags
  fullscreen_state sets and strips fresh tags mid-set. devin-desktop
  (Electron) also flickers fs transiently; the release watcher +
  re-tagging set handles the churn.

## base/mode config invariant

`columns.<ws>.base` wins over `mode` in the desired-layout computation —
a non-dwindle base (scrolling/floating) makes any stored columns/rows
mode unreachable. The panel enforces the pairing (mode chips dimmed
unless base=dwindle), but IPC writers must too: `setWorkspaceLayout`
resets `base=dwindle` when setting a lua mode, and `setWorkspaceBase`
resets `mode=mix` when setting a non-dwindle base. A stale base left
behind by a mode-set once stranded `bandNormalize` on scrolling instead
of lua:rows.

Tests: `node --test tests/` (79). Fixture models dwindle's ratio clamps
(combRatios/absResizeComb) — absolute resizes deliver box sizes minus
gap pads, so residue under target is expected. Test apply processes share
`/tmp/focus-now-trace.log` with the live plugin (fixture addresses like
`a`,`b`,`c` in the trace are test noise).

## Keybind loss on config reload (opts_enabled regex bug — fixed)

`column_opts()` reads focus-now.json with regexes. `opts_enabled` used to
match ANY `"enabled": false` in the file — including per-workspace presets
under `columns.*` — so disabling one workspace preset made the whole
window-management bind block (swap + resize keys) skip at load. The reads
now strip the section blocks (`columns`/`groups`/`popup`/`blur`/
`transparency`, `%b{}` matches) and read scalars from what remains —
scoping to the text before `"columns"` broke when `columns` became the
first key in the file (empty `head` → every top-level option silently
defaulted, e.g. `collapseSize` stuck at 32).

Related: `hyprctl reload` recreates the whole lua state (globals, binds,
`hl.on` handlers all wiped) and re-runs modules from the top — binds must
be re-registered at load every time, which is also why the bind block sits
inside `register_management_binds()` (also re-invoked deferred from the
`config.reloaded` handler as a second safety net).

## Pre-release gate (ship-quality)

`npm test` runs the node suite plus `qmllint -s` over every QML/JS file —
lint is syntax-only, so it cannot catch load-time property errors (e.g.
`implicitHeight` is READ-ONLY on positioners: assigning it killed the
whole widget silently, erroring only in the shell log). Before shipping
a QML change, verify the widget actually LOADS: after `omarchy restart
shell`, run

    journalctl --user -u omarchy-shell --since "-2 min" | grep "zumico.focus-now failed"

— any output means the widget failed to instantiate and end users get a
dead bar button. Then open the panel once per tab.

Known upstream crash, NOT plugin-attributable: quickshell occasionally
SIGABRTs during `omarchy restart shell` (8 times since 2026-11-17) via
`physicalDpiChanged` → `QIOVectoredWriteOperation::~` →
`__cxa_pure_virtual` — a Qt teardown race on the fractional-scale
Wayland surface during layer-surface renegotiation. QML cannot produce
a pure-virtual call; do not chase it in plugin code. See
~/.cache/quickshell/crashes/ for reports.

## Hot reload does NOT recompile Panel.qml

The shell logs "Local plugin changed, reloading" on every deploy, but the
bar-widget component keeps serving the version compiled at shell start —
edited Panel.qml never takes effect live no matter how many reloads fire.
Verify UI changes by screenshot after `omarchy restart shell` (a few
seconds of bar downtime). Other gotchas:

- Strings load from `i18n/` (directory in `Commons.Translations`), not the
  root `en.json` — deploy `i18n/en.json` to `i18n/en.json`.
- The panel IPC (`qs -p /usr/share/omarchy/shell ipc call focus-now.panel
  open|close|toggle`) can only summon/hide, not switch tabs. To verify a
  non-default tab, temporarily flip `activeTab`'s default, restart the
  shell, screenshot, revert, restart again.
- Panel screenshots: `grim /tmp/x.png` then `magick /tmp/x.png -crop
  700x1080+1220+0 out.png` (panel sits bottom-right on a 1920x1080 eDP-1).

## Managed cover (geometry fullscreen) invariants

Fullscreen expansion mode does NOT use real compositor fullscreen — Hyprland
renders any real fs above every layer surface, which hides omarchy toasts,
and fs transitions on every focus switch correlated with a quickshell Qt
teardown crash loop. Instead the cover is a floating window at the exact
monitor rect (`focus-now-fs` tag) or work-area rect (`focus-now-max` tag);
columns.lua registers a `hl.window_rule` on the fs tag that strips border +
rounding so it reads as real fullscreen. Real user fullscreen is still
detected and left alone.

- `hl.dsp.window.float` takes `action = "on"|"off"|"toggle"` — an `enable`
  key is silently ignored (eval returns ok, nothing happens). Same silent
  acceptance for window selectors: `window = "address:<hex>"` needs the
  FULL `0x...` address; a 6-char suffix matches nothing.
- `hl.window_rule` fields are snake_case (`border_size`, `rounding`) —
  `bordersize` throws "unknown field" at load.
- Generated evals are lua source: a missing `end` makes `hyprctl eval`
  fail, `lua()` throws, and the apply exits through emitRepairOnKill with
  `managed:""` — the service then retries every second forever. The
  `generated evals emit balanced lua blocks` test guards this.
- `changefloatingmode` socket events carry a BARE hex address (no `0x`);
  `hyprAddress()` must normalize before keying `managedFullscreenAddrs`,
  or a user unfloat on a covered window falls through to requestRefresh
  and gets instantly re-covered.
- The user-release path (unfloat a covered window = hold expansion for
  `fullscreenDelay`) keys on `coverStates`, seeded by BOTH the release
  probe and the apply-emit handler — a probe alone can miss the window
  between cover and unfloat.
- Floating windows are left alone in fullscreen mode — never covered (the
  clear would steal the user's float) and never hover-expanded into
  managed-floating state (invisible ownership, no marker). Only tiled
  windows get covered; the floating-share expansion remains opt-in via
  `includeFloating` in other modes.
- Pop/pin is a hard user boundary in fullscreen mode: `pinned` or a
  `pop`/`popup` tag releases the cover via `stripCoverTagsEval` (tags and
  stale fs only — never the float or pin, which the pop script owns).
  `omarchy-hyprland-window-pop` toggles float assuming pop-out targets are
  tiled and pop-back targets are floating; covering a window mid-cycle
  makes the toggle unfloat the cover and lands pin/+pop on a tiled window.
- hover-release.js must only emit `hover` for the window Hyprland actually
  focused on follow_mouse workspaces — the geometric pick is blind to xdg
  popups and layer surfaces, so emitting a non-focused window under the
  pointer steals focus (dismisses context menus, expands the wrong window).
  Floating workspaces run with follow_mouse off; the geometric pick stays
  the focus path there (mirroring the bridge's active_workspace_floats).

#

# Explicit user instructions override agent defaults — ALWAYS

An explicit instruction from the user ("run until X", "don't report until
done", "do it this way") outranks every agent-side default: convenience,
habits, judgment about what "counts", the urge to summarize and exit, and
any instinct about what the user "really" wants. When the instruction and
the agent's preference conflict, the instruction wins — every time, no
reinterpretation.

## Mechanical stop conditions — unmonitored loops

When the user specifies a mechanical stop condition — "run until X",
"repeat until clean", "keep going until there are no defects" — the loop
runs unattended:

- ZERO intermediate output. No per-cycle reports, no progress narration,
  no "found a bug, fixing" commentary, no turn-ending summaries that wait
  for the user. Text between tool calls IS reporting — it counts.
- Do not stop early on judgment ("these failures are just test flakes",
  "close enough", "verified manually"). The criterion decides, not the
  agent. A failure counts as a failure until the criterion itself says
  otherwise.
- A single clean pass after flaky history is evidence, not conclusion —
  keep iterating until the criterion is unambiguously and stably met.
- Emit exactly ONE report, at the end, when the stop condition is met.
