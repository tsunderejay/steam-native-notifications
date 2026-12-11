local logger = require("logger")
local millennium = require("millennium")

local function on_load()
    logger:info("Loaded with Millennium version " .. millennium.version())
    millennium.ready()
end

local function on_unload()
    logger:info("Plugin unloaded")
end

-- Served-JS patch: Steam's NotificationStore.ProcessNotification is a
-- MobX bound action (read-only, non-configurable), so it cannot be wrapped
-- at runtime. Instead, inject a call to our frontend hook at the very start
-- of the method body as Steam's JS is served. The anchor ("Reduced UI") is a
-- string unique to this method in sp.js.
local function get_patches()
    return {
        {
            find = [[ProcessNotification\((\w+),(\w+),(\w+)\)\{[\s\S]{0,80}Reduced UI]],
            file = [[sp\.js]],
            transforms = {
                {
                    match = [[ProcessNotification\((\w+),(\w+),(\w+)\)\{]],
                    -- Hook returns true to suppress the in-client toast: clone
                    -- settings (the dt[...] settings objects are shared, never
                    -- mutate them) with showToast=false. Tray/feed and sound
                    -- handling in the original body are unaffected.
                    replace = [[ProcessNotification(\1,\2,\3){\1=(#{{self}}?.onProcessNotification?.(\1,\2,\3)===true?{...\1,showToast:!1}:\1);]],
                },
            },
        },
    }
end

return {
    on_load = on_load,
    on_unload = on_unload,
    patches = get_patches(),
}
