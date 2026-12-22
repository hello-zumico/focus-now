local failures = 0
local function check(value, message)
  if not value then
    failures = failures + 1
    print("FAIL: " .. message)
  end
end

local regex_cases = {
  { "^xtool studio\\.exe$", "xtool studio.exe", true },
  { "^xtool studio\\.exe$", "xtool studio.exe2", false },
  { "^steam_app_\\d+$", "steam_app_12345", true },
  { "^steam_app_\\d+$", "steam_app_x", false },
  { "(org\\.localsend\\.)?localsend(_app)?", "localsend", true },
  { "(org\\.localsend\\.)?localsend(_app)?", "org.localsend.localsend_app", true },
  { "^WebcamOverlay-(small|medium|large)$", "WebcamOverlay-medium", true },
  { "^WebcamOverlay-(small|medium|large)$", "WebcamOverlay-huge", false },
  { ".*[Rr]esolve.*", "DaVinci Resolve", true },
  { ".*[Rr]esolve.*", "something", false },
  { "^(Open.*Files?|Open [F|f]older.*|Save.*Files?|Save.*As|Save|All Files|.*wants to [open|save].*|[C|c]hoose.*)$", "Open File", true },
  { "^(Open.*Files?|Open [F|f]older.*|Save.*Files?|Save.*As|Save|All Files|.*wants to [open|save].*|[C|c]hoose.*)$", "Save As", true },
  { "^(Open.*Files?|Open [F|f]older.*|Save.*Files?|Save.*As|Save|All Files|.*wants to [open|save].*|[C|c]hoose.*)$", "random", false },
  { "^chrome-ping\\.omacom\\.io__.*$", "chrome-ping.omacom.io__x", true },
  { "^(com\\.mojang\\.minecraft|Minecraft\\*? \\d.*)$", "Minecraft* 1.20", true },
}

for _, case in ipairs(regex_cases) do
  check(regex_match(case[1], case[2]) == case[3], "regex " .. case[1] .. " against " .. case[2])
end

o = {
  floating_apps = {
    class = { "^xtool studio\\.exe$", "omacalc" },
    title = { "^Battle\\.net$" },
    tags = { ["floating-window"] = true },
    tagged = {
      ["floating-window"] = {
        { key = "class", pattern = "^(1[pP]assword)$" },
      },
    },
  },
}

local dispatches = {}
local current_window
hl = {
  get_window = function() return current_window end,
  dsp = {
    window = {
      float = function(args) return { kind = "float", args = args } end,
      tag = function(args) return { kind = "tag", args = args } end,
    },
  },
  dispatch = function(cmd) dispatches[#dispatches + 1] = cmd end,
}

local function floating_window(class, title, tags)
  return {
    floating = true,
    class = class,
    initial_class = class,
    title = title or class,
    initial_title = title or class,
    tags = tags or {},
    size = { x = 1200, y = 680 },
    workspace = { name = "1" },
  }
end

current_window = floating_window("xtool studio.exe", "xTool Studio")
unfloat_popup("0xabc")
check(#dispatches == 0, "explicit xTool float rule must not be tiled back")

current_window = floating_window("1Password", "1Password")
unfloat_popup("0xdef")
check(#dispatches == 0, "class ruled into floating-window must not be tiled back")

current_window = floating_window("ordinary-app", "ordinary-app", { "floating-window*" })
unfloat_popup("0xghi")
check(#dispatches == 0, "rule-applied floating-window tag must not be tiled back")

current_window = floating_window("ordinary-app", "ordinary-app")
unfloat_popup("0xjkl")
check(#dispatches == 1, "ordinary large floating client still tiles when popups are off")
check(dispatches[1] and dispatches[1].kind == "float" and dispatches[1].args.action == "off", "ordinary client receives float off")

if failures == 0 then print("float-rule regression checks ok") end
os.exit(failures == 0 and 0 or 1)
