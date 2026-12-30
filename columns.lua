-- focus-now flat layouts: columns of vertical stacks, or rows of horizontal
-- stacks ("lua:columns" / "lua:rows").
--
-- No split tree: outer-axis slot sizes are a flat vector and each slot's
-- member sizes are a flat vector, so every collapsed window can be exactly
-- collapseSize on either axis regardless of its neighbors. Nothing in the
-- structure can reorder itself, lock, or go negative.
--
-- focus-now drives geometry through layoutmsg:
--   "w 32,-,32 [h 0xA:57,0xB:-]"   (columns: column client widths; optional h
--     section = per-window client heights in the focused stack)
--   "h 32,-,32 [w 0xA:57,0xB:-]"   (rows: row client heights; optional w
--     section = per-window client widths in the focused stack)
-- "-" = flex share of leftover.
--   "geom a:x,y,w,h b:x,y,w,h ..."  exact client rects per window; apply.js
--     computes these from the persisted slot structure so mixtures of rows
--     and columns survive verbatim. Structural verbs clear the override.
-- verbs (columns / rows):
--   "stack l|r"  / "stack u|d"   focused window joins the adjacent slot's stack
--   "unstack"                    focused window leaves its stack into its own slot
--   "togglestack"                toggles the focused window between stack and slot
--   "move l|r" / "move u|d"      reorder focused slot; inner dir = within stack
--   "resize l|r|u|d <px>"        adjust focused slot size / member size
--   "dump"                       write structure to /tmp/focus-now-dump.txt
--
-- Members that vanish from ctx.targets (window closed, moved away, or a
-- transient during `hyprctl reload`) keep their slots and simply don't
-- render; a slot with no live members for GC_SECONDS is dropped. That is
-- what lets stacks and ordering survive config reloads.
--
-- Per-workspace options live in focus-now.json:
--   "columns": { "2": {"enabled":true,"open":"vertical","base":"dwindle","mode":"rows"},
--                "special:x": {...} }
-- "base" is the omarchy layout under the preset: "dwindle" (default),
-- "scrolling", or "floating". A lua provider is only claimed while base is
-- dwindle and "mode" picks it: "columns", "rows", or "mix" (focus
-- expansion over tiling — claims lua:tree, the dwindle emulator).
-- For columns:  "open":"horizontal" → new windows open as new columns;
--               "open":"vertical"   → new windows stack under the focused column.
-- For rows:     "open":"vertical"   → new windows open as new rows;
--               "open":"horizontal" → new windows stack into the focused row.
-- State persists in ~/.local/state/focus-now-columns.txt across reloads.
-- apply.js reads the "ws"/"col" lines as the authoritative slot structure.

local SEAM, EDGE = 7, 2
-- Cell padding compensates what the compositor insets from a place() box:
-- the border on every side plus the full gaps_in on internal sides (area
-- edges are already inset by gaps_out, so only the border is eaten there).
-- SEAM/EDGE above are only fallbacks — the live config is read every render
-- so custom gaps_in/border_size produce correct client sizes instead of
-- drift. The compositor's own math: internal side inset = gaps_in per side,
-- then the content box insets the border everywhere.
local function seam_config()
  local gaps, border = { left = SEAM - EDGE, right = SEAM - EDGE, top = SEAM - EDGE, bottom = SEAM - EDGE }, EDGE
  if hl and hl.get_config then
    local g = hl.get_config("general.gaps_in")
    if type(g) == "table" then
      gaps = g
    elseif type(g) == "number" then
      gaps = { left = g, right = g, top = g, bottom = g }
    end
    border = tonumber(hl.get_config("general.border_size")) or border
  end
  return gaps, border
end

-- Per-side pads for one axis: before/after are the internal pads on the
-- axis's negative/positive side, edge is the pad at the area edge.
local function axis_pads(gaps, border, horizontal)
  local gb = horizontal and (gaps.left or 0) or (gaps.top or 0)
  local ga = horizontal and (gaps.right or 0) or (gaps.bottom or 0)
  return { before = border + gb, after = border + ga, edge = border }
end

local GC_SECONDS = 5
local CONFIG_PATH = os.getenv("HOME") .. "/.config/omarchy/focus-now.json"
local STATE_PATH = os.getenv("HOME") .. "/.local/state/focus-now-columns.txt"
-- Tracks windows in the close->destroy gap; see the close handlers below.
local closing_addrs = {}

local function closing_recently(addr)
  local t = closing_addrs[addr]
  if not t then return false end
  if os.time() - t < 4 then return true end
  closing_addrs[addr] = nil
  return false
end

-- ws name -> {
--   cols  = { {addr,...}, ... }   member addrs; absent-from-live kept as ghosts
--   colW  = { anchor=px|0 }       keyed by col[1]; 0/nil = flex
--   h     = { addr=px|0 }         per-member inner size; 0/nil = flex
--   missing = { addr=os.time() }  first-absent stamps; ghosts GC'd after 5s
--   rw/rh = { anchor|addr=px }    last rendered client sizes (for resize deltas)
-- }
local S = {}

local function ws_state(name)
  if not S[name] then S[name] = { cols = {}, colW = {}, h = {}, missing = {}, rw = {}, rh = {}, geom = {}, sizes = {}, tree = nil, rects = {}, pseudo = {} } end
  return S[name]
end

-- Slot stacks belong to one provider's shape: a member stacked under
-- columns renders as a vertical sliver inside a row once the workspace
-- switches to rows. Switching providers resets the structure so every
-- window lands in a slot of its own, and the saved exact-rect overrides go
-- too — a rect measured for the other axis renders as the wrong shape
-- until the next apply re-emits it.
local function reset_on_layout_change(st, name)
  if st.layout == name then return end
  st.layout = name
  st.cols = {}
  st.colW = {}
  st.h = {}
  st.geom = {}
  st.sizes = {}
  st.tree = nil
  st.rects = {}
  st.pseudo = {}
  -- The next reconciles must give every window its own slot: windows that
  -- were one-column-each under the old engine would otherwise stack into a
  -- single band under stackOpen, looking identical to the old layout.
  -- Time-based, not one-shot — a provider switch floats/unfloats windows
  -- piecemeal, so windows keep re-joining for ~a second after the reset.
  st.just_reset = os.clock()
end

local function col_anchor(col) return col[1] end

local function col_w(st, i) return st.colW[col_anchor(st.cols[i])] or 0 end
local function set_col_w(st, i, v) st.colW[col_anchor(st.cols[i])] = v end

-- ---------- persistence ----------
-- Tree node constructors + (de)serialization live here so load_state below
-- can restore lua:tree structures; the layout section is further down.
local function tleaf(a) return { leaf = a } end
local function tnode(dir, k0, k1, ratio)
  -- Clamp restored ratios: a deformed persisted comb must not resurrect
  -- unreachable slivers on reload.
  ratio = math.max(0.05, math.min(0.95, tonumber(ratio) or 0.5))
  return { dir = dir, kids = { k0, k1 }, ratio = ratio }
end

local function tree_ser(n)
  if not n then return "-" end
  if n.leaf then return n.leaf end
  return "( " .. (n.dir or "h") .. " " .. tostring(n.ratio or 0.5)
    .. " " .. tree_ser(n.kids[1]) .. " " .. tree_ser(n.kids[2]) .. " )"
end

local function tree_parse(tokens, i)
  local t = tokens[i]
  if t == nil or t == "-" or t == ")" then return nil, i + 1 end
  if t:sub(1, 1) == "(" then
    local dir = tokens[i + 1]
    local ratio = tonumber(tokens[i + 2]) or 0.5
    local k0, j = tree_parse(tokens, i + 3)
    local k1, j2 = tree_parse(tokens, j)
    return tnode(dir, k0, k1, ratio), j2 + 1
  end
  return tleaf(t), i + 1
end

