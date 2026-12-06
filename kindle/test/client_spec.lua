local h = require("harness")

local function new_plugin()
    local Plugin = require("main")
    local menu = { registered = {} }
    function menu:registerToMainMenu(plugin)
        self.registered[#self.registered + 1] = plugin
    end
    local ui = {
        menu = menu,
        switchDocument = function(_, path)
            h.opened_document = path
            return true
        end,
    }
    return Plugin:new { ui = ui }
end

local function read_file(path)
    local file = io.open(path, "r")
    if file == nil then
        return nil
    end
    local contents = file:read("*a")
    file:close()
    return contents
end

return {
    cases = {
        {
            name = "init registers the plugin with the reader menu",
            run = function()
                local plugin = new_plugin()
                h.eq(#plugin.ui.menu.registered, 1)
                h.eq(plugin.ui.menu.registered[1], plugin)
            end,
        },
        {
            name = "the real client wires the document and media actions",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                server:route("GET", "/api/media/m1", {
                    body = "image-bytes",
                    headers = { ["content-type"] = "image/png" },
                })
                local plugin = new_plugin()
                plugin:openClient("home")
                local client = plugin.client
                h.truthy(client, "the client was not created")
                h.eq(type(client.controller.open_document), "function")
                h.eq(type(client.controller.view_media), "function")
                client:open("task", { id = "abcd234567" })
                local before = #server.requests
                h.truthy(client.controller:act("open_document"))
                h.eq(#server.requests, before)
                h.eq(h.opened_document, h.data_dir .. "/pi/task-abcd234567.txt")
                local document = read_file(h.opened_document)
                h.contains({ document }, "Body")
                local shown = #h.ui_shown
                h.truthy(client.controller:act("view_attachment", "m1"))
                h.eq(#server.requests, before + 1)
                h.eq(server:last().path, "/api/media/m1")
                h.eq(h.ui_shown[shown + 1].kind, "image")
                h.eq(h.ui_shown[shown + 1].file, h.data_dir .. "/pi/media-m1.png")
                h.eq(read_file(h.data_dir .. "/pi/media-m1.png"), "image-bytes")
                os.remove(h.opened_document)
                os.remove(h.data_dir .. "/pi/media-m1.png")
            end,
        },
        {
            name = "a transcript task id offers an action that opens the task",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient("chat")
                local client = plugin.client
                local actions = client:taskRefActions()
                h.truthy(#actions >= 1, "no task ref action")
                h.eq(actions[1].full_id, "abcd234567")
                h.contains({ actions[1].label }, "abcd")
                client:showActions()
                local dialog = h.ui_shown[#h.ui_shown]
                local found = false
                for _, row in ipairs(dialog.buttons or {}) do
                    if row[1].text == "Open task abcd" then
                        found = true
                        row[1].callback()
                    end
                end
                h.truthy(found, "the id is not in the action row")
                h.eq(client.controller.name, "task")
            end,
        },
        {
            name = "a painted chart is attached to the visible layout with its ticks",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/dashboard", { data = h.dashboard() })
                local plugin = new_plugin()
                plugin:openClient("stats")
                local client = plugin.client
                h.truthy(#client.chart_order >= 1, "no chart was painted")
                h.contains(client.lines, "axis")
                local group = client[1]
                h.truthy(group, "the client has no visible layout")
                local found = nil
                for _, child in ipairs(group) do
                    if child.kind == "image" then
                        found = child
                    end
                end
                h.truthy(found, "the chart buffer is not attached to the layout")
                h.truthy(found.image ~= nil, "the image widget has no buffer")
                local paints = client.controller.chart_paint_count
                plugin:saveSetting("chart_height", 60)
                h.truthy(client.controller.chart_paint_count > paints,
                    "the chart height setting did not repaint the plot")
                local resized = false
                for _, entry in pairs(client.chart_buffers) do
                    if entry.height == 60 then
                        resized = true
                    end
                end
                h.truthy(resized, "the chart buffer kept the old height")
            end,
        },
        {
            name = "leaving and reopening the dashboard keeps the unchanged plot",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/dashboard", { data = h.dashboard() })
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient("stats")
                local client = plugin.client
                local paints = client.controller.chart_paint_count
                client:open("home")
                client:open("stats")
                h.eq(client.controller.chart_paint_count, paints)
                h.truthy(#client.chart_order >= 1)
            end,
        },
        {
            name = "closing and reopening the client reuses the painted plot",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/dashboard", { data = h.dashboard() })
                local plugin = new_plugin()
                plugin:openClient("stats")
                local client = plugin.client
                h.truthy(#client.chart_order >= 1)
                client:onCloseWidget()
                h.eq(plugin.client, nil)
                plugin:openClient("stats")
                local reopened = plugin.client
                h.eq(reopened.controller.chart_paint_count, 0)
                h.truthy(#reopened.chart_order >= 1)
                local images = 0
                for _, child in ipairs(reopened[1]) do
                    if child.kind == "image" then
                        images = images + 1
                    end
                end
                h.eq(images, 1)
            end,
        },
        {
            name = "a removed sparkline repaints when the same series returns",
            run = function()
                local server = h.active_server
                local dashboard = h.dashboard()
                server:route("GET", "/api/dashboard", { data = dashboard })
                local plugin = new_plugin()
                plugin:openClient("stats")
                local client = plugin.client
                h.eq(client.controller.chart_paint_count, 1)
                local widgets = {}
                for _, widget in ipairs(dashboard.widgets) do
                    if widget.id ~= "trend" then
                        widgets[#widgets + 1] = widget
                    end
                end
                dashboard.widgets = widgets
                for _, section in ipairs(dashboard.layout.sections) do
                    local slots = {}
                    for _, slot in ipairs(section.widgets) do
                        if slot.id ~= "trend" then
                            slots[#slots + 1] = slot
                        end
                    end
                    section.widgets = slots
                end
                client.controller:refresh()
                h.eq(#client.chart_order, 0)
                server:route("GET", "/api/dashboard", { data = h.dashboard() })
                client.controller:refresh()
                h.eq(client.controller.chart_paint_count, 2)
                h.truthy(#client.chart_order >= 1)
                local images = 0
                for _, child in ipairs(client[1]) do
                    if child.kind == "image" then
                        images = images + 1
                    end
                end
                h.eq(images, 1)
            end,
        },
        {
            name = "removing a sparkline detaches its old buffer",
            run = function()
                local server = h.active_server
                local dashboard = h.dashboard()
                server:route("GET", "/api/dashboard", { data = dashboard })
                local plugin = new_plugin()
                plugin:openClient("stats")
                local client = plugin.client
                h.truthy(#client.chart_order >= 1)
                local widgets = {}
                for _, widget in ipairs(dashboard.widgets) do
                    if widget.id ~= "trend" then
                        widgets[#widgets + 1] = widget
                    end
                end
                dashboard.widgets = widgets
                for _, section in ipairs(dashboard.layout.sections) do
                    local slots = {}
                    for _, slot in ipairs(section.widgets) do
                        if slot.id ~= "trend" then
                            slots[#slots + 1] = slot
                        end
                    end
                    section.widgets = slots
                end
                client.controller:refresh()
                h.eq(#client.chart_order, 0)
                local images = 0
                for _, child in ipairs(client[1]) do
                    if child.kind == "image" then
                        images = images + 1
                    end
                end
                h.eq(images, 0)
                h.not_contains(client.lines, "Throughput")
            end,
        },
        {
            name = "the wrap width is derived from the panel and the chart stays in view",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                snapshot.messages[1].text = string.rep("word ", 80)
                server:route("GET", "/api/state", { data = snapshot })
                server:route("GET", "/api/dashboard", { data = h.dashboard() })
                local plugin = new_plugin()
                plugin:openClient("chat")
                local client = plugin.client
                h.eq(client.controller.wrap_width, 27)
                local longest = 0
                for _, line in ipairs(client.lines) do
                    if #line > longest then
                        longest = #line
                    end
                end
                h.truthy(longest <= 30, "lines were not wrapped for the panel")
                client:open("stats")
                h.truthy(client.text_widget.height + 40 <= 800 - 16)
            end,
        },
        {
            name = "the plugin menu opens every top-level screen",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                server:route("GET", "/api/dashboard", { data = h.dashboard() })
                local plugin = new_plugin()
                local entries = {}
                plugin:addToMainMenu(entries)
                local labels = {}
                for _, item in ipairs(entries.pi.sub_item_table) do
                    labels[item.text] = item.callback
                end
                for _, label in ipairs({ "Chat", "Stats", "Dashboard", "Events", "Activity" }) do
                    h.truthy(labels[label], "missing menu item " .. label)
                    labels[label]()
                    h.truthy(plugin.client, "menu did not open a client")
                end
                h.eq(plugin.client.controller.name, "activity")
            end,
        },
    },
}