local function tree_load(line)
  local tokens = {}
  for tok in line:gmatch("%S+") do tokens[#tokens + 1] = tok end
  return (tree_parse(tokens, 1))
end

local function save_state()
  local f = io.open(STATE_PATH, "w")
  if not f then return end
  for ws, st in pairs(S) do
    f:write("ws\t" .. ws .. "\t" .. (st.layout or "") .. "\n")
    for i, col in ipairs(st.cols) do
      f:write("col\t" .. i .. "\t" .. table.concat(col, " ") .. "\n")
    end
    for anchor, w in pairs(st.colW) do
      f:write("w\t" .. anchor .. "\t" .. tostring(w) .. "\n")
    end
    for a, h in pairs(st.h) do
      f:write("h\t" .. a .. "\t" .. tostring(h) .. "\n")
    end
    for a, r in pairs(st.geom) do
      f:write("g\t" .. a .. "\t" .. tostring(r.x) .. "\t" .. tostring(r.y)
        .. "\t" .. tostring(r.w) .. "\t" .. tostring(r.h) .. "\n")
    end
    if st.tree then
      f:write("t\t" .. tree_ser(st.tree) .. "\n")
    end
    for a, sz in pairs(st.pseudo or {}) do
      f:write("p\t" .. a .. "\t" .. tostring(sz.w) .. "\t" .. tostring(sz.h) .. "\n")
    end
  end
  f:close()
end

local function load_state()
  local f = io.open(STATE_PATH, "r")
  if not f then return end
  local st
  for line in f:lines() do
    local parts = {}
    for p in line:gmatch("[^\t]+") do parts[#parts + 1] = p end
    if parts[1] == "ws" then
      st = ws_state(parts[2])
      st.layout = parts[3] ~= "" and parts[3] or nil
    elseif parts[1] == "col" and st then
      local col = {}
      for a in (parts[3] or ""):gmatch("%S+") do col[#col + 1] = a end
      st.cols[tonumber(parts[2])] = col
    elseif parts[1] == "w" and st then
      st.colW[parts[2]] = tonumber(parts[3]) or 0
    elseif parts[1] == "h" and st then
      st.h[parts[2]] = tonumber(parts[3]) or 0
    elseif parts[1] == "g" and st then
      st.geom[parts[2]] = {
        x = tonumber(parts[3]) or 0, y = tonumber(parts[4]) or 0,
        w = tonumber(parts[5]) or 0, h = tonumber(parts[6]) or 0,
      }
    elseif parts[1] == "t" and st then
      st.tree = tree_load(parts[2])
    elseif parts[1] == "p" and st then
      st.pseudo[parts[2]] = { w = tonumber(parts[3]) or 0, h = tonumber(parts[4]) or 0 }
    end
  end
  f:close()
end
load_state()

-- ---------- per-workspace options ----------

local config_cache = {}
local config_next_read = 0
-- Top-level "enabled"/"collapseSize" from focus-now.json; refreshed
-- alongside column_opts.
local opts_enabled = true
local opts_expand = true
local opts_collapse = 32
local opts_wmult = 0.85
local opts_hmult = 0.85
local opts_animate = true
local opts_anim_speed = 0
local anim_speed_written = 0

-- The last windowsMove leaf speed (ms) the plugin wrote to the compositor,
-- shared with apply.js so either side can revert it.
local ANIM_SPEED_STATE = "/tmp/focus-now-animspeed"
local function anim_speed_state()
  local f = io.open(ANIM_SPEED_STATE, "r")
  if not f then return 0 end
  local v = tonumber(f:read("a")) or 0
  f:close()
  return v
end
local function write_anim_speed_state(v)
  local f = io.open(ANIM_SPEED_STATE, "w")
  if f then f:write(tostring(v)) f:close() end
end

-- Write-or-revert the windowsMove leaf from the current options. Called from
-- recalculate (backstop) and directly via hyprctl eval when the service saves
-- animateSpeed — config changes must not wait for the next apply.
local function apply_anim_speed_leaf()
  if not opts_animate then
    -- animate=off: muting animations:enabled inside recalculate races the
    -- compositor's animation scheduling (the flag is read after the
    -- restore), so expansion still interpolated. Disabling the windowsMove
    -- leaf is persistent — every geometry commit lands instantly until a
    -- reload re-emits the config definition.
    if anim_speed_written ~= -1 then
      if pcall(hl.animation, { leaf = "windowsMove", enabled = false }) then
        anim_speed_written = -1
        write_anim_speed_state(-1)
      end
    end
  elseif opts_anim_speed > 0 then
    if anim_speed_written ~= opts_anim_speed then
      if pcall(hl.animation, { leaf = "windowsMove", enabled = true,
                               speed = opts_anim_speed / 100, bezier = "easeOutQuint" }) then
        anim_speed_written = opts_anim_speed
        write_anim_speed_state(opts_anim_speed)
      end
    end
  elseif anim_speed_state() ~= 0 then
    -- A runtime leaf override can only be truly removed by re-evaluating the
    -- config — re-emitting the parent's definition would pin the leaf at
    -- today's value instead of inheriting. State is zeroed first so the
    -- re-loaded module doesn't schedule a second reload; the timer defers it
    -- past the end of this handler.
    write_anim_speed_state(0)
    anim_speed_written = 0
    hl.timer(function()
      io.popen("hyprctl reload >/dev/null 2>&1"):close()
    end, { timeout = 100, type = "oneshot" })
  end
end

-- Service entry point: the saved value is passed in directly so the leaf
-- lands even if the config file write hasn't flushed yet.
function focus_now_apply_anim_speed(speed, animate)
  opts_anim_speed = tonumber(speed) or 0
  if animate ~= nil then opts_animate = animate and true or false end
  apply_anim_speed_leaf()
end

-- Service entry point: collapseSize is passed in directly so the new floor
-- applies to the very next recalculate — column_opts only re-reads the file
-- inside ws_opts' 1s throttle, and only on window events.
function focus_now_set_collapse(n)
  opts_collapse = math.max(1, tonumber(n) or opts_collapse)
end

-- The pointer sits off every window (bar, empty desktop). Focus is sticky —
-- the last window keeps it, and the layout holds exactly as it was — so this
-- flag only freezes incoming geom verbs until the pointer re-enters.
local hover_released = false
function focus_now_set_hover_release(v)
  hover_released = v and true or false
end

-- geom/sizes verbs freeze while the pointer sits off every window, so a
-- stale hover-armed apply can't yank the layout. A window that just opened
-- is different: its expansion emit is structural, and dropping it strands
-- the leaf at the collapse floor until the pointer re-enters. Emits that
-- name a leaf registered in the last few seconds bypass the freeze.
local function verb_frozen(st, rest)
  if not hover_released then return false end
  local fresh = st.new_leaf_at
  if fresh then
    for a in rest:gmatch("(0x%x+)") do
      local t = fresh[a]
      if t and os.clock() - t < 5 then return false end
    end
  end
  -- Rate-limited evidence: a stuck freeze stranding expansion is the other
  -- pane-suspect — log drops (not every tick, they machine-gun otherwise).
  local now = os.time()
  if (st._freeze_log_at or 0) + 20 < now then
    st._freeze_log_at = now
    pcall(function()
      local f = io.open("/tmp/focus-now-render-debug.log", "a")
      if f then
        f:write(os.date("%H:%M:%S") .. " VERB-FROZEN rest=" .. tostring(rest):sub(1, 120) .. "\n")
        f:close()
      end
    end)
  end
  return true
end

local function column_opts()
  local f = io.open(CONFIG_PATH, "r")
  if not f then return {} end
  local text = f:read("a")
  f:close()
  -- Top-level options only: section blocks carry their own "enabled" flags
  -- (columns presets, groups, blur, ...), so strip them and read scalars
  -- from whatever remains — JSON key order is not guaranteed.
  local head = text
  for _, sec in ipairs({ "columns", "groups", "popup", "blur", "transparency" }) do
    head = head:gsub('"' .. sec .. '"%s*:%s*%b{}', "", 1)
  end
  opts_enabled = head:match('"enabled"%s*:%s*false') == nil
  opts_expand = head:match('"expandMode"%s*:%s*"off"') == nil
  opts_collapse = tonumber(head:match('"collapseSize"%s*:%s*(%d+)')) or 32
  opts_wmult = tonumber(head:match('"widthMultiplier"%s*:%s*([%d%.]+)')) or 0.85
  opts_hmult = tonumber(head:match('"heightMultiplier"%s*:%s*([%d%.]+)')) or 0.85
  opts_animate = head:match('"animate"%s*:%s*false') == nil
  opts_anim_speed = tonumber(head:match('"animateSpeed"%s*:%s*(%d+)')) or 0
  local gblock = text:match('"groups"%s*:%s*(%b{})') or ""
  opts_group = {
    enabled = gblock:match('"enabled"%s*:%s*false') == nil,
    position = gblock:match('"position"%s*:%s*"(%a+)"') or "top",
    orientation = gblock:match('"orientation"%s*:%s*"vertical"') and "vertical" or "horizontal",
    height = tonumber(gblock:match('"height"%s*:%s*(%d+)')) or 26,
  }
  local pblock = text:match('"popup"%s*:%s*(%b{})') or ""
  opts_popup = {
    on_open = pblock:match('"onOpen"%s*:%s*true') ~= nil,
    color = pblock:match('"color"%s*:%s*"(#[0-9a-fA-F]+)"') or "",
  }
  local bblock = text:match('"blur"%s*:%s*(%b{})') or ""
  opts_blur = {
    enabled = bblock:match('"enabled"%s*:%s*true') ~= nil,
    size = tonumber(bblock:match('"size"%s*:%s*(%d+)')) or 8,
    passes = tonumber(bblock:match('"passes"%s*:%s*(%d+)')) or 1,
  }
  local tblock = text:match('"transparency"%s*:%s*(%b{})') or ""
  opts_transparency = {
    enabled = tblock:match('"enabled"%s*:%s*true') ~= nil,
    opacity = tonumber(tblock:match('"opacity"%s*:%s*(%d+)')) or 80,
  }
  local block = text:match('"columns"%s*:%s*(%b{})')
  local out = {}
  if block then
    for name, entry in block:gmatch('"([^"]+)"%s*:%s*(%b{})') do
      local mode = entry:match('"mode"%s*:%s*"(%a+)"')
      out[name] = {
        enabled = entry:match('"enabled"%s*:%s*true') ~= nil,
        open = entry:match('"open"%s*:%s*"vertical"') and "vertical" or "horizontal",
        base = entry:match('"base"%s*:%s*"(%a+)"') or "dwindle",
        mode = mode == "rows" and "rows" or (mode == "columns" and "columns" or "mix"),
      }
    end
  end
  return out
end

local function ws_opts(name)
  local now = os.time()
  if now >= config_next_read then
    config_cache = column_opts()
    config_next_read = now + 1
  end
  local opts = config_cache[name]
  if opts then return opts end
  return { enabled = false, open = "horizontal", base = "dwindle", mode = "mix" }
end

config_cache = column_opts()

-- Registered provider specs, keyed by layout name. A workspace's live
-- provider is sticky once bound — hl.workspace_rule updates the rule
-- record but never re-resolves the running provider — so every provider
-- dispatches to the engine for the workspace's desired mode instead of
-- its own name; a stale provider still renders the right layout.
local ENGINES = {}

-- The engine a workspace should render right now, from its columns entry:
-- enabled + dwindle base → the mode's provider. Anything else (disabled,
-- non-dwindle base, no entry) → nil, so the bound provider renders
-- plainly instead of hijacking an unmanaged workspace.
local function desired_engine(name)
  local o = name and ws_opts(name)
  if not (o and o.enabled and o.base == "dwindle") then return nil end
  if o.mode == "rows" or o.mode == "columns" then return o.mode end
  return "tree"
end

-- Bypass ws_opts' 1s throttle: the service evals this right after writing
-- a mode so the next recalculate dispatches on the new mode immediately.
function focus_now_refresh_modes()
  config_cache = column_opts()
  config_next_read = os.time() + 1
end

-- Popped-out (+pop) windows get a distinct border via a tag-matched rule.
-- Tag matches re-evaluate on tag changes, so the color appears the moment
-- pop_window_out tags and disappears on -pop — no per-window prop to undo.
-- Always register: enabled=false clears the rule a previous config set.
-- border_color takes two colors (active, inactive) — the pop marker must
-- survive focus loss, so both states get the same color.
local function pop_border_color()
  local c = opts_popup and opts_popup.color or ""
  if c:sub(1, 1) ~= "#" then return nil end
  return "rgba(" .. c:sub(2) .. (#c == 7 and "ff" or "") .. ")"
end
-- +popup marks floating-on-open windows (popups-on-open enabled); the same
-- marker border identifies them alongside Super+O pops.
local function register_pop_rule()
  local c = pop_border_color()
  local pair = (c or "rgba(00000000)") .. " " .. (c or "rgba(00000000)")
  hl.window_rule({
    name = "focus-now-pop-border",
    match = { tag = "pop" },
    border_color = pair,
    enabled = c ~= nil,
  })
  hl.window_rule({
    name = "focus-now-popup-border",
    match = { tag = "popup" },
    border_color = pair,
    enabled = c ~= nil,
  })
  -- Cover expansion (fullscreen mode) floats the window over the layout at
  -- an exact monitor rect; the tag strips border and rounding so the cover
  -- reads as real fullscreen. Lifts automatically when the tag drops.
  hl.window_rule({
    name = "focus-now-cover",
    match = { tag = "focus-now-fs" },
    border_size = 0,
    rounding = 0,
  })
  -- Modal-ish dialogs (tiny windows floated at open, storm-floated
  -- transients) get an amber frame — distinct from the red pop frame —
  -- so the attention-demanding window is visible at a glance. Two colors:
  -- the highlight must survive focus loss, since the whole point is that
  -- the user may look at it while focus is elsewhere.
  hl.window_rule({
    name = "focus-now-dialog-border",
    match = { tag = "focus-now-dialog" },
    border_color = "rgba(eebb22ff) rgba(eebb22ff)",
  })
end
register_pop_rule()

-- "Blur on non-focused" needs no per-window rule: unfocused windows are
-- translucent (inactive_opacity < 1) so decoration blur shows through them
-- while the opaque focused window stays clear. Applied at load because a
-- compositor reload re-runs every config module and can reset
-- decoration.blur.enabled; synced live by the service via this setter.
function focus_now_set_blur(enabled, size, passes)
  opts_blur = {
    enabled = enabled == true,
    size = tonumber(size) or 8,
    passes = tonumber(passes) or 1,
  }
  if opts_enabled and opts_blur.enabled then
    hl.config({ decoration = { blur = { enabled = true, size = opts_blur.size, passes = opts_blur.passes } } })
  else
    hl.config({ decoration = { blur = { enabled = false } } })
  end
end
focus_now_set_blur(opts_blur.enabled, opts_blur.size, opts_blur.passes)

-- Same ownership shape as blur: the plugin writes inactive_opacity at load
-- (a reload re-runs omarchist.lua and can reset it) and the service syncs
-- changes live. Disabled means fully opaque (1.0) — off is an explicit
-- 100%, not a restore of whatever another config module set.
function focus_now_set_transparency(enabled, opacity)
  opts_transparency = { enabled = enabled == true, opacity = tonumber(opacity) or 80 }
  if opts_enabled and opts_transparency.enabled then
    hl.config({ decoration = { inactive_opacity = opts_transparency.opacity / 100 } })
  else
    hl.config({ decoration = { inactive_opacity = 1 } })
  end
end
focus_now_set_transparency(opts_transparency.enabled, opts_transparency.opacity)

-- Columns are the default tiled layout; per-workspace rules can still pin
-- specific workspaces (and the panel's off-toggle writes a dwindle rule).
-- When the plugin is disabled the provider stays registered but dormant:
-- nothing claims general.layout or any workspace, so the compositor falls
-- back to the user's layouts.
-- Extracted for the config.reloaded handler: lua-registered rules are
-- dropped on reload and this module stays in package.loaded, so without
-- re-emitting every managed workspace silently falls to general.layout.
local function emit_layout_claims()
  if not opts_enabled then return end
  hl.config({ general = { layout = "lua:columns" } })
  -- Every managed workspace claims the single "columns" provider; the mode
  -- (columns/rows/mix) is only read inside the provider's dispatch, so a
  -- mode switch never needs the workspace's provider binding to change.
  for name, o in pairs(config_cache) do
    if o.enabled and o.base == "dwindle"
        and (o.mode == "columns" or o.mode == "rows" or o.mode == "mix") then
      hl.workspace_rule({ workspace = name, layout = "lua:columns" })
    end
  end
end
emit_layout_claims()

-- ---------- structure ----------

local function ws_key(ctx)
  for _, t in ipairs(ctx.targets) do
    local ok, name = pcall(function()
      local w = t.window
      if w and w.workspace then return w.workspace.name end
      return nil
    end)
    if ok and name then return name end
  end
  return nil
end

local function active_window_address()
  local ok, aw = pcall(hl.get_active_window)
  if not (ok and aw) then return nil end
  local ok_addr, addr = pcall(function() return aw.address end)
  if ok_addr then return addr end
  return nil
end

-- A grouped window renders its group bar inside the placed cell. The
-- collapse floor is a client-side guarantee, so grouped leaves reserve the
-- bar thickness on top of the floor — a collapsed group otherwise shows
-- only floor-bar pixels of window (a solo group rendered at 4px once).
-- When the plugin's tab overlay is enabled its config decides the strip's
-- edge (top/bottom/left/right) and thickness; without it the native
-- groupbar only ever reserves on top via deco extents.
grouped_addrs = {}
-- Last client rect committed per address — place dedupe across renders.
placed_rects = {}
local function group_bar_side()
  local g = opts_group or {}
  if g.enabled == false then return "top" end
  local p = g.position
  if p == "bottom" or p == "left" or p == "right" then return p end
  return "top"
end
local function group_bar_overhead(members)
  local g = opts_group or {}
  if g.enabled ~= false then
    -- Overlay strip thickness: one tabHeight-wide band, or one per member
    -- in vertical (stacked-strip) mode — matching what the layout insets.
    local h = tonumber(g.height) or 26
    if g.orientation == "vertical" then return (members or 1) * h end
    return h
  end
  local h, gout, indh, indg, keep, stacked = 22, 0, 3, 5, true, false
  if hl and hl.get_config then
    local enabled = hl.get_config("group.groupbar.enabled")
    if enabled == false or enabled == 0 then return 0 end
    h = tonumber(hl.get_config("group.groupbar.height")) or h
    gout = tonumber(hl.get_config("group.groupbar.gaps_out")) or gout
    indh = tonumber(hl.get_config("group.groupbar.indicator_height")) or indh
    indg = tonumber(hl.get_config("group.groupbar.indicator_gap")) or indg
    local k = hl.get_config("group.groupbar.keep_upper_gap")
    keep = k ~= false and k ~= 0
    local s = hl.get_config("group.groupbar.stacked")
    stacked = s == true or s == 1
  end
  -- Deco extents per Hyprland's groupbar: one (gaps_out+indicator+gap+height)
  -- strip per member when stacked, one strip total when tabbed, plus a kept
  -- upper gap.
  local unit = gout + indh + indg + h
  local upper = keep and gout or 0
  if stacked then return (members or 1) * unit + upper end
  return unit + upper
end

local function live_addrs(ctx)
  local map, order = {}, {}
  for _, t in ipairs(ctx.targets) do
    local w = t.window
    -- Probe inside a pcall: a mid-teardown window object raises on ANY
    -- field access, and one dead target aborting this loop means no render
    -- at all — frozen panes. Dead targets are simply absent here; the tree
    -- GC drops their leaves within seconds.
    local probe_ok, addr, floating, gsize = pcall(function()
      if not (w and w.address) then return nil end
      return w.address, w.floating, w.group and w.group.size or nil
    end)
    -- Floating windows stay out of the structure entirely: the layout owns
    -- the rects of every target it places, so a kept float's external
    -- resizes/moves (pop-out, floating rules, manual resize) are stomped
    -- back into its cell on the next render. Pruned here, an unfloated
    -- window re-enters through the normal not-inTree insert.
    if probe_ok and addr and not floating then
      map[addr] = t
      grouped_addrs = grouped_addrs or {}
      -- Member count, not a boolean: a stacked groupbar reserves one strip
      -- per member.
      grouped_addrs[addr] = gsize
      order[#order + 1] = addr
    end
  end
  return map, order
end

local function col_of(st, addr)
  for ci, col in ipairs(st.cols) do
    for j, a in ipairs(col) do
      if a == addr then return ci, j end
    end
  end
  return nil
end

-- Slots with at least one live member, in structural order.
local function visible_cols(st, live)
  local out = {}
  for i, col in ipairs(st.cols) do
    local members = {}
    for _, a in ipairs(col) do
      if live[a] then members[#members + 1] = a end
    end
    if #members > 0 then
      out[#out + 1] = { idx = i, members = members }
    end
  end
  return out
end

-- Slot index of the most recently focused live window other than `skip`.
-- focus_history_id counts down to the active window (0 = focused now).
local function focused_col(st, live, skip)
  local best, bestCi = math.huge, nil
  for addr, t in pairs(live) do
    if addr ~= skip then
      local w = t.window
      local fid = w and w.focus_history_id or math.huge
      local ci = col_of(st, addr)
      if ci and fid < best then best, bestCi = fid, ci end
    end
  end
  return bestCi
end

local function reconcile(ctx, st, opts, stackOpen)
  local live, order = live_addrs(ctx)
  local registered = {}
  local now = os.time()
  st.missing = st.missing or {}

  -- Every member in the structure counts as registered, live or ghost.
  -- An absent member keeps its slot for GC_SECONDS (config reloads briefly
  -- empty ctx.targets); only then is it pruned. An emptied column drops.
  local newCols = {}
  for i, col in ipairs(st.cols) do
    local keep = {}
    for _, a in ipairs(col) do
      registered[a] = true
      if live[a] then
        st.missing[a] = nil
        keep[#keep + 1] = a
      else
        st.missing[a] = st.missing[a] or now
        if now - st.missing[a] <= GC_SECONDS then
          keep[#keep + 1] = a
        else
          st.missing[a] = nil
          st.h[a] = nil
          st.geom[a] = nil
        end
      end
    end
    if #keep > 0 then newCols[#newCols + 1] = keep end
    if #keep == 0 then st.colW[col_anchor(col)] = nil end
  end
  st.cols = newCols

  -- Register unseen targets: stack onto the focused slot or append a slot.
  -- For ~2s after an engine reset every window lands in its own slot so the
  -- switch preserves the slot count instead of stacking everything.
  local fresh = st.just_reset and (os.clock() - st.just_reset) < 2
  for _, addr in ipairs(order) do
    if not registered[addr] and not closing_recently(addr) then
      if stackOpen and not fresh and #st.cols > 0 then
        local ci = focused_col(st, live, addr)
        table.insert(st.cols[ci or #st.cols], addr)
      else
        st.cols[#st.cols + 1] = { addr }
      end
      registered[addr] = true
      st.new_leaf_at = st.new_leaf_at or {}
      st.new_leaf_at[addr] = os.clock()
    end
  end
end

local function is_flex(v) return (v or 0) <= 0 end

-- place() takes the cell box: client rect plus the gap padding on each side,
-- EDGE at the area edge and SEAM between siblings. The padding is recovered
-- from the client's distance to the area edge so arbitrary rects can be
-- rendered exactly.
-- Shrink-refusal detection. Some clients (Steam's CEF popups, fixed-size
-- dialogs) actively resize themselves back after every configure — they can
-- never render at the collapsed cell, and every render re-asserts a fight
-- the client wins while it sprawls across the layout. A terminal snapping
-- to character cells is NOT this: it never exceeds its target. When the
-- committed size persistently exceeds the committed target (>24px on either
-- axis, target stable, 4s sustained) the window is not a tileable citizen —
-- float it; the reconcile paths drop floating windows from the structure,
-- and it lives on as a normal floating window exactly as if omarchy's own
-- float rule had won. Timestamps, not render counts: render bursts during
-- focus churn must not compress the grace window.
local refuse_since = {}
local fn_opened_at_early = nil  -- forward binding; real table assigned at fn_opened_at definition

-- Exonerated clients: a window that once honors a small cell has proven it
-- can shrink — never floor it again (and clear any floor it already has).
leaf_compliant = leaf_compliant or {}

-- Observed client minimums: a client that cannot honor the collapse cell
-- (Electron/Qt minimum-size windows) reserves its real size as that leaf's
-- floor instead of floating — the solver gives it a wider cell and it stays
-- a tile citizen. Floating main windows on refusal read as the desktop
-- randomly popping windows out of the layout.
leaf_min_overrides = leaf_min_overrides or {}

local function note_shrink_refusal(a, size, target, both_axes)
  refuse_since[a] = nil
  -- Small + refuses both axes = a fixed-size dialog that ended up tiled.
  -- Tiling it is pure harm: collapsed it is a useless sliver, and focused
  -- its frame jumps to the expanded box while the client stays small —
  -- the window leaps out from under the cursor and hover focus instantly
  -- lands on whatever rearranged underneath (devin's 388x125 "Can't
  -- Connect" electron dialog always lost focus to virt-manager this way).
  -- Float it like every other dialog: position stable, focus stable.
  if both_axes and size.x and size.y and size.x <= 700 and size.y <= 500 then
    pcall(function()
      hl.dispatch(hl.dsp.window.float({ window = "address:" .. tostring(a), action = "on" }))
      hl.dispatch(hl.dsp.window.center({ window = "address:" .. tostring(a) }))
    end)
    return
  end
  local exo = leaf_compliant[a]
  if type(exo) == "table" and exo.w and exo.h then return end  -- proven shrinkable both axes
  -- Cap: a floor past half the monitor is never a real client minimum —
  -- it is a mid-shrink snapshot or total non-compliance, and at full width
  -- it oversubscribes the solver's minimums and kills the render outright.
  local capW, capH = math.huge, math.huge
  local ok, ms = pcall(hl.get_monitors)
  if ok and ms then
    for _, m in ipairs(ms) do
      local scale = tonumber(m.scale) or 1
      if scale <= 0 then scale = 1 end
      capW = math.min(capW, math.floor((tonumber(m.width) or 0) / scale * 0.5))
      capH = math.min(capH, math.floor((tonumber(m.height) or 0) / scale * 0.5))
    end
  end
  if capW == math.huge then capW, capH = 960, 540 end
  local ov = leaf_min_overrides[a] or { w = 0, h = 0 }
  -- Only the axis that actually exceeded its target earns a floor — a wide
  -- client squeezed vertically must not inherit a bogus height minimum.
  local exo2 = type(leaf_compliant[a]) == "table" and leaf_compliant[a] or { w = false, h = false }
  if target and size.x and size.x > target.x + 24 and not exo2.w then ov.w = math.max(ov.w, math.min(size.x, capW)) end
  if target and size.y and size.y > target.y + 24 and not exo2.h then ov.h = math.max(ov.h, math.min(size.y, capH)) end
  ov.at = os.time()
  leaf_min_overrides[a] = ov
  -- Nudge a re-solve so the leaf's compartment widens to the floor.
  hl.dispatch(hl.dsp.layout("noop"))
end

-- Self-rescheduling conformance watchdog: compares each placed leaf's live
-- client size against the target we last committed. >24px excess on either
-- axis for 4s sustained records that size as the leaf's floor — some clients
-- (Electron/Qt minimum-size windows) physically cannot render at the
-- collapsed cell, so the solver gives them a wider compartment instead of
-- fighting them. Timestamps, not ticks: a stalled timer must not compress
-- the grace. Windows that vanished or floated already drop out.
shrink_watchdog_generation = (shrink_watchdog_generation or 0) + 1

local function shrink_watchdog()
  -- Reschedule before anything that can error: an exception mid-tick must
  -- never kill the chain.
  local generation = shrink_watchdog_generation
  hl.timer(function()
    if shrink_watchdog_generation == generation then shrink_watchdog() end
  end, { timeout = 1000, type = "oneshot" })
  local tick_ok, tick_err = pcall(function()
  local live = {}
  for _, w in ipairs(hl.get_windows()) do
    if w.address then live[tostring(w.address)] = w end
  end
  for a, pl in pairs(placed_rects or {}) do
    -- Each entry inside its own pcall: one mid-teardown window whose field
    -- access raises must not abort the tick — the entries after it carry
    -- the decay that heals overshot floors, and skipping them freezes the
    -- layout permanently.
    pcall(function()
    if type(a) == "string" and a:match("^0x") and pl.cw then
      local w = live[a]
      local ws = w and w.size
      if not w or w.floating then
        refuse_since[a] = nil
      elseif ws and ws.x and (ws.x > pl.cw + 24 or ws.y > pl.ch + 24)
        and pl.at and os.time() - pl.at <= 4 then
        -- Excess only counts as refusal when a configure was delivered
        -- within the last 4s: a genuine refuser is re-placed on every
        -- render (it never matches the dedupe), so fresh evidence always
        -- exists. Without it the cause is a skipped/bailed apply — the
        -- client was never even asked — and flooring would punish obedience.
        -- Only a STATIC oversize is evidence: any significant size change
        -- between ticks — shrinking OR growing — means the client is in
        -- flux (booting VM resizing itself, mid-reflow browser), and a
        -- floor recorded from a moving target is a bogus snapshot. qemu
        -- once floored at exactly the half-monitor cap this way: squeezed
        -- while its guest boot-churned resolutions, then stuck forever
        -- because the floor itself prevented ever re-testing smaller.
        local now = os.time()
        local bothExcess = ws.x > pl.cw + 24 and ws.y > pl.ch + 24
        local smallBoth = ws.x <= 700 and ws.y <= 500
        local young = fn_opened_at_early and fn_opened_at_early[a] and (now - fn_opened_at_early[a] < 20)
        -- The startup grace protects big main windows from churn snapshots;
        -- a window small on both axes refusing both axes is already clearly
        -- a fixed dialog, and waiting 20s leaves it unusable that long.
        if bothExcess and smallBoth then young = false end
        local rs = refuse_since[a]
        if rs and rs.w and (math.abs(ws.x - rs.w) > 8 or math.abs(ws.y - rs.h) > 8) then rs = nil end
        if young then rs = nil end  -- startup grace: configures are not yet timely
        if not rs then
          rs = { t = now, w = ws.x, h = ws.y }
          refuse_since[a] = rs
        else
          rs.w, rs.h = ws.x, ws.y
        end
        if now - rs.t >= 8 then
          note_shrink_refusal(a, ws, { x = pl.cw, y = pl.ch }, bothExcess)
        end
      else
        refuse_since[a] = nil
        -- Exoneration: honoring a genuinely small cell proves the client can
        -- shrink — clear any floor it carries and never floor it again.
        if ws and ws.x and ((pl.cw and pl.cw <= 120) or (pl.ch and pl.ch <= 120)) then
          local exo = leaf_compliant[a]
          if type(exo) ~= "table" then exo = { w = false, h = false } end
          if pl.cw and pl.cw <= 120 then exo.w = true end
          if pl.ch and pl.ch <= 120 then exo.h = true end
          leaf_compliant[a] = exo
          local ov2 = leaf_min_overrides and leaf_min_overrides[a]
          if ov2 then
            if exo.w then ov2.w = 0 end
            if exo.h then ov2.h = 0 end
            if ov2.w <= 0 and ov2.h <= 0 then leaf_min_overrides[a] = nil end
            hl.dispatch(hl.dsp.layout("noop"))
          end
        end
        -- Decay: a compliant client rendering below its recorded floor proves
        -- the floor overshot — relax it toward what the client actually uses.
        local ov = leaf_min_overrides and leaf_min_overrides[a]
        if ov and ws and ws.x and (ov.w > 0 or ov.h > 0) then
          if ov.w > 0 and ws.x < ov.w - 24 then ov.w = math.max(collapse_floor(), ws.x) end
          if ov.h > 0 and ws.y < ov.h - 24 then ov.h = math.max(collapse_floor(), ws.y) end
        end
      end
      -- Expiry: floors older than 15min are retested — the circular trap
      -- (the floor itself prevents ever observing smaller compliance) means
      -- nothing else can heal a bogus recording. Genuine refusers re-record
      -- within seconds; exonerated compliers never do.
      local ovx = leaf_min_overrides and leaf_min_overrides[a]
      if ovx and ovx.at and os.time() - ovx.at > 900 then
        leaf_min_overrides[a] = nil
        hl.dispatch(hl.dsp.layout("noop"))
      end
    end
    end)
  end
  end)
end
do
  local generation = shrink_watchdog_generation
  hl.timer(function()
    if shrink_watchdog_generation == generation then shrink_watchdog() end
  end, { timeout = 1000, type = "oneshot" })
end

local function place_cell(t, r, area, a)
  local gaps, border = seam_config()
  local capX = border + math.max(gaps.left or 0, gaps.right or 0)
  local capY = border + math.max(gaps.top or 0, gaps.bottom or 0)
  local padL = math.max(0, math.min(capX, r.x - area.x))
  local padR = math.max(0, math.min(capX, area.x + area.w - (r.x + r.w)))
  local padT = math.max(0, math.min(capY, r.y - area.y))
  local padB = math.max(0, math.min(capY, area.y + area.h - (r.y + r.h)))
  local x, y = r.x - padL, r.y - padT
  local w, h = r.w + padL + padR, r.h + padT + padB
  -- Surface refresh: render every cell inflated for one pass so clients
  -- renegotiate their surfaces (post-reload invisible-window unstick).
  if fn_surface_inflate then w, h = w + fn_surface_inflate, h + fn_surface_inflate end
  -- Skip re-placing an identical rect: a second render for the same
  -- arrangement (emit overlay after the focus render, re-emitted plan)
  -- would re-dispatch a resize to the app — an identical-size configure
  -- still triggers a full content reflow and reads as jitter. The live
  -- size check catches compositor drift: if the client no longer sits at
  -- the rect we last committed, the cache is stale and we re-place.
  placed_rects = placed_rects or {}
  local k = a or tostring(t)
  local pl = placed_rects[k]
  if pl and pl.x == x and pl.y == y and pl.w == w and pl.h == h then
    local ws = t.window and t.window.size
    if ws and ws.x == r.w and ws.y == r.h then return end
  end
  placed_rects[k] = { x = x, y = y, w = w, h = h, cw = r.w, ch = r.h, area = area, at = os.time() }
  t:place({ x = x, y = y, w = w, h = h })
end

-- Smallest cell a leaf may subdivide into: the plugin's collapse size.
-- A window must never render below this — slivers are unfocusable.
local function collapse_floor()
  return math.max(1, tonumber(opts_collapse) or 32)
end

-- A "geom" overlay rect may carry bogus values (planner edge cases,
-- interactive resize leftovers). Clamp it into the workspace area; if it
-- cannot describe a real client box, treat it as absent.
local function sane_geom(g, area)
  if not g then return nil end
  local w = tonumber(g.w) or 0
  local h = tonumber(g.h) or 0
  local x = tonumber(g.x) or area.x
  local y = tonumber(g.y) or area.y
  w = math.max(24, math.min(w, area.w))
  h = math.max(24, math.min(h, area.h))
  x = math.max(area.x, math.min(x, area.x + area.w - w))
  y = math.max(area.y, math.min(y, area.y + area.h - h))
  return { x = x, y = y, w = w, h = h }
end

-- Registers the flat layout under `name` with `outer` as the slot axis:
-- "x" gives columns of vertical stacks (lua:columns), "y" gives rows of
-- horizontal stacks (lua:rows).
-- Only "columns" is registered: one provider means one lua instance per
-- workspace — hyprland binds each registered layout in its own state, so
-- registering rows/tree gave a workspace several racing instances whose
-- saved structures clobbered each other. Rows and tree exist only as
-- dispatch targets inside ENGINES.
local function flat_spec(name, outer)
  local horizontal = outer == "x"
  -- open value that means "stack into the focused slot": the inner axis name.
  local stackOpenValue = horizontal and "vertical" or "horizontal"
  -- Slot-order verb directions and member-order verb directions.
  local slotPrev = horizontal and "l" or "u"
  local slotNext = horizontal and "r" or "d"
  local memberPrev = horizontal and "u" or "l"
  local memberNext = horizontal and "d" or "r"
  -- layoutmsg letters: outer vector and per-member sizes.
  local outerVerb = horizontal and "w" or "h"
  local innerVerb = horizontal and "h" or "w"

  local spec = {
    recalculate = function(ctx)
      if #ctx.targets == 0 then return end
      local key = ws_key(ctx)
      if key then ws_opts(key) end -- fires the throttled column_opts re-read
      if not opts_enabled then
        -- Disabled: the bound provider cannot unbind (provider bindings are
        -- sticky through rules and reloads), so render a neutral even split
        -- instead of re-asserting the frozen managed geometry.
        local w = math.floor(ctx.area.w / #ctx.targets)
        for i, t in ipairs(ctx.targets) do
          t:place({ x = ctx.area.x + (i - 1) * w, y = ctx.area.y, w = w, h = ctx.area.h })
        end
        return
      end
      -- Provider instances are sticky once bound — a mode switch can leave
      -- the workspace on another registered provider. Dispatch on the
      -- desired engine so the render follows the mode regardless.
      local want = key and desired_engine(key)
      if want and want ~= name and ENGINES[want] then
        return ENGINES[want].recalculate(ctx)
      end
      local st = key and ws_state(key) or { cols = {}, colW = {}, h = {}, missing = {}, geom = {} }
      local opts = key and ws_opts(key) or { enabled = true, open = "horizontal", base = "dwindle", mode = "columns" }
      reset_on_layout_change(st, name)
      local live = live_addrs(ctx)
      reconcile(ctx, st, opts, opts.open == stackOpenValue)

      -- Geom rects emitted before a strip-side change no longer describe the
      -- right client boxes (the inset moved edges) — drop them so the
      -- member-place path rebuilds boxes until apply re-emits.
      local barSideNow = group_bar_side()
      if st.geomSide ~= barSideNow then
        st.geomSide = barSideNow
        st.geom = {}
      end

      local cols = visible_cols(st, live)
      local n = #cols
      if n == 0 then return end
      local area = ctx.area

      -- Inner sizes are only meaningful inside multi-member stacks; a slot
      -- left with a single member must flex back to full inner extent.
      for _, vcol in ipairs(cols) do
        if #vcol.members == 1 then st.h[vcol.members[1]] = nil end
      end

      -- Slot outer sizes follow the focus-now contract: the focused slot
      -- takes the leftover and every other slot sits at collapseSize (or its
      -- explicitly resized colW). Structural verbs clear st.geom and reset
      -- sizes to flex, so this contract render is what a stack/toggle/move
      -- shows immediately — no apply needed for the layout to look right.
      local fci = focused_col(st, live)
      -- The one focused leaf: lowest focus-history id across all live
      -- members. The contract below always gives it the leftover slot and
      -- a geom override can never shrink or displace it.
      local focused_a, best_fid = nil, math.huge
      for a, t in pairs(live) do
        local fid = t.window and t.window.focus_history_id or math.huge
        if fid < best_fid then best_fid, focused_a = fid, a end
      end
      if st.renderedFocusCol ~= fci then
        -- Explicit colW/member sizes are resize feedback while focused; once
        -- focus moves the contract render owns geometry again — siblings must
        -- collapse back to the floor instead of keeping stale sizes.
        st.renderedFocusCol = fci
        st.colW = {}
        st.h = {}
      end
      local fvi
      for i, vcol in ipairs(cols) do
        if vcol.idx == fci then fvi = i break end
      end
      local gapsNow, borderNow = seam_config()
      local oPads = axis_pads(gapsNow, borderNow, horizontal)
      local iPads = axis_pads(gapsNow, borderNow, not horizontal)
      local inner = (oPads.before + oPads.after) * (n - 1)
      local avail = (horizontal and area.w or area.h) - 2 * oPads.edge - inner
      local assigned = 0
      local widths = {}
      for i, vcol in ipairs(cols) do
        if i ~= fvi then
          local w = col_w(st, vcol.idx)
          widths[i] = is_flex(w) and opts_collapse or w
          assigned = assigned + widths[i]
        end
      end
      -- A grouped member's strip on the outer axis (left/right on columns,
      -- top/bottom on rows) eats inside its slot's band — the slot floor
      -- carries the thickest strip so the client keeps its minimum.
      local barSide = group_bar_side()
      local outerBar = 0
      if (horizontal and (barSide == "left" or barSide == "right"))
          or (not horizontal and (barSide == "top" or barSide == "bottom")) then
        for a, members in pairs(grouped_addrs or {}) do
          if live[a] then outerBar = math.max(outerBar, group_bar_overhead(members)) end
        end
      end
      -- Whether the strip sits on the member-stack axis: columns members
      -- stack vertically (top/bottom), rows members side by side (left/right).
      local innerBarAxis = (horizontal and (barSide == "top" or barSide == "bottom"))
        or (not horizontal and (barSide == "left" or barSide == "right"))
      -- Explicit sibling colW can overflow the span (stale state) and crush
      -- the focused slot to 1px — scale siblings so the focused keeps a floor.
      local floorW = math.min(math.max(240, opts_collapse) + outerBar, avail)
      if assigned > avail - floorW and assigned > 0 then
        local scale = (avail - floorW) / assigned
        assigned = 0
        for i in ipairs(cols) do
          if i ~= fvi then
            widths[i] = math.max(1, widths[i] * scale)
            assigned = assigned + widths[i]
          end
        end
      end
      if not opts_expand then
        -- expandMode=off kills the focus-share contract: slots render at
        -- their explicit sizes or an even split — nothing swells on focus.
        local evens, fixed = 0, 0
        for i in ipairs(cols) do
          local w = col_w(st, cols[i].idx)
          if is_flex(w) then evens = evens + 1 else fixed = fixed + w end
        end
        local each = evens > 0 and math.max(1, math.floor((avail - fixed) / evens)) or 0
        for i in ipairs(cols) do
          local w = col_w(st, cols[i].idx)
          widths[i] = is_flex(w) and each or w
        end
      else
        -- widthMultiplier (rows: heightMultiplier) caps the focused slot's
        -- share of the span; the slack distributes over the sibling sizes
        -- proportionally — the planner's distributeRemaining contract — so
        -- siblings only grow above collapse when the user asks for a
        -- smaller focused share.
        -- A single slot fills the span regardless of the multiplier (the
        -- planner's strips.length === 1 rule).
        local outerMult = horizontal and opts_wmult or opts_hmult
        local fW = assigned <= 0 and avail
          or math.min(avail - assigned, math.max(floorW, math.floor(avail * outerMult + 0.5)))
        widths[fvi or n] = math.max(1, fW)
        local slack = avail - assigned - widths[fvi or n]
        if slack > 0 and assigned > 0 then
          for i in ipairs(cols) do
            if i ~= fvi then widths[i] = widths[i] + widths[i] / assigned * slack end
          end
        end
      end

      -- animate=off disables the windowsMove leaf in apply_anim_speed_leaf
      -- (persistent — muting animations:enabled mid-render raced the
      -- compositor's scheduling and its config writes jittered the render).
      -- animateSpeed>0: the plugin owns the "windowsMove" leaf, so only
      -- move/resize transitions take the configured duration (ms→ds). Set
      -- back to 0, the config's own definition is re-emitted so the override
      -- doesn't linger.
      apply_anim_speed_leaf()

      local x, y = area.x, area.y
      local cellBox = {}
      for i, vcol in ipairs(cols) do
        local cw = widths[i]
        st.rw[col_anchor(st.cols[vcol.idx])] = cw
        local before = i == 1 and oPads.edge or oPads.before
        local after = i == n and oPads.edge or oPads.after
        local bw = math.max(1, cw + before + after)

        -- stack member inner sizes. The contract applies on the inner axis
        -- in every slot: the most recently focused member takes the rest
        -- and the others sit at collapseSize or their explicit size.
        local m = #vcol.members
        local vInner = (iPads.before + iPads.after) * (m - 1)
        local vAvail = (horizontal and area.h or area.w) - 2 * iPads.edge - vInner
        local heights = {}
        -- Every slot renders members on the same contract: the most recently
        -- focused member claims the leftover while the rest sit at their
        -- explicit size or the collapse floor. Re-evening unfocused slots
        -- would re-plump a collapsed member on every focus move or release.
        local bj, bfid = 0, math.huge
        for j, a in ipairs(vcol.members) do
          local w = live[a] and live[a].window
          local fid = w and w.focus_history_id or math.huge
          if fid < bfid then bfid, bj = fid, j end
        end
        bj = bj > 0 and bj or m
        local vAssigned = 0
        for j, a in ipairs(vcol.members) do
          if j ~= bj then
            local h = st.h[a]
            -- A grouped member's strip on the stack axis reserves its
            -- thickness inside the member's share (apply emits it in the
            -- size; a flex member gets floor + strip).
            local mbar = (innerBarAxis and grouped_addrs and grouped_addrs[a])
              and group_bar_overhead(grouped_addrs[a]) or 0
            heights[j] = (is_flex(h) and opts_collapse + mbar or h)
            vAssigned = vAssigned + heights[j]
          end
        end
        -- Over-claimed explicit member sizes must not crush the leftover
        -- member below the floor — scale them to fit.
        if vAssigned > vAvail - 1 and vAssigned > 0 then
          local scale = (vAvail - 1) / vAssigned
          vAssigned = 0
          for j = 1, m do
            if j ~= bj then
              heights[j] = math.max(1, heights[j] * scale)
              vAssigned = vAssigned + heights[j]
            end
          end
        end
        if not opts_expand then
          -- expandMode=off: members render at explicit sizes or an even
          -- split — the focused member does not swell either.
          local evens, fixed = 0, 0
          for j, a in ipairs(vcol.members) do
            local h = st.h[a]
            if is_flex(h) then evens = evens + 1 else fixed = fixed + h end
          end
          local each = evens > 0 and math.max(1, math.floor((vAvail - fixed) / evens)) or 0
          for j, a in ipairs(vcol.members) do
            heights[j] = is_flex(st.h[a]) and each or st.h[a]
          end
        else
          -- The multiplier caps the focused member's share on the stack
          -- axis too; slack distributes over the collapsed members.
          local innerMult = horizontal and opts_hmult or opts_wmult
          local fH = vAssigned <= 0 and vAvail
            or math.min(vAvail - vAssigned, math.max(opts_collapse, math.floor(vAvail * innerMult + 0.5)))
          heights[bj] = math.max(1, fH)
          local vSlack = vAvail - vAssigned - heights[bj]
          if vSlack > 0 and vAssigned > 0 then
            for j = 1, m do
              if j ~= bj then heights[j] = heights[j] + heights[j] / vAssigned * vSlack end
            end
          end
        end

        local my = y
        local mx = x
        for j, a in ipairs(vcol.members) do
          local ch = heights[j]
          st.rh[a] = ch
          local top = j == 1 and iPads.edge or iPads.before
          local bottom = j == m and iPads.edge or iPads.after
          local t = live[a]
          -- Raw contract cell (before strip insets) — geom overrides are
          -- clamped into it so a stale rect cannot escape or pop a
          -- collapsed member out of its band.
          if horizontal then
            cellBox[a] = { x = mx, y = my, w = bw, h = math.max(1, ch + top + bottom) }
          else
            cellBox[a] = { x = mx, y = my, w = math.max(1, ch + top + bottom), h = bw }
          end
          if t and (a == focused_a or not st.geom[a]) then
            -- A grouped member's strip lives inside its cell. Top keeps the
            -- native deco extents reserving inside the placed box; every
            -- other edge vacates by shrinking the box on that side (the
            -- strip thickness is already in the member's share on the
            -- stack axis, in the slot's band on the outer axis).
            local bar = (grouped_addrs and grouped_addrs[a]) and group_bar_overhead(grouped_addrs[a]) or 0
            if horizontal then
              if barSide == "bottom" then
                t:place({ x = mx, y = my, w = bw, h = math.max(1, ch + top + bottom - bar) })
              elseif barSide == "left" then
                t:place({ x = mx + bar, y = my, w = math.max(1, bw - bar), h = math.max(1, ch + top + bottom) })
              elseif barSide == "right" then
                t:place({ x = mx, y = my, w = math.max(1, bw - bar), h = math.max(1, ch + top + bottom) })
              else
                t:place({ x = mx, y = my, w = bw, h = math.max(1, ch + top + bottom) })
              end
            else
              if barSide == "bottom" then
                t:place({ x = mx, y = my, w = math.max(1, ch + top + bottom), h = math.max(1, bw - bar) })
              elseif barSide == "left" then
                t:place({ x = mx + bar, y = my, w = math.max(1, ch + top + bottom - bar), h = bw })
              elseif barSide == "right" then
                t:place({ x = mx, y = my, w = math.max(1, ch + top + bottom - bar), h = bw })
              else
                t:place({ x = mx, y = my, w = math.max(1, ch + top + bottom), h = bw + bar })
              end
            end
          end
          if horizontal then
            my = my + ch + top + bottom
          else
            mx = mx + ch + top + bottom
          end
        end
        if horizontal then x = x + bw else y = y + bw end
      end

      -- Exact rects from a "geom" layoutmsg override slot placement —
      -- clamped into each leaf's contract cell. The focused leaf was
      -- already placed by the contract above and never defers to geom:
      -- a stale rect must not under-fill it (empty margins read as a
      -- popup) nor shove a collapsed leaf out of its band.
      for a, r in pairs(st.geom or {}) do
        local t = live[a]
        if t and a ~= focused_a then
          r = sane_geom(r, area)
          local b = r and cellBox[a]
          if b then
            r.w = math.min(r.w, b.w)
            r.h = math.min(r.h, b.h)
            r.x = math.max(b.x, math.min(r.x, b.x + b.w - r.w))
            r.y = math.max(b.y, math.min(r.y, b.y + b.h - r.h))
          end
          if r then place_cell(t, r, area, a) end
        end
      end
    end,

    layout_msg = function(ctx, msg)
      local key = ws_key(ctx)
      if not key then return false end
      local want = desired_engine(key)
      if want and want ~= name and ENGINES[want] then
        return ENGINES[want].layout_msg(ctx, msg)
      end
      local st = ws_state(key)
      reset_on_layout_change(st, name)
      local live = live_addrs(ctx)
      reconcile(ctx, st, ws_opts(key), ws_opts(key).open == stackOpenValue)
      local cols = visible_cols(st, live)

      local verb, rest = msg:match("^(%S+)%s*(.*)$")

      -- "noop": a harmless landing spot the service uses to poke a
      -- recalculate (e.g. re-render collapsed slots at a new collapseSize).
      -- Must not clear st.geom — exact rects stay authoritative.
      if verb == "noop" then return true end

      if verb == "geom" then
        -- "geom a:x,y,w,h b:x,y,w,h ...": exact client rects for every listed
        -- window, overriding slot placement. Lets a mixed arrangement of
        -- columns and rows collapse on each window's own axis. While the
        -- pointer sits off every window the render stays even — a racing
        -- expand apply's geom would re-expand it, so drop the verb.
        if verb_frozen(st, rest) then return true end
        st.geom = {}
        for a, x, y, w, h in rest:gmatch("(0x%x+):(%-?%d+),(%-?%d+),(%-?%d+),(%-?%d+)") do
          st.geom[a] = { x = tonumber(x), y = tonumber(y), w = tonumber(w), h = tonumber(h) }
        end
      elseif verb == outerVerb or verb == innerVerb then
        st.geom = {}
        -- "<outerVerb> v1,v2,... [<innerVerb> a:p,...]": the outer vector
        -- applies to visible slots in order; the inner section assigns
        -- per-member client sizes by address.
        local vpart, mpart = rest:match("^(.-)%s+" .. innerVerb .. "%s*(.*)$")
        if verb == outerVerb then
          local i = 0
          for token in (vpart or rest):gmatch("[^,%s]+") do
            i = i + 1
            if cols[i] then set_col_w(st, cols[i].idx, tonumber(token) or 0) end
          end
          if mpart then
            st.h = {}
            for a, v in mpart:gmatch("(0x%x+):([%d%-]+)") do
              st.h[a] = tonumber(v) or 0
            end
          end
        else
          st.h = {}
          for a, v in rest:gmatch("(0x%x+):([%d%-]+)") do
            st.h[a] = tonumber(v) or 0
          end
        end
      elseif verb == "dump" then
        local f = io.open("/tmp/focus-now-dump.txt", "w")
        if f then
          f:write("ws=" .. tostring(key) .. "\n")
          if ctx.area then
            f:write("area=" .. tostring(ctx.area.x) .. "," .. tostring(ctx.area.y)
              .. " " .. tostring(ctx.area.w) .. "x" .. tostring(ctx.area.h) .. "\n")
          end
          for a, t in pairs(live) do f:write("live " .. a .. "\n") end
          for i, col in ipairs(st.cols) do
            f:write("col " .. i .. " w=" .. tostring(col_w(st, i))
              .. " : " .. table.concat(col, " ") .. "\n")
          end
          for a, h in pairs(st.h) do f:write("h " .. a .. " " .. tostring(h) .. "\n") end
          f:close()
        end
      else
        st.geom = {}
        local a = active_window_address()
        local ci, j
        if a then ci, j = col_of(st, a) end
        -- Returning false surfaces a compositor error notification; known
        -- verbs that cannot apply (edges, floating focus) are silent no-ops.
        if not a or not ci then return true end

        if verb == "stack" then
          local dir = rest:match("(%a+)")
          local target = dir == slotPrev and ci - 1 or dir == slotNext and ci + 1
          if not target or not st.cols[target] then return true end
          local anchor = col_anchor(st.cols[ci])
          table.remove(st.cols[ci], j)
          if #st.cols[ci] == 0 then
            table.remove(st.cols, ci)
            st.colW[anchor] = nil
            target = dir == slotPrev and ci - 1 or ci
            if target > #st.cols then target = #st.cols end
          end
          table.insert(st.cols[target], a)
          st.h[a] = 0
        elseif verb == "unstack" then
          if #st.cols[ci] < 2 then return true end
          table.remove(st.cols[ci], j)
          table.insert(st.cols, ci, { a })
          st.colW[a] = 0
        elseif verb == "togglestack" or verb == "togglesplit" then
          -- Stock SUPER + J dispatches "togglesplit" as a layoutmsg, so it
          -- reaches this provider on every user's bindings. Alias it onto
          -- togglestack: a lone window joins the neighbor's stack and a
          -- stacked window pops out into its own slot.
          -- In a stack: pop out into a slot inserted before its old slot, so
          -- toggling again stacks right back into place. Alone: join the
          -- next slot's stack (previous if there is no next).
          if #st.cols[ci] > 1 then
            table.remove(st.cols[ci], j)
            table.insert(st.cols, ci, { a })
            st.colW[a] = 0
          else
            local target = st.cols[ci + 1] and ci + 1 or (ci > 1 and ci - 1)
            if not target then return true end
            local anchor = col_anchor(st.cols[ci])
            table.remove(st.cols, ci)
            st.colW[anchor] = nil
            if target > ci then target = target - 1 end
            table.insert(st.cols[target], a)
            st.h[a] = 0
          end
        elseif verb == "move" then
          local dir = rest:match("(%a+)")
          if (dir == slotPrev or dir == slotNext) and #st.cols[ci] > 1 then
            -- Stack member moving outward: pop out and join the adjacent
            -- slot's stack (same as "stack"), keeping its inner slot.
            local target = dir == slotNext and ci + 1 or ci - 1
            if not st.cols[target] then return true end
            local anchor = col_anchor(st.cols[ci])
            table.remove(st.cols[ci], j)
            if #st.cols[ci] == 0 then
              table.remove(st.cols, ci)
              st.colW[anchor] = nil
              if target > ci then target = target - 1 end
            end
            table.insert(st.cols[target], math.min(j, #st.cols[target] + 1), a)
            st.h[a] = 0
          elseif dir == slotPrev and ci > 1 then
            st.cols[ci], st.cols[ci - 1] = st.cols[ci - 1], st.cols[ci]
          elseif dir == slotNext and ci < #st.cols then
            st.cols[ci], st.cols[ci + 1] = st.cols[ci + 1], st.cols[ci]
          elseif dir == memberPrev and j > 1 then
            st.cols[ci][j], st.cols[ci][j - 1] = st.cols[ci][j - 1], st.cols[ci][j]
          elseif dir == memberNext and j < #st.cols[ci] then
            st.cols[ci][j], st.cols[ci][j + 1] = st.cols[ci][j + 1], st.cols[ci][j]
          end
        elseif verb == "resize" then
          local dir, px = rest:match("(%a+)%s*(%-?%d*)")
          px = tonumber(px) or 0
          -- The focused slot/member always renders as the leftover, so it
          -- cannot carry an explicit size of its own — storing one is a
          -- landmine applied the moment focus moves. Instead px>0 takes px
          -- from its peers proportionally (focused grows) and px<0 gives
          -- px to them (focused shrinks).
          -- px>0 takes px from peers proportionally (focused grows); px<0
          -- gives px to them (focused shrinks). The give is capped at the
          -- focused element's current size so it can never be pushed below
          -- the render floor.
          if dir == slotPrev or dir == slotNext then
            local total = 0
            for i, slot in ipairs(st.cols) do
              if i ~= ci then total = total + (st.rw[col_anchor(slot)] or col_w(st, i)) end
            end
            if total > 0 then
              local give = px
              if give < 0 then
                local fcur = st.rw[col_anchor(st.cols[ci])] or 0
                if fcur > 1 then give = math.max(give, 1 - fcur) end
              end
              for i, slot in ipairs(st.cols) do
                if i ~= ci then
                  local cur = st.rw[col_anchor(slot)] or col_w(st, i)
                  if cur > 0 then set_col_w(st, i, math.max(1, cur - give * cur / total)) end
                end
              end
            end
          else
            local total = 0
            for _, m in ipairs(st.cols[ci]) do
              if m ~= a then total = total + (st.rh[m] or st.h[m] or 0) end
            end
            if total > 0 then
              local give = px
              if give < 0 then
                local fcur = st.rh[a] or 0
                if fcur > 1 then give = math.max(give, 1 - fcur) end
              end
              for _, m in ipairs(st.cols[ci]) do
                if m ~= a then
                  local cur = st.rh[m] or st.h[m] or 0
                  if cur > 0 then st.h[m] = math.max(1, cur - give * cur / total) end
                end
              end
            end
          end
        else
          -- Unknown msg: stock bindings can fire dwindle verbs (preselect,
          -- splitratio, movetoroot...) at a flat workspace. Returning false
          -- surfaces a compositor error notification, so accept silently.
        end
      end

      save_state()
      return true
    end,
  }
  return spec
end

ENGINES.columns = flat_spec("columns", "x")
ENGINES.rows = flat_spec("rows", "y")
hl.layout.register("columns", ENGINES.columns)

-- ---------- lua:tree : dwindle-emulating binary layout ----------
--
-- "mix" workspaces route here instead of real dwindle. The structure is a
-- binary split tree like dwindle's — new windows split the focused leaf's
-- compartment in the direction its aspect suggests — but rects come from
-- ratio subdivision of the work area, so a leaf can never clamp, lock, or
-- go negative. The arithmetic wall dwindle hits (focused + n×collapseSize
-- > span) cannot exist in ratio space.
--
-- focus-now drives geometry through the same "geom" layoutmsg contract as
-- the flat layouts: exact client rects per window, overriding tree
-- placement until a structural verb clears the override.
--
-- verbs:
--   "sizes a:w,h ..."      per-window client sizes (apply.js expansion plan);
--                          node ratios are solved from the demands bottom-up:
--                          an h-node needs Σkid widths, a v-node max; the
--                          ratio is kid0's share of the pair. Unlisted windows
--                          keep their last rendered size. Exact in share space
--                          and can never wedge — a 5px leaf is a real window.
--   "geom a:x,y,w,h ..."   exact client rects (rows/columns-style override)
--   "togglesplit"          flip the focused leaf's parent split direction
--   "move l|r|u|d"         swap the focused leaf with its geometric neighbor
--   "resize l|r|u|d <px>"  grow/shrink focused via the nearest ancestor split
--   "movetoroot"           promote the focused leaf to a root-level split
--   "preselect h|v"        pin the next insert's split direction
--   "dump"                 write the tree to /tmp/focus-now-dump.txt

local function tree_leaves(n, out)
  out = out or {}
  if not n then return out end
  if n.leaf then
    out[#out + 1] = n.leaf
  else
    tree_leaves(n.kids[1], out)
    tree_leaves(n.kids[2], out)
  end
  return out
end

-- Find a leaf and its ancestor chain (innermost parent first).
local function tree_find(n, addr, chain)
  if not n then return nil end
  if n.leaf then
    return n.leaf == addr and { leaf = n, chain = chain or {} } or nil
  end
  chain = chain or {}
  local depth = #chain
  chain[#chain + 1] = n
  local f = tree_find(n.kids[1], addr, chain) or tree_find(n.kids[2], addr, chain)
  if not f then for i = #chain, depth + 1, -1 do chain[i] = nil end end
  return f
end

local function tree_remove(st, addr)
  local f = st.tree and tree_find(st.tree, addr)
  if not f then return end
  if #f.chain == 0 then
    st.tree = nil
    return
  end
  local p = f.chain[#f.chain]
  local sib = p.kids[1] == f.leaf and p.kids[2] or p.kids[1]
  local gp = f.chain[#f.chain - 1]
  if not gp then
    st.tree = sib
  else
    for i = 1, 2 do
      if gp.kids[i] == p then gp.kids[i] = sib break end
    end
  end
  st.rects[addr] = nil
end

-- Split the leaf `at` into a node holding it and `addr`. Direction follows
-- the compartment's aspect like dwindle: wider than tall splits side by
-- side. A pending "preselect" overrides the aspect choice once.
local function tree_insert(st, addr, at, side)
  if not st.tree then
    st.tree = tleaf(addr)
    return
  end
  local f = at and tree_find(st.tree, at)
  if not f then
    local ls = tree_leaves(st.tree)
    f = #ls > 0 and tree_find(st.tree, ls[#ls]) or nil
  end
  if not f then return end
  -- Direction follows the leaf's resting (ratio) compartment, not its
  -- expanded overlay box — otherwise a focused leaf always reads wide and
  -- every insert degrades the tree into a right-leaning column comb.
  -- tree_stamp_boxes stamps n.box on every reconcile; st.rects is the
  -- overlay box and must never feed this choice.
  local box = f.leaf.box or {}
  local dir = (box.w or 0) >= (box.h or 0) and "h" or "v"
  if st.preselect then
    dir = st.preselect
    st.preselect = nil
  end
  -- side ("l"/"r"/"u"/"d") overrides the aspect pick: a drag-drop inserts
  -- on the side of the target compartment the cursor landed on.
  if side == "l" or side == "r" then dir = "h" end
  if side == "u" or side == "d" then dir = "v" end
  local leaf = tleaf(addr)
  local kids = (side == "l" or side == "u") and { leaf, f.leaf } or { f.leaf, leaf }
  local new = tnode(dir, kids[1], kids[2])
  local p = f.chain[#f.chain]
  if not p then
    st.tree = new
  else
    for i = 1, 2 do
      if p.kids[i] == f.leaf then p.kids[i] = new break end
    end
  end
end

-- In-tree live addr with the lowest focus_history_id (0 = focused now).
local tree_stamp_boxes

local function tree_focused(st, live, skip)
  local inTree = {}
  for _, a in ipairs(tree_leaves(st.tree)) do inTree[a] = true end
  local best, pick = math.huge, nil
  for a, t in pairs(live) do
    if a ~= skip and inTree[a] then
      local ok, fid = pcall(function()
        return t.window and t.window.focus_history_id
      end)
      fid = (ok and fid) or math.huge
      if fid < best then best, pick = fid, a end
    end
  end
  if not pick then
    -- focus_history_id can be nil on every leaf in rare compositor states;
    -- with no focused leaf the solve renders resting panes — the exact
    -- frozen-grid symptom. The compositor's active window is authoritative:
    -- if it is in this tree, it is the focus. On inactive workspaces it is
    -- never inTree, so this changes nothing there.
    local ok, aw = pcall(hl.get_active_window)
    if ok and aw then
      local ok2, addr = pcall(function() return aw.address end)
      if ok2 and addr and inTree[addr] then pick = addr end
    end
  end
  return pick
end

local function tree_reconcile(ctx, st, live)
  local now = os.time()
  st.missing = st.missing or {}
  -- Windows still in targets but floating are pruned INSTANTLY: the float
  -- is a deliberate state change (pop-out, float rule, shrink-refusal), not
  -- compositor teardown lag, and the GC fuse would never complete anyway —
  -- recalculate only fires on structural change, so an idle workspace
  -- leaves the floated leaf reserving its collapse minimum forever.
  local floating_now = {}
  for _, t in ipairs(ctx.targets) do
    local w = t.window
    local probe_ok, addr, floating = pcall(function()
      if not (w and w.address) then return nil end
      return w.address, w.floating
    end)
    if probe_ok and addr and floating then floating_now[addr] = true end
  end
  local pruned = false
  for _, a in ipairs(tree_leaves(st.tree)) do
    if floating_now[a] then
      st.missing[a] = nil
      st.geom[a] = nil
      if st.sizes then st.sizes[a] = nil end
      if st.pseudo then st.pseudo[a] = nil end
      tree_remove(st, a)
      pruned = true
    elseif live[a] then
      st.missing[a] = nil
    else
      st.missing[a] = st.missing[a] or now
      if now - st.missing[a] > GC_SECONDS then
        st.missing[a] = nil
        st.geom[a] = nil
        if st.sizes then st.sizes[a] = nil end
        if st.pseudo then st.pseudo[a] = nil end
        tree_remove(st, a)
        pruned = true
      end
    end
  end
  if pruned then save_state() end
  local inTree = {}
  for _, a in ipairs(tree_leaves(st.tree)) do inTree[a] = true end
  -- Stamp resting compartments before any insert: the split direction reads
  -- the leaf's resting box, and the sizes overlay never stamps n.box — only
  -- this walk does. Without it every new leaf reads the expanded overlay
  -- rect, always picks "h", and the tree degrades into a column comb.
  if st.tree then tree_stamp_boxes(st, st.tree, ctx.area, ctx.area) end
  for _, t in ipairs(ctx.targets) do
    local w = t.window
    local probe_ok, a, floating = pcall(function()
      if not (w and w.address) then return nil end
      return w.address, w.floating
    end)
    if probe_ok and a and not inTree[a] and not floating and not closing_recently(a) then
      tree_insert(st, a, tree_focused(st, live, a))
      inTree[a] = true
      st.new_leaf_at = st.new_leaf_at or {}
      st.new_leaf_at[a] = os.clock()
    end
  end
end

-- Size solve for "sizes" verbs, as a pure render overlay: demands are
-- computed bottom-up (a leaf wants its target client size, or its last
-- rendered size, or an even share when brand new), then the tree is
-- walked top-down placing every leaf at its solved box. Node ratios are
-- NEVER mutated — the resting arrangement stays whatever the user and
-- inserts made it, and expansion rides on top.
--
-- An h-node demands the sum of its kids' widths and the max of their
-- heights, a v-node vice-versa. The split itself follows the collapse
-- contract: the focused subtree free-fills, every non-focused subtree
-- renders at its collapse minimum — demand magnitudes are only carried
-- through min/focused, never shared proportionally. Oversubscribed
-- minimums bail out to tree_grid_render.
local function tree_minimum(n, area, edges)
  edges = edges or { left = true, right = true, top = true, bottom = true }
  if n.leaf then
    local gaps, border = seam_config()
    local left = border + (edges.left and 0 or (gaps.left or 0))
    local right = border + (edges.right and 0 or (gaps.right or 0))
    local top = border + (edges.top and 0 or (gaps.top or 0))
    local bottom = border + (edges.bottom and 0 or (gaps.bottom or 0))
    if grouped_addrs and grouped_addrs[n.leaf] then
      -- The strip's edge carries the reservation so the client keeps its
      -- floor next to it: top via native extents, other edges via the
      -- place-box inset in tree_place_client.
      local bar = group_bar_overhead(grouped_addrs[n.leaf])
      local side = group_bar_side()
      if side == "bottom" then bottom = bottom + bar
      elseif side == "left" then left = left + bar
      elseif side == "right" then right = right + bar
      else top = top + bar end
    end
    -- A leaf whose client proved it cannot shrink (shrink-refusal override)
    -- carries its observed size as the floor — the solver then gives it a
    -- wider compartment instead of fighting it every render.
    local ov = leaf_min_overrides and leaf_min_overrides[n.leaf]
    local fw = ov and math.max(collapse_floor(), ov.w) or collapse_floor()
    local fh = ov and math.max(collapse_floor(), ov.h) or collapse_floor()
    return { w = fw + left + right, h = fh + top + bottom,
      left = left, right = right, top = top, bottom = bottom }
  end
  local box = n.box or area
  local dir = n.dir
  if dir == "auto" or not dir then dir = box.w >= box.h and "h" or "v" end
  local a = tree_minimum(n.kids[1], area, {
    left = edges.left, right = dir ~= "h" and edges.right, top = edges.top, bottom = dir ~= "v" and edges.bottom,
  })
  local b = tree_minimum(n.kids[2], area, {
    left = dir ~= "h" and edges.left, right = edges.right, top = dir ~= "v" and edges.top, bottom = edges.bottom,
  })
  return {
    w = dir == "h" and a.w + b.w or math.max(a.w, b.w),
    h = dir == "v" and a.h + b.h or math.max(a.h, b.h),
    dir = dir, kids = { a, b },
  }
end

local function tree_place_client(t, r, box, area, a)
  local minimum = tree_minimum({ leaf = a }, area, {})
  local left, right, top, bottom = minimum.left, minimum.right, minimum.top, minimum.bottom
  if grouped_addrs and grouped_addrs[a] then
    local side = group_bar_side()
    if side ~= "top" then
      -- Off-top strips live outside the place box: shrink the cell on the
      -- strip edge so the client vacates it, and drop the bar from the
      -- box's own edges (it stays in the minimum the solver accounted).
      local bar = group_bar_overhead(grouped_addrs[a])
      if side == "bottom" then
        bottom = math.max(0, bottom - bar)
        box = { x = box.x, y = box.y, w = box.w, h = math.max(1, box.h - bar) }
      elseif side == "left" then
        left = math.max(0, left - bar)
        box = { x = box.x + bar, y = box.y, w = math.max(1, box.w - bar), h = box.h }
      elseif side == "right" then
        right = math.max(0, right - bar)
        box = { x = box.x, y = box.y, w = math.max(1, box.w - bar), h = box.h }
      end
    end
  end
  local w = math.min(box.w, math.max(minimum.w, r.w + left + right))
  local h = math.min(box.h, math.max(minimum.h, r.h + top + bottom))
  if fn_surface_inflate then w, h = w + fn_surface_inflate, h + fn_surface_inflate end
  local x = math.max(box.x, math.min(r.x - left, box.x + box.w - w))
  local y = math.max(box.y, math.min(r.y - top, box.y + box.h - h))
  -- Same identical-rect dedupe as place_cell: re-rendering an unchanged
  -- arrangement must not re-dispatch a resize to the app. Live size check
  -- re-asserts if the compositor drifted the client off our last commit.
  placed_rects = placed_rects or {}
  local pl = placed_rects[a]
  if pl and pl.x == x and pl.y == y and pl.w == w and pl.h == h then
    local ws = t.window and t.window.size
    if ws and ws.x == w - left - right and ws.y == h - top - bottom then return end
  end
  placed_rects[a] = { x = x, y = y, w = w, h = h, cw = w - left - right, ch = h - top - bottom, area = area, at = os.time() }
  t:place({ x = x, y = y, w = w, h = h })
end

local function tree_split(span, ratio, first, second)
  assert(span >= first + second, "focus-now: subtree cannot fit collapseSize")
  return math.max(first, math.min(span - second, math.floor(span * ratio)))
end

-- Stamp n.box with the resting compartment each node would occupy without
-- the expansion overlay — same subdivision math as tree_render, no place()
-- calls. Inserts read these boxes for their aspect-based split direction.
tree_stamp_boxes = function(st, n, box, area)
  n.box = box
  if n.leaf then return end
  local minimum = tree_minimum(n, area)
  if minimum.dir == "h" then
    local w0 = tree_split(box.w, n.ratio or 0.5, minimum.kids[1].w, minimum.kids[2].w)
    tree_stamp_boxes(st, n.kids[1], { x = box.x, y = box.y, w = w0, h = box.h }, area)
    tree_stamp_boxes(st, n.kids[2], { x = box.x + w0, y = box.y, w = box.w - w0, h = box.h }, area)
  else
    local h0 = tree_split(box.h, n.ratio or 0.5, minimum.kids[1].h, minimum.kids[2].h)
    tree_stamp_boxes(st, n.kids[1], { x = box.x, y = box.y, w = box.w, h = h0 }, area)
    tree_stamp_boxes(st, n.kids[2], { x = box.x, y = box.y + h0, w = box.w, h = box.h - h0 }, area)
  end
end

local function tree_req(st, n, sizes, leafCount, area, minimum, focused)
  minimum = minimum or tree_minimum(n, area)
  if n.leaf then
    local s = sizes[n.leaf]
    local r = st.rects[n.leaf] or {}
    local w = s and s.w or r.w or (leafCount > 0 and area.w / leafCount or area.w)
    local h = s and s.h or r.h or area.h
    -- cell demand: client plus the gap pads each side eats; never demand
    -- below the collapse floor — a sliver rect must not feed back into
    -- the next solve and keep a window unreachable.
    return { w = math.max(minimum.w, w + minimum.left + minimum.right),
      h = math.max(minimum.h, h + minimum.top + minimum.bottom), minW = minimum.w, minH = minimum.h,
      focused = n.leaf == focused }
  end
  local r0 = tree_req(st, n.kids[1], sizes, leafCount, area, minimum.kids[1], focused)
  local r1 = tree_req(st, n.kids[2], sizes, leafCount, area, minimum.kids[2], focused)
  local dir = minimum.dir
  if dir == "h" then
    return { w = r0.w + r1.w, h = math.max(r0.h, r1.h), minW = r0.minW + r1.minW, minH = math.max(r0.minH, r1.minH), focused = r0.focused or r1.focused, _r0 = r0, _r1 = r1, _dir = "h" }
  end
  return { w = math.max(r0.w, r1.w), h = r0.h + r1.h, minW = math.max(r0.minW, r1.minW), minH = r0.minH + r1.minH, focused = r0.focused or r1.focused, _r0 = r0, _r1 = r1, _dir = "v" }
end

-- Place one leaf's client inside its solved box. The focus contract is
-- absolute here: the focused leaf ALWAYS fills the box — a stale exact
-- rect (geom emitted for an older arrangement, or one that crossed from a
-- flat workspace) must never leave it under-expanded with empty margins
-- that read as a popup. Non-focused geom rects are clamped INTO the box
-- for the same reason — a stale rect cannot escape the collapsed cell.
local function tree_leaf_place(st, t, a, box, area, geom, focused)
  local ps = st.pseudo and st.pseudo[a]
  if ps and ps.w > 0 and ps.h > 0 and ps.w >= collapse_floor() and ps.h >= collapse_floor() then
    -- Pseudo box: a fixed client size centered in the compartment.
    local psGaps, psBorder = seam_config()
    local psX = axis_pads(psGaps, psBorder, true)
    local psY = axis_pads(psGaps, psBorder, false)
    local cw = math.min(ps.w, math.max(1, box.w - psX.before - psX.after))
    local ch = math.min(ps.h, math.max(1, box.h - psY.before - psY.after))
    tree_place_client(t, {
      x = box.x + math.floor((box.w - cw) / 2),
      y = box.y + math.floor((box.h - ch) / 2),
      w = cw, h = ch,
    }, box, area, a)
    return
  end
  local g = not focused and sane_geom(geom[a], area)
  if not g then
    tree_place_client(t, box, box, area, a)
    return
  end
  g.w = math.min(g.w, box.w)
  g.h = math.min(g.h, box.h)
  g.x = math.max(box.x, math.min(g.x, box.x + box.w - g.w))
  g.y = math.max(box.y, math.min(g.y, box.y + box.h - g.h))
  tree_place_client(t, g, box, area, a)
end

local function tree_solve_render(st, n, req, box, live, geom, area)
  if n.leaf then
    local a = n.leaf
    st.rects[a] = box
    local t = live[a]
    if t then tree_leaf_place(st, t, a, box, area, geom, req.focused) end
    return
  end
  -- Collapse contract (do NOT change to proportional sharing): every
  -- non-focused subtree renders at its collapse minimum and the focused
  -- subtree free-fills the remainder -- identical to the dwindle path's
  -- "siblings pinned to collapseSize" rule. Demand sizes only matter
  -- through each leaf's min/focused flag; a large non-focused demand is
  -- deliberately ignored. When neither side is focused the subtree with
  -- the bigger cross-axis minimum keeps the remainder so grouped bars
  -- stay legible.
  if req._dir == "h" then
    local first = req._r0.focused or (not req._r1.focused and req._r0.minH >= req._r1.minH)
    local w0 = first and box.w - req._r1.minW or req._r0.minW
    assert(w0 >= req._r0.minW and box.w - w0 >= req._r1.minW, "focus-now: subtree cannot fit collapseSize")
    tree_solve_render(st, n.kids[1], req._r0, { x = box.x, y = box.y, w = w0, h = box.h }, live, geom, area)
    tree_solve_render(st, n.kids[2], req._r1, { x = box.x + w0, y = box.y, w = math.max(1, box.w - w0), h = box.h }, live, geom, area)
  else
    local first = req._r0.focused or (not req._r1.focused and req._r0.minW >= req._r1.minW)
    local h0 = first and box.h - req._r1.minH or req._r0.minH
    assert(h0 >= req._r0.minH and box.h - h0 >= req._r1.minH, "focus-now: subtree cannot fit collapseSize")
    tree_solve_render(st, n.kids[1], req._r0, { x = box.x, y = box.y, w = box.w, h = h0 }, live, geom, area)
    tree_solve_render(st, n.kids[2], req._r1, { x = box.x, y = box.y + h0, w = box.w, h = box.h - h0 }, live, geom, area)
  end
end

-- Snapshot the nearest ancestor split on each axis into st.dragbase —
-- the absolute baseline a pointer resize applies deltas against.
local function tree_grab(st, chain, addr)
  local base = {}
  for i = #chain, 1, -1 do
    local p = chain[i]
    local pdir = p.dir == "auto" and (p.box and (p.box.w >= p.box.h and "h" or "v") or "h") or p.dir
    local span = (pdir == "h" and p.box and p.box.w) or (pdir == "v" and p.box and p.box.h) or 0
    if span > 0 then
      local first = tree_find(p.kids[1], addr) ~= nil
      if pdir == "h" and not base.h then
        base.h = { node = p, ratio = p.ratio or 0.5, span = span, sign = first and 1 or -1 }
      elseif pdir == "v" and not base.v then
        base.v = { node = p, ratio = p.ratio or 0.5, span = span, sign = first and 1 or -1 }
      end
    end
    if base.h and base.v then break end
  end
  st.dragbase = base
end

local function tree_drag_apply(base, dx, dy)
  if base.h then
    base.h.node.ratio = math.max(0.02, math.min(0.98, base.h.ratio + base.h.sign * dx / base.h.span))
  end
  if base.v then
    base.v.node.ratio = math.max(0.02, math.min(0.98, base.v.ratio + base.v.sign * dy / base.v.span))
  end
end

-- Grow a leaf by px on the given split axis through the nearest ancestor
-- of that direction; px<0 gives size back to the sibling. Returns early at
-- the first matching ancestor — mirrors how dwindle's resizewindowpixel
-- climbs to the split that affects the window on that axis.
local function tree_axis_grow(inTree, addr, want, px)
  for i = #inTree.chain, 1, -1 do
    local p = inTree.chain[i]
    local pdir = p.dir == "auto" and (p.box and (p.box.w >= p.box.h and "h" or "v") or "h") or p.dir
    if pdir == want then
      local span = (want == "h" and (p.box and p.box.w) or (p.box and p.box.h)) or 0
      if span > 0 then
        local delta = px / span
        if tree_find(p.kids[1], addr) == nil then delta = -delta end
        p.ratio = math.max(0.02, math.min(0.98, (p.ratio or 0.5) + delta))
      end
      return
    end
  end
end

-- Recursive subdivision: each node hands its cell to its children by ratio.
-- Cell boxes tile the area contiguously — place() derives the client rect
-- from the cell the same way the flat layouts render it. A node's rendered
-- box is cached for insert-direction and resize-ratio math.
local function tree_render(st, n, box, live, geom, area, minimum)
  minimum = minimum or tree_minimum(n, area)
  n.box = box
  if n.leaf then
    local a = n.leaf
    st.rects[a] = box
    local t = live[a]
    if t then tree_leaf_place(st, t, a, box, area, geom, false) end
    return
  end
  local dir = minimum.dir
  if dir == "h" then
    local w0 = tree_split(box.w, n.ratio or 0.5, minimum.kids[1].w, minimum.kids[2].w)
    tree_render(st, n.kids[1], { x = box.x, y = box.y, w = w0, h = box.h }, live, geom, area, minimum.kids[1])
    tree_render(st, n.kids[2], { x = box.x + w0, y = box.y, w = box.w - w0, h = box.h }, live, geom, area, minimum.kids[2])
  else
    local h0 = tree_split(box.h, n.ratio or 0.5, minimum.kids[1].h, minimum.kids[2].h)
    tree_render(st, n.kids[1], { x = box.x, y = box.y, w = box.w, h = h0 }, live, geom, area, minimum.kids[1])
    tree_render(st, n.kids[2], { x = box.x, y = box.y + h0, w = box.w, h = box.h - h0 }, live, geom, area, minimum.kids[2])
  end
end

local function tree_grid_render(st, live, geom, area, focused)
  local leaves = tree_leaves(st.tree)
  local minimum = tree_minimum({ leaf = true }, area, {})
  local maxCols, maxRows = math.floor(area.w / minimum.w), math.floor(area.h / minimum.h)
  assert(maxCols > 0 and maxRows > 0 and #leaves <= maxCols * maxRows,
    "focus-now: screen cannot fit all windows at collapseSize")
  if focused and tree_find(st.tree, focused) then
    local others = {}
    for _, a in ipairs(leaves) do if a ~= focused then others[#others + 1] = a end end
    local edge = tree_minimum({ leaf = true }, area)
    local cols = math.ceil(#leaves / maxRows)
    local leftRows = math.max(0, #others - (cols - 1) * maxRows)
    local right, index = area.x + area.w, 1
    for col = 1, cols - 1 do
      local w = minimum.w - (col == 1 and minimum.right - edge.right or 0)
      right = right - w
      local rows = math.min(maxRows, #others - index + 1 - leftRows)
      for row = 0, rows - 1 do
        local y = math.floor(row * area.h / rows)
        local bottom = math.floor((row + 1) * area.h / rows)
        tree_render(st, tree_find(st.tree, others[index]).leaf,
          { x = right, y = area.y + y, w = w, h = bottom - y }, live, geom, area)
        index = index + 1
      end
    end
    local bottom = area.y + area.h
    while index <= #others do
      local h = minimum.h - (index == (cols - 1) * maxRows + 1 and minimum.bottom - edge.bottom or 0)
      bottom = bottom - h
      tree_render(st, tree_find(st.tree, others[index]).leaf,
        { x = area.x, y = bottom, w = right - area.x, h = h }, live, geom, area)
      index = index + 1
    end
    tree_render(st, tree_find(st.tree, focused).leaf,
      { x = area.x, y = area.y, w = right - area.x, h = bottom - area.y }, live, geom, area)
    return
  end
  local cols = math.min(maxCols, math.max(math.ceil(#leaves / maxRows), math.ceil(math.sqrt(#leaves * area.w / area.h))))
  local rows = math.ceil(#leaves / cols)
  for i, a in ipairs(leaves) do
    local col, row = (i - 1) % cols, math.floor((i - 1) / cols)
    local x, y = math.floor(col * area.w / cols), math.floor(row * area.h / rows)
    local right, bottom = math.floor((col + 1) * area.w / cols), math.floor((row + 1) * area.h / rows)
    tree_render(st, tree_find(st.tree, a).leaf,
      { x = area.x + x, y = area.y + y, w = right - x, h = bottom - y }, live, geom, area)
  end
end

local function tree_swap_neighbor(st, addr, dir)
  local f = st.tree and tree_find(st.tree, addr)
  if not f then return end
  local mine = f.leaf.box or st.rects[addr]
  if not mine then return end
  local cx, cy = mine.x + mine.w / 2, mine.y + mine.h / 2
  local pick, pickA = math.huge, nil
  for _, a in ipairs(tree_leaves(st.tree)) do
    if a ~= addr then
      local r = st.rects[a]
      if r then
        local rx, ry = r.x + r.w / 2, r.y + r.h / 2
        local ok = (dir == "l" and rx < cx) or (dir == "r" and rx > cx)
          or (dir == "u" and ry < cy) or (dir == "d" and ry > cy)
        if ok then
          -- distance along the move axis dominates; cross-axis distance is
          -- a tiebreaker so stacked neighbors pick the closest overlap.
          local d = (dir == "l" or dir == "r")
            and math.abs(rx - cx) + math.abs(ry - cy) * 4
            or math.abs(ry - cy) + math.abs(rx - cx) * 4
          if d < pick then pick, pickA = d, a end
        end
      end
    end
  end
  if not pickA then return end
  local other = tree_find(st.tree, pickA)
  if other then f.leaf.leaf, other.leaf.leaf = other.leaf.leaf, f.leaf.leaf end
end

-- ---------- pointer drag engine ----------
-- resize_on_border has no bind to rebind and input.mouse events are not
-- marshaled to lua, but the compositor still calls the algorithm's
-- resizeTarget on every drag move — and resizeTarget triggers
-- recalculate. So the interception point is recalculate itself: while a
-- mouse button is held with the cursor near a leaf edge, an interactive
-- border resize is in progress; grab the split baseline on the first
-- sighting and apply cursor deltas on every recalc after.
local EDGE_ZONE = 8

local function tree_leaf_at(st, x, y)
  for a, r in pairs(st.rects or {}) do
    if r.w and r.w > 0 and x >= r.x and x < r.x + r.w and y >= r.y and y < r.y + r.h then
      return a, r
    end
  end
end

local function drag_log(line)
  local f = io.open("/tmp/focus-now-drag.log", "a")
  if f then f:write(os.date("%H:%M:%S") .. ". " .. line .. "\n") f:close() end
end

-- Re-insert `da` as a split on the side of the compartment under (x,y)
-- — dwindle's drag-drop semantics. Shared by the dropat verb and the
-- movedTarget drop detection in the pointer engine.
local function tree_drop_at(st, da, x, y)
  local target, side = nil, nil
  for a2, r in pairs(st.rects) do
    if a2 ~= da and r.w and r.w > 0 and x >= r.x and x < r.x + r.w
       and y >= r.y and y < r.y + r.h then
      target = a2
      if r.w >= r.h then
        side = ((x - r.x) / r.w) < 0.5 and "l" or "r"
      else
        side = ((y - r.y) / r.h) < 0.5 and "u" or "d"
      end
    end
  end
  if not target then return false end
  if tree_find(st.tree, da) then tree_remove(st, da) end
  tree_insert(st, da, target, side)
  st.sizes = st.sizes or {}
  st.sizes[da] = nil
  st.geom = st.geom or {}
  st.geom[da] = nil
  return true
end

-- is_key_down sees keyboard keys but not mouse buttons — SUPER is the
-- only held modifier we can observe, and it's the modifier the resize
-- bind uses.
local function tree_super_held()
  local function down(key)
    local ok, held = pcall(hl.is_key_down, key)
    return ok and held == true
  end
  return down("Super_L") or down("Super_R") or down(133) or down(134)
end

-- Called at the top of the tree's recalculate, before render.
--
-- Move-drag: the stock "Move window" bind runs the real compositor drag;
-- on release the compositor calls movedTarget, which for a lua layout
-- re-appends the target — ctx.targets then lists the address twice. That
-- duplicate is the drop signal: re-insert the window at the cursor.
--
-- Resize (SUPER+drag and resize_on_border): every interactive resize
-- move calls resizeTarget, which only recalculates for a lua layout —
-- so a resize drag shows up here as a burst of recalcs while the cursor
-- moves. On the first burst frame the leaf under the cursor (edge-near)
-- or the active window's leaf is grabbed; each later frame applies the
-- cursor delta against the grabbed baseline. The session expires after
-- ~0.5s of recalc silence.
local function tree_pointer_engine(st, ctx)
  local now = os.clock()

  -- Drop detection via movedTarget duplicates.
  st.seen = st.seen or {}
  local counts = {}
  for _, t in ipairs(ctx.targets) do
    local w = t.window
    local a = w and w.address
    if a then counts[a] = (counts[a] or 0) + 1 end
  end
  for a, n in pairs(counts) do
    if (st.seen[a] or 0) > 0 and n > st.seen[a] then
      local p = hl.get_cursor_pos and hl.get_cursor_pos() or nil
      drag_log("drop " .. a .. " cur=" .. tostring(p and math.floor(p.x)) .. "," .. tostring(p and math.floor(p.y)))
      if p and tree_drop_at(st, a, p.x, p.y) then save_state() end
    end
    if n > (st.seen[a] or 0) then st.seen[a] = n end
  end

  -- Resize burst detection.
  local p = hl.get_cursor_pos and hl.get_cursor_pos() or nil
  st.rz = st.rz or { t = 0, count = 0 }
  if not p then return end
  if st.rz.active then
    -- Only drag-cadence frames (resizeTarget per mouse-move, ~16ms)
    -- apply deltas and keep the session alive; sparse recalcs let the
    -- 0.5s clock run out so a released drag can't keep following.
    if st.rz.super and not tree_super_held() then
      drag_log("resize end (super released)")
      st.rz = { t = now, count = 0, x0 = p.x, y0 = p.y }
    elseif now - (st.rz.prev or 0) < 0.1 then
      tree_drag_apply(st.rz.base or {}, p.x - st.rz.x0, p.y - st.rz.y0)
      st.rz.prev = now
      st.rz.t = now
    elseif now - st.rz.t > 0.5 then
      drag_log("resize end")
      st.rz = { t = now, count = 0, x0 = p.x, y0 = p.y }
    end
    return
  end
  if now - st.rz.t > 0.15 then
    st.rz.count = 0
    st.rz.x0, st.rz.y0 = p.x, p.y
    st.rz.a = nil
  end
  st.rz.count = st.rz.count + 1
  st.rz.t = now
  if st.rz.count < 2 then return end
  if not st.rz.x0 or not st.rz.y0 then
    st.rz.x0, st.rz.y0 = p.x, p.y
    return
  end
  local moved = math.abs(p.x - st.rz.x0) + math.abs(p.y - st.rz.y0) >= 4
  if not moved then return end
  -- Two resize intents reach here through resizeTarget bursts:
  --   border edge-drag: cursor sits within EDGE_ZONE of a leaf edge
  --   SUPER+mouse:273:  SUPER held, target is the active window
  -- Anything else is an unrelated recalc burst and must not arm.
  local superHeld = tree_super_held()
  local a, r = st.rz.a, nil
  if not a then
    a, r = tree_leaf_at(st, st.rz.x0, st.rz.y0)
    local active = active_window_address()
    if a and r then
      local nearEdge = (st.rz.x0 - r.x < EDGE_ZONE) or (r.x + r.w - st.rz.x0 < EDGE_ZONE)
        or (st.rz.y0 - r.y < EDGE_ZONE) or (r.y + r.h - st.rz.y0 < EDGE_ZONE)
      if not nearEdge then
        if superHeld and active and tree_find(st.tree, active) then
          a = active
          st.rz.super = true
        else
          return
        end
      end
    elseif superHeld and active and tree_find(st.tree, active) then
      a = active
      st.rz.super = true
    else
      return
    end
    st.rz.a = a
  end
  local it = tree_find(st.tree, a)
  if not it then return end
  tree_grab(st, it.chain, a)
  -- A resize is a structural op: drop the expansion overlay so the ratio
  -- deltas are visible while dragging. The apply engine re-emits sizes
  -- on the next focus/hover pass.
  st.sizes = {}
  st.geom = {}
  st.rz.active = true
  st.rz.base = st.dragbase
  st.rz.prev = now
  st.rz.t = now
  drag_log("resize arm " .. a)
end

local tree_recalculate_inner  -- forward: assigned below, called by recovery

-- Cause-independent recovery for the frozen-pane failure class. Whatever
-- the poison (dead window objects, corrupt overlay state, bogus floors, a
-- stuck freeze), persistent render failure converges to one nuclear fix:
-- drop every suspect input and rebuild the structure fresh from live
-- windows. Throttled to once a minute — transient poisons (mid-teardown
-- windows) clear through the normal GC in seconds and never reach this.
local function attempt_recovery(ctx, key, st, why)
  if not st then return end
  local now = os.time()
  st.recalc_fail_since = st.recalc_fail_since or now
  if now - st.recalc_fail_since <= 5 then return end
  if st.last_rebuild and now - st.last_rebuild < 60 then return end
  st.last_rebuild = now
  st.recalc_fail_since = nil
  for a in pairs(leaf_min_overrides or {}) do
    if st.tree and tree_find(st.tree, a) then leaf_min_overrides[a] = nil end
  end
  st.tree, st.sizes, st.geom, st.missing, st.rz = nil, nil, {}, {}, nil
  pcall(function() focus_now_set_hover_release(false) end)
  pcall(function()
    local f = io.open("/tmp/focus-now-render-debug.log", "a")
    if f then
      f:write(os.date("%H:%M:%S") .. " TREE-REBUILD ws=" .. tostring(key)
        .. " why=" .. tostring(why) .. "\n")
      f:close()
    end
  end)
  pcall(tree_recalculate_inner, ctx)
end

tree_recalculate_inner = function(ctx)
    if #ctx.targets == 0 then return end
    local key = ws_key(ctx)
    local st = key and ws_state(key)
      or { cols = {}, colW = {}, h = {}, missing = {}, geom = {}, rects = {} }
    reset_on_layout_change(st, "tree")
    st.rects = st.rects or {}
    st.pseudo = st.pseudo or {}
    if key then ws_opts(key) end
    local live = live_addrs(ctx)
    tree_reconcile(ctx, st, live)
    -- Pointer interception: movedTarget duplicates = drag drops; recalc
    -- bursts + cursor motion = interactive resizes (SUPER+drag and
    -- resize_on_border both reach here through resizeTarget).
    tree_pointer_engine(st, ctx)
    if st.tree then
      apply_anim_speed_leaf()
      -- A "sizes" plan renders as an overlay: demands are solved and every
      -- leaf lands at its solved box, but node ratios are never mutated —
      -- the resting tree stays balanced and expansion rides on top.
      if opts_enabled and opts_expand then
        local leafCount = #tree_leaves(st.tree)
        -- A solve with no focused leaf renders resting-ish panes — the same
        -- visible state as the freeze bug. Log it once per workspace so the
        -- next report carries evidence instead of guesses.
        if leafCount > 1 and not tree_focused(st, live) and not st._nolog_nofocus then
          st._nolog_nofocus = true
          pcall(function()
            local f = io.open("/tmp/focus-now-render-debug.log", "a")
            if f then
              f:write(os.date("%H:%M:%S") .. " NO-FOCUSED-LEAF ws=" .. tostring(key)
                .. " tree=" .. tostring(tree_ser(st.tree)) .. "\n")
              for a, t in pairs(live) do
                local w = t.window
                f:write("  live " .. tostring(a) .. " fh=" .. tostring(w and w.focus_history_id) .. "\n")
              end
              f:close()
            end
          end)
        elseif tree_focused(st, live) then
          st._nolog_nofocus = nil
        end
        -- The expansion solve must never kill the render: an assert or a
        -- poisoned minimum (overshot shrink-refusal floor) leaves every
        -- window frozen at its last commit until the next lucky recalc.
        -- Any failure falls back to the resting ratio render — visually
        -- plain, but alive.
        local ok, solve_err = pcall(function()
          local req = tree_req(st, st.tree, st.sizes or {}, leafCount, ctx.area, nil, tree_focused(st, live))
          if req.minW > ctx.area.w or req.minH > ctx.area.h then
            tree_grid_render(st, live, st.geom or {}, ctx.area, tree_focused(st, live))
          else
            tree_solve_render(st, st.tree, req, ctx.area, live, st.geom or {}, ctx.area)
          end
        end)
        if not ok then
          -- Capture the exact failure: the fallback reads identical to the
          -- frozen-pane bug, so the cause must be on disk to ever be fixed.
          pcall(function()
            local f = io.open("/tmp/focus-now-render-debug.log", "a")
            if f then
              f:write(os.date("%H:%M:%S") .. " SOLVE-FAIL ws=" .. tostring(key)
                .. " err=" .. tostring(solve_err)
                .. " tree=" .. tostring(tree_ser(st.tree)) .. "\n")
              for a, ov in pairs(leaf_min_overrides or {}) do
                f:write("  override " .. tostring(a) .. " w=" .. tostring(ov.w) .. " h=" .. tostring(ov.h) .. "\n")
              end
              f:close()
            end
          end)
          -- A failed solve is nearly always poisoned minimums from overshot
          -- shrink floors — clear them (genuine refusers re-record within
          -- seconds) so the next render solves clean instead of falling
          -- back forever.
          for a in pairs(leaf_min_overrides or {}) do
            if tree_find(st.tree, a) then leaf_min_overrides[a] = nil end
          end
          local minimum = tree_minimum(st.tree, ctx.area)
          tree_render(st, st.tree, ctx.area, live, st.geom or {}, ctx.area, minimum)
          attempt_recovery(ctx, key, st, "solve-fail")
        else
          st.recalc_fail_since = nil
        end
      else
        local minimum = tree_minimum(st.tree, ctx.area)
        if minimum.w > ctx.area.w or minimum.h > ctx.area.h then
          tree_grid_render(st, live, st.geom or {}, ctx.area)
        else
          tree_render(st, st.tree, ctx.area, live, st.geom or {}, ctx.area, minimum)
        end
      end
    end
end

local tree_spec = {
  recalculate = function(ctx)
    if #ctx.targets == 0 then return end
    local key = ws_key(ctx)
    local want = key and desired_engine(key)
    if want and want ~= "tree" and ENGINES[want] then
      return ENGINES[want].recalculate(ctx)
    end
    -- Whole-body umbrella: the solve has its own pcall, but a raise in
    -- reconcile/pointer/focus bookkeeping used to kill the render before
    -- the solve ever ran — the workspace froze at resting panes with no
    -- evidence. Now every failure is logged and persistent failure
    -- escalates to a structure rebuild.
    local ok, err = pcall(tree_recalculate_inner, ctx)
    if ok then return end
    local st = key and ws_state(key)
    pcall(function()
      local f = io.open("/tmp/focus-now-render-debug.log", "a")
      if f then
        f:write(os.date("%H:%M:%S") .. " RECALC-FAIL ws=" .. tostring(key)
          .. " err=" .. tostring(err) .. "\n")
        f:close()
      end
    end)
    attempt_recovery(ctx, key, st, "recalc-fail")
  end,

  layout_msg = function(ctx, msg)
    local key = ws_key(ctx)
    -- A layoutmsg with no tiled targets (all windows floated mid-arrange) has
    -- nothing to apply to — accept it silently. Returning false surfaces a
    -- "rejected layoutmsg" error that aborts the caller (o.workspace_mode
    -- dies halfway through floating a workspace).
    if not key then return true end
    local want = desired_engine(key)
    if want and want ~= "tree" and ENGINES[want] then
      return ENGINES[want].layout_msg(ctx, msg)
    end
    local st = ws_state(key)
    reset_on_layout_change(st, "tree")
    st.rects = st.rects or {}
    st.pseudo = st.pseudo or {}
    local live = live_addrs(ctx)
    tree_reconcile(ctx, st, live)

    local verb, rest = msg:match("^(%S+)%s*(.*)$")

    -- "noop": dispatchers wrapped for parity need a harmless landing spot
    -- (e.g. interactive window.drag) — must not touch overlay state.
    if verb == "noop" then return true end

    if verb == "sizes" then
      -- Per-window client sizes from apply.js: "sizes a:w,h b:w,h ...".
      -- The tree solves node ratios from the demands — exact shares, no
      -- clamps. Freeze while the pointer sits off every window.
      if verb_frozen(st, rest) then return true end
      st.sizes = {}
      for a, w, h in rest:gmatch("(0x%x+):(%-?%d+),(%-?%d+)") do
        -- Never accept a sub-collapse demand: a 0/1px request renders a
        -- window unreachable and feeds back into the next apply.
        st.sizes[a] = { w = math.max(collapse_floor(), tonumber(w) or 0), h = math.max(collapse_floor(), tonumber(h) or 0) }
      end
      st.geom = {}
    elseif verb == "geom" then
      -- Exact client rects from apply.js, same contract as the flat
      -- layouts: they override tree placement and a structural verb clears
      -- them. Freeze while the pointer sits off every window.
      if verb_frozen(st, rest) then return true end
      st.geom = {}
      st.sizes = {}
      for a, x, y, w, h in rest:gmatch("(0x%x+):(%-?%d+),(%-?%d+),(%-?%d+),(%-?%d+)") do
        st.geom[a] = { x = tonumber(x), y = tonumber(y), w = tonumber(w), h = tonumber(h) }
      end
    elseif verb == "dump" then
      local f = io.open("/tmp/focus-now-dump.txt", "w")
      if f then
        f:write("ws=" .. tostring(key) .. "\ntree=" .. tree_ser(st.tree) .. "\n")
        for _, t in ipairs(ctx.targets) do
          local w = t.window
          f:write("target " .. tostring(w and w.address) .. " wref=" .. tostring(w ~= nil) .. "\n")
        end
        for a, r in pairs(st.rects or {}) do
          f:write("rect " .. a .. " " .. tostring(r.x) .. "," .. tostring(r.y)
            .. " " .. tostring(r.w) .. "x" .. tostring(r.h) .. "\n")
        end
        f:close()
      end
    else
      st.geom = {}
      if verb == "resize" or verb == "resizepixel" or verb == "grabsplit" or verb == "dragresize" then
        st.sizes = {}
      end

      if verb == "dropat" then
        -- Mouse drag drop: "dropat addr x y". Re-insert addr on the side
        -- of the leaf compartment under the cursor — dwindle's drop split.
        -- Self-addressed like sizes/geom: the dragged window need not be
        -- the focused one.
        local da, x, y = rest:match("(0x%x+)%s+(%-?%d+)%s+(%-?%d+)")
        x, y = tonumber(x), tonumber(y)
        if da and x then tree_drop_at(st, da, x, y) end
        save_state()
        return true
      end

      local a = active_window_address()
      local inTree = a and tree_find(st.tree, a)
      -- Silent no-ops keep compositor error notifications away for verbs
      -- that cannot apply (unfocused ghosts, floating focus).
      if not inTree then
        if verb == "preselect" then
          local d = rest:match("(%a+)")
          if d == "h" or d == "v" then st.preselect = d end
        end
        save_state()
        return true
      end

      -- Verbs that carry their own window address (mouse binds drag on the
      -- pressed window, which is not necessarily the focused one).
      local ra = rest:match("(0x%x+)")
      local ta = ra or a
      local tInTree = ra and tree_find(st.tree, ta) or inTree

      if verb == "grabsplit" and tInTree then
        -- Mouse-resize start: snapshot the nearest ancestor split on each
        -- axis so dragresize applies absolute deltas from drag origin.
        tree_grab(st, tInTree.chain, ta)
      elseif verb == "dragresize" and tInTree then
        local dx, dy = rest:match("0x%x+%s+(%-?%d+)%s+(%-?%d+)")
        if not dx then dx, dy = rest:match("(%-?%d+)%s+(%-?%d+)") end
        tree_drag_apply(st.dragbase or {}, tonumber(dx) or 0, tonumber(dy) or 0)
      elseif verb == "pseudo" and tInTree then
        -- Pseudo box: the leaf renders at a fixed client size centered in
        -- its compartment, like dwindle's pseudo tile.
        if st.pseudo[ta] then
          st.pseudo[ta] = nil
        else
          local r = st.rects[ta] or {}
          st.pseudo[ta] = { w = math.max(collapse_floor(), math.floor((r.w or 0) * 0.6)), h = math.max(collapse_floor(), math.floor((r.h or 0) * 0.6)) }
        end
      elseif verb == "togglesplit" or verb == "togglestack" then
        -- Flip the focused leaf's parent split; alias togglestack so the
        -- stock SUPER+J key behaves like dwindle's togglesplit.
        local p = inTree.chain[#inTree.chain]
        if p then p.dir = (p.dir == "auto" or p.dir == "h") and "v" or "h" end
      elseif verb == "move" or verb == "swap" then
        local dir = rest:match("(%a+)")
        if dir == "l" or dir == "r" or dir == "u" or dir == "d" then
          tree_swap_neighbor(st, a, dir)
        end
      elseif verb == "movetoroot" then
        -- Promote: the leaf becomes a direct child of a fresh root split.
        tree_remove(st, a)
        local dir = st.tree and st.tree.box and (st.tree.box.w >= st.tree.box.h and "h" or "v") or "h"
        st.tree = tnode(dir, st.tree, tleaf(a), 0.5)
      elseif verb == "resize" then
        local dir, px = rest:match("(%a+)%s*(%-?%d*)")
        -- Grow focused by px on the chosen axis; px<0 gives it back.
        tree_axis_grow(inTree, a,
          (dir == "l" or dir == "r") and "h" or "v", tonumber(px) or 0)
      elseif verb == "resizepixel" then
        -- resizewindowpixel semantics: negative x widens (extends left),
        -- positive y tallens (extends down). Optional leading address.
        local dx, dy = rest:match("(%-?%d+)%s+(%-?%d+)%s*$")
        if tInTree then
          tree_axis_grow(tInTree, ta, "h", -(tonumber(dx) or 0))
          tree_axis_grow(tInTree, ta, "v", tonumber(dy) or 0)
        end
      elseif verb == "preselect" then
        local d = rest:match("(%a+)")
        if d == "h" or d == "v" then st.preselect = d end
      else
        -- stack/unstack/preselect etc. have no tree analog (or are already
        -- handled): accept silently like the flat layouts do.
      end
    end

    save_state()
    return true
  end,
}
-- Registered as a dispatch target only — the "columns" provider routes to
-- it when a workspace's mode is "mix". Registering "tree" would bind a
-- second provider instance with its own state on the workspace.
ENGINES.tree = tree_spec

-- A config reload re-applies file-defined animations and drops the runtime
-- windowsMove leaf — let the next recalculate re-write it.
local register_management_binds
-- Surface-refresh handshake. hyprctl reload thrashes every window through
-- rapid reconfigures (layout unload -> fallback layout -> reload -> reclaim)
-- and some clients end up with surfaces that never paint again: wallpaper
-- shows inside their compartments while hyprctl reports correct positions —
-- the user reads it as "gaps in the tiling". Identical-rect re-placement is
-- a compositor no-op (deduped), so nothing ever unsticks them — observed
-- live: one devin window invisible while its sibling painted fine, healed
-- only when a float toggle forced genuinely different configures. The fix:
-- shortly after load/reload, render every window inflated 16px for ~1.2s
-- then render correct sizes — two forced size renegotiations per window,
-- delivered through the layout's own place path (external resizes of tiled
-- windows are rejected outright; the layout owns tiled window sizes).
function surface_refresh()
  -- Resize-only renegotiation does NOT unstick dead surfaces — verified
  -- live: the inflate/restore cycle reached clients (sizes measurably
  -- inflated and restored) yet a stuck virt-manager window kept painting
  -- wallpaper; only a FLOAT TOGGLE revived it (floated it painted,
  -- re-tiled it kept painting). The float transition is the only proven
  -- unstick, so the refresh cycles every tiled window float-on/float-off.
  -- External resizes of tiled windows are rejected outright anyway (the
  -- compositor treats tiled sizes as layout-owned — never lands a frame).
  -- Cost: the tree re-inserts each window, so arrangements can shuffle;
  -- focus is restored afterwards. Cheap enough for a once-per-reload pass.
  if fn_surface_refreshing then return end
  fn_surface_refreshing = true
  pcall(function()
    local f = io.open("/tmp/focus-now-render-debug.log", "a")
    if f then f:write(os.date("%H:%M:%S") .. " SURFACE-REFRESH start\n") f:close() end
  end)
  local saved_active
  pcall(function()
    local a = hl.get_active_window()
    if a and a.address then saved_active = tostring(a.address) end
  end)
  local addrs = {}
  for _, w in ipairs(hl.get_windows() or {}) do
    pcall(function()
      if w.address and not w.floating and (w.fullscreen or 0) == 0 and w.workspace then
        table.insert(addrs, tostring(w.address))
      end
    end)
  end
  pcall(function()
    local f = io.open("/tmp/focus-now-render-debug.log", "a")
    if f then f:write(os.date("%H:%M:%S") .. " SURFACE-REFRESH addrs=" .. #addrs .. "\n") f:close() end
  end)
  local i = 0
  local function cycle()
    i = i + 1
    if i > #addrs then
      fn_surface_refreshing = false
      if saved_active then
        pcall(function()
          hl.dispatch(hl.dsp.focus({ window = "address:" .. saved_active }))
        end)
      end
      return
    end
    local a = addrs[i]
    pcall(function()
      hl.dispatch(hl.dsp.window.float({ window = "address:" .. a, action = "on" }))
    end)
    hl.timer(function()
      pcall(function()
        hl.dispatch(hl.dsp.window.float({ window = "address:" .. a, action = "off" }))
      end)
      hl.timer(cycle, { timeout = 60, type = "oneshot" })
    end, { timeout = 350, type = "oneshot" })
  end
  cycle()
end

-- Let the layout settle after a reload before measuring sizes, or the
-- restore pass writes pre-reload geometry over the correct resting rects.
function schedule_surface_refresh()
  hl.timer(function()
    pcall(surface_refresh)
  end, { timeout = 1500, type = "oneshot" })
end
schedule_surface_refresh()

hl.on("config.reloaded", fn_protect("config.reloaded", function()
  anim_speed_written = 0
  -- hyprctl reload drops every lua bind, and this module stays in
  -- package.loaded so its top level never re-runs. Re-register the
  -- window-management binds after the stock ones land.
  hl.timer(function()
    if register_management_binds then register_management_binds() end
    -- Rules registered by lua are dropped with the rest of the config; the
    -- module top level doesn't re-run (package.loaded), so re-arm here.
    config_cache = column_opts()
    register_pop_rule()
    emit_layout_claims()
    schedule_surface_refresh()
  end, { timeout = 100, type = "oneshot" })
end))

-- ---------- standard key translation ----------
-- Only while the plugin is enabled.
-- The compositor's window.swap and window.resize dispatches never reach a lua
-- layout's layout_msg, so stock Omarchy bindings do nothing (or only half the
-- job, for member swaps) on flat workspaces. Rebind the window-management keys
-- so they emit layoutmsg verbs on lua:columns/lua:rows and behave exactly as
-- before everywhere else. This block runs on every config load, so the binds
-- survive hyprctl reload.

local function flat_layout_active()
  local ok, ws = pcall(hl.get_active_workspace)
  if not (ok and ws) then return false end
  local engine = desired_engine(ws.name)
  if engine then return engine ~= "tree" end
  local layout = ws.tiled_layout or ""
  return layout == "lua:columns" or layout == "lua:rows" or layout == "lua:tree"
end

-- Defined before register_management_binds so its closures see it. The
-- bound provider is always "columns"; the engine comes from the mode.
local function tree_layout_active()
  local ok, ws = pcall(hl.get_active_workspace)
  return ok and ws and desired_engine(ws.name) == "tree"
end

-- Swap keys are rebound (not added): compositor swap already reorders stack
-- members on flat layouts, so leaving the stock bind would double-move.
register_management_binds = function()
  for _, cycle in ipairs({ { key = "SUPER + L", back = false }, { key = "SUPER + ALT + L", back = true } }) do
    local back = cycle.back
    -- pcall like every other bind below: an unbind failure (key unbound on
    -- a fresh state) must not abort the whole management-bind block.
    pcall(hl.unbind, cycle.key)
    pcall(hl.bind, cycle.key, function()
      if not opts_enabled then
        hl.exec_cmd("omarchy-hyprland-workspace-layout-toggle" .. (back and " back" or ""))
        return
      end
      local ws = hl.get_active_workspace()
      if not ws or not ws.id or ws.id < 1 then return end
      local script = 'current=$(omarchy-hyprland-workspace-layout-current ' .. tostring(ws.id) .. '); '
        .. 'case "$current" in lua:*) current=dwindle;; esac; '
        .. (back
          and 'case "$current" in dwindle) next=floating;; floating) next=scrolling;; *) next=dwindle;; esac; '
          or 'case "$current" in dwindle) next=scrolling;; scrolling) next=floating;; *) next=dwindle;; esac; ')
        .. 'qs -p /usr/share/omarchy/shell ipc call focus-now workspaceBase ' .. tostring(ws.id) .. ' "$next"'
      hl.exec_cmd(script)
    end, { description = back and "Cycle workspace layout back" or "Cycle workspace layout" })
  end
  for _, dir in ipairs(opts_enabled and { "l", "r", "u", "d" } or {}) do
    local keys = "SUPER + SHIFT + " .. ({ l = "LEFT", r = "RIGHT", u = "UP", d = "DOWN" })[dir]
    pcall(hl.unbind, keys)
    pcall(hl.bind, keys, function()
      pcall(function()
        if flat_layout_active() then
          hl.dispatch(hl.dsp.layout("move " .. dir))
        else
          hl.dispatch(hl.dsp.window.swap({ direction = dir }))
          -- window.swap emits no socket2 event, so the expansion service never
          -- learns the tree changed. Re-focusing the (still focused) window
          -- emits activewindowv2 and triggers the re-apply.
          local active = hl.get_active_window()
          if active and active.address then
            hl.dispatch(hl.dsp.focus({ window = "address:" .. active.address }))
          end
        end
      end)
    end, { description = "Swap window " .. dir })
  end

  -- Resize keys are added alongside the stock binds: window.resize is a no-op
  -- on flat layouts, so nothing doubles, and any user customization keeps its
  -- own key. On flat layouts the "l"/"u" verb directions map onto the x/y axes
  -- under both providers.
  local function flat_resize(px, axis)
    -- Unbind first: hl.bind stacks handlers, so a config.reloaded
    -- re-register would otherwise fire the resize once per past reload.
    pcall(hl.unbind, "SUPER + " .. px.mod .. "code:" .. px.code)
    pcall(hl.bind, "SUPER + " .. px.mod .. "code:" .. px.code, function()
      pcall(function()
        if flat_layout_active() then
          hl.dispatch(hl.dsp.layout("resize " .. axis .. " " .. tostring(px.delta)))
        end
      end)
    end, { description = px.desc })
  end

  for _, tier in ipairs(opts_enabled and { { mod = "", mag = 100 }, { mod = "ALT + ", mag = 25 }, { mod = "CTRL + ", mag = 300 } } or {}) do
    local m = tier.mag
    flat_resize({ mod = tier.mod, code = 20, delta = m,  desc = "Expand window left" }, "l")
    flat_resize({ mod = tier.mod, code = 21, delta = -m, desc = "Shrink window left" }, "l")
    flat_resize({ mod = "SHIFT + " .. tier.mod, code = 20, delta = -m, desc = "Shrink window up" }, "u")
    flat_resize({ mod = "SHIFT + " .. tier.mod, code = 21, delta = m,  desc = "Expand window down" }, "u")
  end

  -- SUPER+J parity: the stock rebind dispatches togglesplit only for
  -- dwindle and the flat lua layouts, silently returning on lua:tree. The
  -- tree has real splits, so own the bind here (this module loads after
  -- bindings.lua and re-registers on reload) with the same guards as the
  -- stock rebind for every other layout.
  pcall(hl.unbind, "SUPER + J")
  pcall(hl.bind, "SUPER + J", function()
    pcall(function()
      local window = hl.get_active_window()
      if not window then return end
      if (window.fullscreen or 0) ~= 0 then return end
      local workspace = window.workspace
      if not workspace then return end
      local layout = workspace.tiled_layout
      if layout == "lua:columns" or layout == "lua:rows" or layout == "lua:tree" then
        -- Flat layouts alias togglesplit to togglestack; lua:tree has a
        -- real split and flips the focused leaf's parent.
        hl.dispatch(hl.dsp.layout("togglesplit"))
        return
      end
      if layout ~= "dwindle" then return end
      local siblings = 0
      for _, candidate in ipairs(hl.get_workspace_windows(tostring(workspace.id)) or {}) do
        if not candidate.floating and (candidate.fullscreen or 0) == 0 then
          siblings = siblings + 1
        end
      end
      if siblings < 2 then return end
      hl.dispatch(hl.dsp.layout("togglesplit"))
    end)
  end, { description = "Toggle window split" })

  -- SUPER+mouse:272/273 need no custom binds: the stock "Move window" /
  -- "Resize window" handlers dispatch window.drag()/window.resize()
  -- through lua, where the dsp wrapper passes the no-arg interactive
  -- forms straight to the compositor. The tree's pointer engine (inside
  -- recalculate) then sees the interaction: movedTarget re-appends the
  -- dragged target — the drop signal — and every resizeTarget produces a
  -- recalc burst that applies cursor deltas to the grabbed ancestor
  -- splits. resize_on_border edge-drags travel the same resizeTarget
  -- path, so they are covered by the identical mechanism.

end

-- ---------- dispatch wrapper: parity for every caller ----------
-- The compositor's window.swap / window.move / window.resize /
-- window.pseudo dispatchers never reach a lua layout (they hit internal
-- C++ algorithm methods that only reorder the target list). Wrap the dsp
-- factories so that while the active workspace runs lua:tree they return
-- the equivalent layoutmsg dispatcher instead — transparent to every
-- caller: stock binds, user rebinds, scripts, other lua modules. On any
-- other layout the original dispatcher is produced unchanged.
local function tree_layout_active()
  local ok, ws = pcall(hl.get_active_workspace)
  return ok and ws and desired_engine(ws.name) == "tree"
end

-- args.window arrives as a selector string ("address:0x…"), never the
-- window object — resolve it so the float/workspace checks see the real
-- target rather than the focused window's defaults.
local function resolve_target_window(w)
  if w == nil or w == "active" then
    local ok, a = pcall(hl.get_active_window)
    return ok and a or nil
  end
  if type(w) == "table" then return w end
  -- Selectors arrive both as "address:0x…" and bare "0x…" (the omarchy
  -- pop script passes the latter) — an unresolved selector must not fall
  -- through to the active-workspace guess, it hijacks every resize.
  local s = tostring(w)
  local addr = s:match("address:(%S+)") or (s:match("^0x%x+$") and s)
  if not addr then return nil end
  for _, win in ipairs(hl.get_windows() or {}) do
    if win.address == addr then return win end
  end
  return nil
end

-- The wrap only applies when the TARGET sits on a lua:tree workspace as a
-- tiled leaf: floating targets (popped-out windows, omarchy floating-mode
-- arranges) and targets on other layouts keep the real dispatcher.
local function target_on_tree(w)
  local win = resolve_target_window(w)
  if not win then return tree_layout_active() end
  if win.floating then return false end
  local ws_name = win.workspace and (win.workspace.name or win.workspace.id)
  return ws_name ~= nil and desired_engine(tostring(ws_name)) == "tree"
end

local function wrap_window_dsp(name, to_msg)
  local orig = hl.dsp.window[name]
  if not orig or hl.dsp.window["__tree_wrapped_" .. name] then return end
  hl.dsp.window["__tree_wrapped_" .. name] = orig
  hl.dsp.window[name] = function(args)
    if target_on_tree(args and args.window) then
      local msg = to_msg(args)
      if msg then return hl.dsp.layout(msg) end
    end
    return orig(args)
  end
end

-- swapwindow/movewindow <dir> = move to the geometric neighbor's slot.
wrap_window_dsp("swap", function(args)
  local d = args and args.direction
  if d == "l" or d == "r" or d == "u" or d == "d" then return "move " .. d end
end)
wrap_window_dsp("move", function(args)
  -- Only the directional form maps to the tree; workspace/group moves
  -- must keep the real dispatcher.
  if args and args.workspace == nil and args.direction then
    local d = tostring(args.direction)
    if d == "l" or d == "r" or d == "u" or d == "d" then return "move " .. d end
  end
end)

-- resizewindowpixel {x, y} = grow/shrink by pixel delta on each axis.
-- The no-arg interactive form (SUPER+mouse:273 "Resize window") passes
-- through untouched: the compositor runs the real resize session and the
-- pointer engine inside recalculate applies each resizeTarget's cursor
-- delta to the grabbed ancestor splits.
wrap_window_dsp("resize", function(args)
  -- Only relative resizes map to a delta verb — an absolute x/y is a
  -- target size, and misreading it as a delta silently delivers nothing.
  if args and args.relative ~= false and (args.x or args.y) then
    return "resizepixel " .. tostring(args.x or 0) .. " " .. tostring(args.y or 0)
  end
end)

-- pseudo = the tree's fixed-size centered box.
wrap_window_dsp("pseudo", function() return "pseudo" end)
register_management_binds()

-- Minimize watchdog: windows must not land on special:minimized on their
-- own. The only valid path is omarchy-hyprland-window-minimize (SUPER + M /
-- the hyprbars button), which tags the window with omarchy-minimized-from-N
-- before moving it. Any other move there — a client's own xdg minimize
-- request, a stray dispatch — gets bounced back to the workspace it left.
-- Exception: while hyprdrive is loaded its dock owns the stash — it adopts
-- every landing there (its own minimize flight AND stray client moves) and
-- keeps them restorable from the dock, so bouncing just corrupts a
-- mid-flight minimize (transparent window on top of the layout).
local function hyprdrive_loaded()
  for _, plugin in ipairs(hl.get_loaded_plugins and hl.get_loaded_plugins() or {}) do
    if plugin.name == "hyprdrive" then return true end
  end
  return false
end

local fn_last_ws = {}
local fn_opened_at = {}
fn_opened_at_early = fn_opened_at
local fn_open_burst = {}
-- Addresses floated by the tiny-dialog open path, stamped at float time.
-- The reversal scan drops them on close, after 10s (the float is then
-- accepted state — the user may have interacted with it deliberately),
-- or when the window outgrows the tiny bounds — proof it was never a
-- fixed dialog, so it untags and re-tiles.
fn_tiny_dialogs = fn_tiny_dialogs or {}

-- Hyprland window-rule matches are regexes; Lua patterns are not. The small
-- matcher below covers the regex subset Omarchy rules use (anchors, classes,
-- groups, alternation, and ordinary quantifiers) so explicit float rules can
-- be recognized without asking the compositor to rewrite rules for every open.
-- It is a boolean matcher only, bounded because window titles are untrusted.
local regex_compile_cache = {}

local function regex_class_unit(kind, c)
  if not c or c == "" then return false end
  if kind == "d" then return c:match("%d") ~= nil end
  if kind == "D" then return c:match("%d") == nil end
  if kind == "s" then return c:match("%s") ~= nil end
  if kind == "S" then return c:match("%s") == nil end
  if kind == "w" then return c:match("[%w_]") ~= nil end
  if kind == "W" then return c:match("[%w_]") == nil end
  return false
end

local function regex_parse(pattern)
  local pos = 1
  local len = #pattern

  local function peek()
    if pos > len then return nil end
    return pattern:sub(pos, pos)
  end

  local parse_alt

  local function parse_escape()
    local c = peek()
    if not c then error("trailing escape") end
    pos = pos + 1
    if c == "d" or c == "D" or c == "s" or c == "S" or c == "w" or c == "W" then
      return { type = "classunit", kind = c }
    end
    if c == "n" then return { type = "char", c = "\n" } end
    if c == "r" then return { type = "char", c = "\r" } end
    if c == "t" then return { type = "char", c = "\t" } end
    return { type = "char", c = c }
  end

  local function parse_class()
    pos = pos + 1 -- [
    local neg = false
    if peek() == "^" then
      neg = true
      pos = pos + 1
    end
    local items = {}
    local first = true
    while pos <= len do
      if peek() == "]" and not first then
        pos = pos + 1
        return { type = "class", neg = neg, items = items }
      end
      first = false
      local item
      if peek() == "\\" then
        pos = pos + 1
        item = parse_escape()
      else
        item = { type = "char", c = peek() }
        pos = pos + 1
      end

      -- A range is only a range when '-' is followed by a real end character.
      if item.type == "char" and peek() == "-" and pos + 1 <= len and pattern:sub(pos + 1, pos + 1) ~= "]" then
        pos = pos + 1
        local endc
        if peek() == "\\" then
          pos = pos + 1
          local escaped = parse_escape()
          endc = escaped.type == "char" and escaped.c or nil
        else
          endc = peek()
          pos = pos + 1
        end
        if endc then item = { type = "range", a = item.c, b = endc } end
      end
      items[#items + 1] = item
    end
    error("unterminated character class")
  end

  local function parse_atom()
    local c = peek()
    if not c then error("missing atom") end
    if c == "^" then
      pos = pos + 1
      return { type = "anchor_start" }
    end
    if c == "$" then
      pos = pos + 1
      return { type = "anchor_end" }
    end
    if c == "." then
      pos = pos + 1
      return { type = "any" }
    end
    if c == "(" then
      pos = pos + 1
      if peek() == "?" and pattern:sub(pos + 1, pos + 1) == ":" then
        pos = pos + 2
      end
      local node = parse_alt(")")
      if peek() ~= ")" then error("unterminated group") end
      pos = pos + 1
      return { type = "group", node = node }
    end
    if c == "[" then
      return parse_class()
    end
    if c == "\\" then
      pos = pos + 1
      return parse_escape()
    end
    if c == ")" then error("unmatched close parenthesis") end
    pos = pos + 1
    return { type = "char", c = c }
  end

  local function parse_quantifier()
    local c = peek()
    local minv, maxv
    if c == "*" then
      minv, maxv = 0, math.huge
      pos = pos + 1
    elseif c == "+" then
      minv, maxv = 1, math.huge
      pos = pos + 1
    elseif c == "?" then
      minv, maxv = 0, 1
      pos = pos + 1
    elseif c == "{" then
      local save = pos
      local body = pattern:match("^%b{}", pos)
      if body then
        local a, b = body:match("^%{(%d+),(%d*)%}$")
        local only = body:match("^%{(%d+)%}$")
        if a then
          minv = tonumber(a)
          maxv = b == "" and math.huge or tonumber(b)
          pos = pos + #body
        elseif only then
          minv, maxv = tonumber(only), tonumber(only)
          pos = pos + #body
        end
      end
      if not minv then pos = save end
    end
    if not minv then return nil end
    -- Lazy quantifiers have the same boolean result here; consume the marker.
    if peek() == "?" then pos = pos + 1 end
    return minv, maxv
  end

  local function parse_seq(stop)
    local items = {}
    while pos <= len do
      local c = peek()
      if c == "|" or (stop and c == stop) then break end
      local atom = parse_atom()
      local minv, maxv = parse_quantifier()
      if minv then atom = { type = "repeat", node = atom, min = minv, max = maxv } end
      items[#items + 1] = atom
    end
    return { type = "seq", items = items }
  end

  parse_alt = function(stop)
    local alts = {}
    while true do
      alts[#alts + 1] = parse_seq(stop)
      if peek() == "|" then pos = pos + 1 else break end
    end
    return { type = "alt", alts = alts }
  end

  local ok, ast = pcall(function()
    local node = parse_alt(nil)
    if pos <= len then error("trailing regex input") end
    return node
  end)
  if not ok then return nil end
  return ast
end

local regex_match_seq

local function regex_class_match(atom, c)
  if not c or c == "" then return false end
  local found = false
  for _, item in ipairs(atom.items or {}) do
    if item.type == "char" and c == item.c then
      found = true
      break
    elseif item.type == "range" and c >= item.a and c <= item.b then
      found = true
      break
    elseif item.type == "classunit" and regex_class_unit(item.kind, c) then
      found = true
      break
    end
  end
  if atom.neg then return not found end
  return found
end

local function regex_match_repeat(atom, s, pos, cont, state, count)
  state.steps = state.steps + 1
  if state.steps > state.limit then return false end
  count = count or 0

  if count < atom.max then
    local more = regex_match_seq({ atom.node }, 1, s, pos, function(nextpos)
      if nextpos == pos then return false end
      return regex_match_repeat(atom, s, nextpos, cont, state, count + 1)
    end, state)
    if more then return true end
  end

  if count >= atom.min then return cont(pos) end
  return false
end

local function regex_match_atom(atom, s, pos, cont, state)
  state.steps = state.steps + 1
  if state.steps > state.limit then return false end

  if atom.type == "char" then
    local c = s:sub(pos + 1, pos + 1)
    return c == atom.c and cont(pos + 1)
  end
  if atom.type == "any" then
    return pos < #s and cont(pos + 1)
  end
  if atom.type == "classunit" then
    return regex_class_unit(atom.kind, s:sub(pos + 1, pos + 1)) and cont(pos + 1)
  end
  if atom.type == "class" then
    return regex_class_match(atom, s:sub(pos + 1, pos + 1)) and cont(pos + 1)
  end
  if atom.type == "anchor_start" then
    return pos == 0 and cont(pos)
  end
  if atom.type == "anchor_end" then
    return pos == #s and cont(pos)
  end
  if atom.type == "group" then
    for _, seq in ipairs(atom.node.alts or {}) do
      if regex_match_seq(seq.items, 1, s, pos, cont, state) then return true end
    end
    return false
  end
  if atom.type == "repeat" then
    return regex_match_repeat(atom, s, pos, cont, state, 0)
  end
  return false
end

regex_match_seq = function(items, index, s, pos, cont, state)
  state.steps = state.steps + 1
  if state.steps > state.limit then return false end
  if index > #items then return cont(pos) end
  return regex_match_atom(items[index], s, pos, function(nextpos)
    return regex_match_seq(items, index + 1, s, nextpos, cont, state)
  end, state)
end

local function regex_match(pattern, text)
  if type(pattern) ~= "string" or type(text) ~= "string" or pattern == "" then return false end
  -- Rules in floating_apps are positive. A negative matcher is a workspace-mode
  -- implementation detail, not evidence that the app floats on its own account.
  if pattern:sub(1, 9) == "negative:" then return false end
  if #text > 512 then text = text:sub(1, 512) end
  local ast = regex_compile_cache[pattern]
  if ast == nil then
    ast = regex_parse(pattern) or false
    regex_compile_cache[pattern] = ast
  end
  if not ast then return false end
  local state = { steps = 0, limit = 20000 }
  for start = 0, #text do
    if regex_match_seq({ { type = "group", node = ast } }, 1, text, start, function() return true end, state) then
      return true
    end
  end
  return false
end

local function regex_list_match(patterns, text)
  if type(text) ~= "string" or text == "" then return false end
  for _, pattern in ipairs(patterns or {}) do
    if regex_match(pattern, text) then return true end
  end
  return false
end

-- Error capture: lua runtime errors flash in the compositor overlay and
-- vanish without a trace — nothing logs them anywhere. Wrap every event
-- handler and timer callback so the next failure lands here with its
-- traceback instead of disappearing. /tmp is session-scoped, which is
-- correct: the log is always about the current compositor run.
local function fn_log_error(context, err)
  pcall(function()
    local f = io.open("/tmp/focus-now-errors.log", "a")
    if not f then return end
    f:write(os.date("%H:%M:%S") .. " [" .. tostring(context) .. "] " .. tostring(err) .. "\n")
    f:write(debug.traceback("  ", 2) .. "\n")
    f:close()
  end)
end

local function fn_protect(context, fn)
  return function(...)
    local args = { ... }
    xpcall(function() return fn(table.unpack(args)) end,
      function(e) fn_log_error(context, e) return e end)
  end
end

local function window_rule_tag(window, wanted)
  for _, tag in ipairs(window.tags or {}) do
    if tag == wanted or tag == wanted .. "*" then return true end
  end
  return false
end

-- Whether Omarchy explicitly floats this window: a direct float rule captured
-- by o.window, a tag that a float-only rule floats, or a rule that applies
-- such a tag. These windows are user configuration, not popup-like clients.
local function window_floats_on_own(window)
  if not window then return false end
  local oo = rawget(_G, "o")
  local floating = type(oo) == "table" and oo.floating_apps or nil
  if type(floating) ~= "table" then return false end

  local class = tostring(window.class or window.initial_class or "")
  local initial_class = tostring(window.initial_class or "")
  local title = tostring(window.title or window.initial_title or "")
  local initial_title = tostring(window.initial_title or "")

  if regex_list_match(floating.class, class) or regex_list_match(floating.class, initial_class)
    or regex_list_match(floating.title, title) or regex_list_match(floating.title, initial_title) then
    return true
  end

  for tag in pairs(floating.tags or {}) do
    if window_rule_tag(window, tag) then return true end
    for _, tagged in ipairs((floating.tagged or {})[tag] or {}) do
      local value = tagged.key == "title" and (title ~= "" and title or initial_title)
        or (class ~= "" and class or initial_class)
      if regex_match(tagged.pattern, value) then return true end
    end
  end

  return false
end

-- Popup-on-open: when the toggle is off, clients that merely open floating
-- on their own get tiled — a floating window hovers over everything and reads
-- as a confusing popup. Explicit Omarchy float rules are user configuration
-- and always win. Also skip windows the user popped out (+pop / mid-restore),
-- floating-mode workspace members, and anything on a special workspace.
local function popup_skip(window)
  if not window or not window.floating then return true end
  local ws = window.workspace
  if ws and ws.name and ws.name:match("^special:") then return true end
  if window_floats_on_own(window) then return true end
  if window_rule_tag(window, "omarchy-floating-workspace") or window_rule_tag(window, "pop")
    or window_rule_tag(window, "popup") then return true end
  for _, tag in ipairs(window.tags or {}) do
    if tostring(tag):match("^focus%-now%-dialog") then return true end
  end
  return false
end

local function unfloat_popup(address)
  local window = hl.get_window("address:" .. tostring(address))
  if not window or not window.floating then return end
  -- Steam's secondary windows are exempt: Omarchy deliberately floats the
  -- whole steam class and re-tiles ONLY the exact-title "Steam" main
  -- window, because the fixed-size CEF dialogs cannot live in a tiling —
  -- their transients die under the rearrangement churn (the Special Offers
  -- popup tiled, never held focus for a second, and Steam withdrew the
  -- window outright — gone from the dock, not just hidden). Mirror
  -- Omarchy's split exactly: secondary windows keep their float, the main
  -- client tiles.
  if (window.class or "") == "steam" and (window.title or "") ~= "Steam" then return end
  -- A small float is a transient dialog — password prompts, auth agents,
  -- pinentries. It can never be a meaningful tile participant (fixed small
  -- size, nothing to expand into), and tiling it means every expansion
  -- reflow physically shoves it around while hover focus yanks focus back
  -- and forth. Big floats (portals, Steam) are the ones the unfloating is
  -- for; small ones keep their float regardless of the toggle.
  local size = window.size
  if size and (size.x or 0) > 0 and (size.y or 0) > 0 and math.min(size.x, size.y) < 350 then return end
  local restore = rawget(_G, "focus_now_pop_restore")
  if restore and restore[address] then return end
  local ws = window.workspace
  if ws and ws.name and ws.name:match("^special:") then return end
  if window_floats_on_own(window) then return end
  if window_rule_tag(window, "omarchy-floating-workspace") or window_rule_tag(window, "pop")
    or window_rule_tag(window, "floating-window") then return end
  local has_popup = window_rule_tag(window, "popup")
  for _, tag in ipairs(window.tags or {}) do
    if tostring(tag):match("^focus%-now%-dialog") then return end
  end
  if has_popup then
    hl.dispatch(hl.dsp.window.tag({ window = "address:" .. tostring(address), tag = "-popup" }))
  end
  hl.dispatch(hl.dsp.window.float({ window = "address:" .. tostring(address), action = "off" }))
end

-- With popups-on-open enabled, a floating-on-open window keeps its float and
-- gets tagged +popup so the border rule marks it the way Super+O pops are.
local function tag_popup(address)
  local window = hl.get_window("address:" .. tostring(address))
  if popup_skip(window) then return end
  hl.dispatch(hl.dsp.window.tag({ window = "address:" .. tostring(address), tag = "+popup" }))
end

local function popup_unfloat_allowed()
  return opts_popup ~= nil and not opts_popup.on_open
end

local function popup_tag_allowed()
  return opts_popup ~= nil and opts_popup.on_open == true
end

-- Prune a closed or moved-away window from every workspace structure at
-- once. Destroy/move events are unambiguous — unlike the missing-member GC
-- they need no second reconcile pass, so a slot cannot linger reserving
-- its compartment on an idle workspace. That linger was visible as dead
-- space: ghost leaves kept their collapse minimums in the resting tree and
-- the focused window never grew into what they hoarded. The GC stays as
-- the safety net for paths with no event (compositor bookkeeping loss).
function prune_everywhere(addr)
  for _, st in pairs(S) do
    if st.cols then
      local newCols = {}
      for _, col in ipairs(st.cols) do
        local keep = {}
        for _, a in ipairs(col) do
          if a ~= addr then keep[#keep + 1] = a end
        end
        if #keep > 0 then newCols[#newCols + 1] = keep
        elseif st.colW then st.colW[col_anchor(col)] = nil end
      end
      st.cols = newCols
    end
    if st.tree and tree_find(st.tree, addr) then tree_remove(st, addr) end
    if st.h then st.h[addr] = nil end
    if st.geom then st.geom[addr] = nil end
    if st.sizes then st.sizes[addr] = nil end
    if st.pseudo then st.pseudo[addr] = nil end
    if st.missing then st.missing[addr] = nil end
    if st.new_leaf_at then st.new_leaf_at[addr] = nil end
  end
  -- Structural mutation — serialize. Without this the close/move prune is
  -- memory-only: the state file keeps the pre-close snapshot (renders do
  -- not serialize), so the next hyprctl reload resurrects the ghost leaf
  -- and it steals its collapse minimum again until the slow GC finds it.
  save_state()
end

-- window.destroy is unusable for pruning: its payload is an expired
-- HL.Window object whose every field access errors (verified live — the
-- address is already gone). window.close fires while the object is still
-- valid, window.kill covers force-kills. Both fire BEFORE the compositor
-- tears the window down, so the prune lands ahead of the destroy recalc.
-- closing_addrs guards the gap: until the destroy recalc runs, the window
-- is still in ctx.targets and the reconcile insert loops would re-add it.
-- A vetoed close (in-app confirm dialog) re-enters once the stamp ages out.
local function close_prune(window)
  if not (window and window.address) then return end
  local ok, addr = pcall(function() return window.address end)
  if not (ok and addr) then return end
  closing_addrs[addr] = os.time()
  leaf_min_overrides[addr] = nil
  leaf_compliant[addr] = nil
  fn_opened_at[addr] = nil
  prune_everywhere(addr)
end

hl.on("window.close", fn_protect("window.close", close_prune))
hl.on("window.kill", fn_protect("window.kill", close_prune))

-- Validate the deserialized state against reality at load. hyprctl reload
-- preserves addresses so live members survive; anything else — a ghost
-- serialized before the close-prune fix, or every entry after a full
-- compositor restart — is dropped here instead of stealing its collapse
-- minimum for the multi-pass GC's slow fuse. Runs once at module end,
-- after tree_remove/tree_leaves exist.
local function validate_loaded_state()
  local ok, wins = pcall(hl.get_windows)
  if not ok or type(wins) ~= "table" then return end
  local live = {}
  for _, w in ipairs(wins) do
    local a = w.address
    if a then live[a] = true end
  end
  local dirty = false
  for _, st in pairs(S) do
    if st.cols then
      local newCols = {}
      for _, col in ipairs(st.cols) do
        local keep = {}
        for _, a in ipairs(col) do
          if live[a] then keep[#keep + 1] = a else dirty = true end
        end
        if #keep > 0 then newCols[#newCols + 1] = keep end
      end
      st.cols = newCols
    end
    if st.tree then
      for _, a in ipairs(tree_leaves(st.tree)) do
        if not live[a] then tree_remove(st, a) dirty = true end
      end
    end
    if st.geom then for a in pairs(st.geom) do if not live[a] then st.geom[a] = nil end end end
    if st.h then for a in pairs(st.h) do if not live[a] then st.h[a] = nil end end end
    if st.pseudo then for a in pairs(st.pseudo) do if not live[a] then st.pseudo[a] = nil end end end
  end
  if dirty then save_state() end
end

pcall(validate_loaded_state)


hl.on("window.move_to_workspace", fn_protect("window.move_to_workspace", function(window)
  if window and window.address then prune_everywhere(window.address) end
end))

local function tiny_dialog_scan()
  local now = os.time()
  for a, stamped in pairs(fn_tiny_dialogs) do
    pcall(function()
      local w = hl.get_window("address:" .. tostring(a))
      if not w then fn_tiny_dialogs[a] = nil return end
      if now - stamped > 10 then fn_tiny_dialogs[a] = nil return end
      local s = w.size
      if s and math.min(s.x or 0, s.y or 0) >= 350 then
        local sel = "address:" .. tostring(a)
        hl.dispatch(hl.dsp.window.tag({ window = sel, tag = "-focus-now-dialog" }))
        hl.dispatch(hl.dsp.window.float({ window = sel, action = "off" }))
        fn_tiny_dialogs[a] = nil
      end
    end)
  end
  hl.timer(tiny_dialog_scan, { timeout = 1500, type = "oneshot" })
end
hl.timer(tiny_dialog_scan, { timeout = 1500, type = "oneshot" })

hl.on("window.open", fn_protect("window.open", function(window)
  if not (window and window.address) then return end
  local ws = window.workspace
  local wsname = ws and ws.name or nil
  fn_last_ws[window.address] = wsname
  fn_opened_at[window.address] = os.time()
  local address = window.address
  -- Tiny windows are dialogs — float them before the tree's squeeze churn
  -- can yank them out from under the cursor. BUT NOT AT THE OPEN EVENT:
  -- many clients (folio the type specimen) map small and resize to their
  -- real geometry within a frame or two — reading size at open tags
  -- full-size file managers as dialogs (the "everything opens with a
  -- yellow border" regression). The check runs once the window has had
  -- 250ms to settle, and fn_tiny_dialogs tracks the floats so a window
  -- that outgrows the tiny bounds within its first 10s reverts — it was
  -- never a dialog. No legitimate main window is still under 350px in
  -- either dimension after settling (devin's 388x125 "Can't Connect"
  -- dialog is the type specimen of the real kind).
  if wsname and not wsname:match("^special:") then
    hl.timer(function()
      local w = hl.get_window("address:" .. tostring(address))
      if not w then return end
      local s = w.size
      if s and (s.x or 0) > 0 and (s.y or 0) > 0
        and math.min(s.x or 0, s.y or 0) < 350 then
        local sel = "address:" .. tostring(address)
        pcall(function()
          hl.dispatch(hl.dsp.window.tag({ window = sel, tag = "+focus-now-dialog" }))
          hl.dispatch(hl.dsp.window.float({ window = sel, action = "on" }))
          hl.dispatch(hl.dsp.window.center({ window = sel }))
        end)
        fn_tiny_dialogs[address] = os.time()
      end
    end, { timeout = 250, type = "oneshot" })
  end
  -- Transient-loop breaker: apps that open modal-ish windows without a
  -- transient hint land them tiled, the layouts collapse them, and the app
  -- destroys and respawns them on focus loss — a map/unmap storm (~1 open
  -- per 150ms observed) that flips focus and reflows every window under
  -- the pointer. Two opens on one workspace inside ~2s is the signature —
  -- no healthy app maps windows that fast: float and tag every tracked
  -- opener so they sit outside the layout (popup_skip exempts
  -- focus-now-dialog). Respawned transients inherit the dead window's
  -- collapsed sliver size — bump only the small ones to a usable dialog
  -- floor; already-floating openers keep their own size. Clears after a
  -- quiet gap.
  if wsname and not wsname:match("^special:") then
    local now = os.time()
    local burst = fn_open_burst[wsname]
    if burst and now - burst.last <= 2 then
      burst.count = burst.count + 1
      table.insert(burst.addrs, address)
    else burst = { count = 1, addrs = { address } } end
    burst.last = now
    fn_open_burst[wsname] = burst
    -- The signature is a storm — many rapid opens (~1 per 150ms observed).
    -- Two opens in 2s is NOT a storm signature: ordinary apps open several
    -- windows at startup (Steam's main window + offers tripped this and
    -- every Steam window started floating — bad UX, and there was no
    -- clearing path so they stayed floating forever). Five opens inside
    -- the gap window still catches a storm in its first second while no
    -- legitimate startup reaches it. Size guard: a window 1000px+ wide or
    -- 700px+ tall is never a modal transient — never float it even when a
    -- real storm rages around it.
    if burst.count >= 5 then
      for _, a in ipairs(burst.addrs) do
        local sel = "address:" .. tostring(a)
        local w = hl.get_window(sel)
        if w then
          local s = w.size
          local big = s and ((s.x or 0) >= 1000 or (s.y or 0) >= 700)
          if not big then
            hl.dispatch(hl.dsp.window.tag({ window = sel, tag = "+focus-now-dialog" }))
            if not w.floating then
              hl.dispatch(hl.dsp.window.float({ window = sel, action = "on" }))
              if s and math.min(s.x or 0, s.y or 0) < 400 then
                hl.dispatch(hl.dsp.window.resize({
                  window = sel,
                  x = math.max(s.x or 0, 500), y = math.max(s.y or 0, 400),
                  relative = false,
                }))
                hl.dispatch(hl.dsp.window.center({ window = sel }))
              end
            end
          end
        end
      end
      return
    end
  end
  if popup_unfloat_allowed() then unfloat_popup(address)
  elseif popup_tag_allowed() then tag_popup(address) end
  -- Some float/tag rules land a beat after open; catch stragglers once.
  hl.timer(function()
    if popup_unfloat_allowed() then unfloat_popup(address)
    elseif popup_tag_allowed() then tag_popup(address) end
  end, { timeout = 150, type = "oneshot" })
end))

-- Floats can also arrive after open — a dialog-title rule tags
-- +floating-window, the title settles, the tag drops, and the float stays
-- (unmatching never reverts float). No float-change event exists, but any
-- rule/tag/dispatch change re-evaluates rules and window.update_rules
-- sweeps every client — each float lands alongside one of those sweeps.
-- The open-time grace keeps the retile to fresh windows so a deliberate
-- float minutes later still works; the defer lets pop_window_out's +pop
-- tag land before the window is judged.
hl.on("window.update_rules", fn_protect("window.update_rules", function(window)
  if not (window and window.address) then return end
  local address = window.address
  hl.timer(function()
    local opened = fn_opened_at[address]
    if not opened or os.time() - opened > 8 then return end
    if popup_unfloat_allowed() then unfloat_popup(address)
    elseif popup_tag_allowed() then tag_popup(address) end
  end, { timeout = 80, type = "oneshot" })
end))

-- A focused pop stays above every unfocused window: pop-out raises once
-- at pop time, but later renders and sibling focus raises can reorder it
-- underneath. Re-raise whenever focus lands on it.
hl.on("window.active", fn_protect("window.active", function(window)
  if not (window and window.address) then return end
  if window_rule_tag(window, "pop") then
    -- bring_to_top takes no selector: it acts on the active window, and
    -- this handler only fires for the window that just became active.
    -- Passing one raised on EVERY focus event of a tagged window —
    -- twice per event, since the broken constructor also left
    -- hl.dispatch without a valid dispatcher.
    hl.dispatch(hl.dsp.window.bring_to_top())
    return
  end
  -- Modal-ish treatment for tagged dialogs. A tiny floating dialog is a
  -- transient decision point, but hover focus makes it nearly unusable:
  -- the smallest pointer drift off its frame hands focus to whatever tile
  -- lies beneath and the dialog visually sinks behind an expanding window.
  -- While one exists on a workspace, focus must stay on it until dismissed:
  -- any focus move to a non-dialog window on the SAME workspace re-focuses
  -- the dialog. Other workspaces stay free (workspace switching still
  -- works), and focus moves between dialogs are allowed. The recursion
  -- guard is structural: the re-focus fires this handler with the dialog
  -- itself, which takes the raise branch and stops.
  if window_rule_tag(window, "focus-now-dialog") then
    hl.dispatch(hl.dsp.window.bring_to_top())
    return
  end
  local ws = window.workspace
  local wsname = ws and ws.name or nil
  if wsname then
    local ok, dialog = pcall(function()
      local found = nil
      for _, w in ipairs(hl.get_windows() or {}) do
        if w.address and window_rule_tag(w, "focus-now-dialog") and w.floating and w.mapped ~= false then
          local dws = w.workspace
          if dws and dws.name == wsname then found = w end
        end
      end
      return found
    end)
    if ok and dialog and dialog.address then
      hl.dispatch(hl.dsp.focus({ window = "address:" .. tostring(dialog.address) }))
    end
  end
end))

-- Retro pass on load: windows that floated before this module came up
-- (or slipped every event path) get tiled once. Pops, floating-workspace
-- members, and special workspaces are skipped inside unfloat_popup.
hl.timer(function()
  if not popup_unfloat_allowed() then return end
  for _, w in ipairs(hl.get_windows() or {}) do
    if w.address then unfloat_popup(w.address) end
  end
end, { timeout = 300, type = "oneshot" })
hl.on("window.move_to_workspace", fn_protect("window.move_to_workspace", function(window, workspace)
  if not window or not window.address then return end
  local previous = fn_last_ws[window.address]
  fn_last_ws[window.address] = workspace and workspace.name or
    (window.workspace and window.workspace.name)
  if not (workspace and workspace.name == "special:minimized") then return end
  local tagged = false
  for _, tag in ipairs(window.tags or {}) do
    if tostring(tag):match("^omarchy%-minimized%-from%-%d+$") then
      tagged = true
      break
    end
  end
  -- Floating windows on the stash still render — floating draws globally,
  -- so a floated window "minimized" to special:minimized keeps covering the
  -- screen and reads as unminimizable. Unfloat on landing so it actually
  -- hides; a dock restore brings it back as a tile citizen.
  if window.floating then
    hl.dispatch(hl.dsp.window.float({
      action = "off",
      window = "address:" .. tostring(window.address),
    }))
  end
  if tagged or hyprdrive_loaded() then return end
  hl.timer(function()
    local back = previous
    if not back or back == "" or back == "special:minimized" then
      local active = hl.get_active_workspace()
      back = active and tostring(active.id) or "1"
    end
    hl.dispatch(hl.dsp.window.move({
      workspace = back,
      window = "address:" .. tostring(window.address),
      follow = false,
    }))
  end, { timeout = 1, type = "oneshot" })
end))
