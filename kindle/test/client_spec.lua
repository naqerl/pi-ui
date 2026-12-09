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
                plugin:openClient("tasks")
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
                client:open("tasks")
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
                for _, label in ipairs({ "Tasks", "Chat", "Stats", "Dashboard", "Events", "Activity" }) do
                    h.truthy(labels[label], "missing menu item " .. label)
                    labels[label]()
                    h.truthy(plugin.client, "menu did not open a client")
                end
                h.eq(plugin.client.controller.name, "activity")
            end,
        },
        {
            name = "a stalled transport names the host and the client stays usable",
            run = function()
                h.transport = function(options)
                    h.transport_options = options
                    return nil, "timeout"
                end
                local plugin = new_plugin()
                plugin:openClient("tasks")
                local client = plugin.client
                h.truthy(client, "the client was not created")
                h.eq(client.controller.error, "timeout")
                h.contains(client.controller.lines, "can't reach pi at 127.0.0.1:8787")
                h.eq(h.transport_options.timeout, require("api").REQUEST_TIMEOUT)
                h.transport = h.default_transport
                h.active_server:route("GET", "/api/state", { data = h.snapshot() })
                h.truthy(client:open("tasks"))
                h.not_contains(client.controller.lines, "can't reach pi at")
            end,
        },
        {
            name = "a raising render closes the client, unwinds the stack and names the screen",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient("tasks")
                local client = plugin.client
                client.controller.registry.broken = {
                    title = "broken",
                    fetch = function(api_client)
                        return api_client:state()
                    end,
                    render = function()
                        error("render exploded")
                    end,
                    live = function()
                        return false
                    end,
                    actions = function()
                        return {}
                    end,
                }
                h.truthy(#client.controller.stack >= 0)
                local opened = client:open("broken")
                h.eq(opened, false)
                h.eq(plugin.client, nil)
                h.eq(#h.ui_closed, 1)
                h.eq(h.ui_closed[1], client)
                h.truthy(client.controller.closed, "the controller did not close")
                h.eq(#client.controller.stack, 0)
                h.eq(#client.controller.timers, 0)
                h.contains(h.log_lines, "pi abort screen=broken")
            end,
        },
        {
            name = "the header names the screen and its band goes back to the reader",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient("tasks")
                local client = plugin.client
                h.eq(client.header_text, "back · pi · tasks")
                h.eq(client[1][1], client.header_widget)
                h.truthy(client:open("chat"))
                h.eq(client.header_text, "back · pi · chat")
                h.truthy(client:onTap(nil, { pos = { x = 4, y = 1 } }))
                h.eq(client.controller.name, "tasks")
                h.eq(client.header_text, "back · pi · tasks")
                h.truthy(client:onBack())
                h.eq(#h.ui_closed, 1)
                h.eq(h.ui_closed[1], client)
            end,
        },
        {
            name = "three chat frames leave exactly three frame lines",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                server:route("GET", "/api/state", function()
                    return h.json.encode(snapshot), 200
                end)
                local plugin = new_plugin()
                plugin:openClient("chat")
                local client = plugin.client
                snapshot.messages[1].text = "frame two"
                client.controller:refresh()
                snapshot.messages[1].text = "frame three"
                client.controller:refresh()
                local frames = {}
                for _, line in ipairs(h.log_lines) do
                    if line:find("^pi frame ") ~= nil then
                        frames[#frames + 1] = line
                    end
                end
                h.eq(#frames, 3)
                h.truthy(frames[3]:match("^pi frame screen=chat n=3 paint_ms=%d+ payload_bytes=%d+ at=%d+$"))
            end,
        },
        {
            name = "closing the client empties the poll and its callback makes no request",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient("chat")
                local client = plugin.client
                h.eq(#client.timers, 1)
                h.eq(#h.scheduled, 1)
                local callback = h.scheduled[1].callback
                local requests = #server.requests
                client:onCloseWidget()
                h.eq(plugin.client, nil)
                h.eq(#client.timers, 0)
                h.eq(#client.controller.timers, 0)
                h.eq(#h.scheduled, 0)
                callback()
                h.eq(#server.requests, requests)
            end,
        },
        {
            name = "a raising action on a tap closes the client and empties the stack",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient("tasks")
                local client = plugin.client
                h.truthy(client:open("chat"))
                h.truthy(#client.controller.stack >= 1, "the back stack was not populated")
                client.controller.actions = function()
                    error("actions exploded")
                end
                client:onTap(nil, { pos = { x = 4, y = 40 } })
                h.eq(plugin.client, nil)
                h.eq(#h.ui_closed, 1)
                h.eq(h.ui_closed[1], client)
                h.eq(#client.controller.stack, 0)
                h.eq(#client.controller.timers, 0)
                h.contains(h.log_lines, "pi abort screen=chat")
            end,
        },
        {
            name = "the plugin opens on the task list",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient()
                h.truthy(plugin.client)
                h.eq(plugin.client.controller.name, "tasks")
            end,
        },
        {
            name = "sixty tasks build once and each scroll dirties once",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                snapshot.tasks.tasks = { snapshot.tasks.tasks[1] }
                for index = 1, 59 do
                    snapshot.tasks.tasks[#snapshot.tasks.tasks + 1] = {
                        id = string.format("task%04d", index),
                        title = "Task " .. tostring(index),
                        status = "open",
                        project = "bulk",
                    }
                end
                server:route("GET", "/api/state", { data = snapshot })
                local listview = require("listview")
                local original = listview.build
                local builds = 0
                listview.build = function(...)
                    builds = builds + 1
                    return original(...)
                end
                local plugin = new_plugin()
                plugin:openClient("tasks")
                local client = plugin.client
                h.eq(builds, 1)
                h.eq(#client.controller.rows, 60)
                local before = #h.ui_dirty
                client.list_container:_scrollBy(0, 10)
                h.eq(#h.ui_dirty, before + 1)
                h.eq(h.ui_dirty[#h.ui_dirty].mode, "ui")
                h.truthy(h.ui_dirty[#h.ui_dirty].region.y >= client.header_height)
                h.eq(builds, 1)
                before = #h.ui_dirty
                client:onPageDown()
                h.eq(#h.ui_dirty, before + 1)
                h.eq(h.ui_dirty[#h.ui_dirty].mode, "full")
                h.eq(builds, 1)
                listview.build = original
            end,
        },
        {
            name = "a row tap shows the one line notice with its full title",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local plugin = new_plugin()
                plugin:openClient("tasks")
                local client = plugin.client
                local shown = #h.ui_shown
                h.truthy(client:onTap(nil, {
                    pos = {
                        x = 10,
                        y = client.header_height + client.list_container.row_height + 2,
                    },
                }))
                h.eq(#h.ui_shown, shown + 1)
                h.contains({ h.ui_shown[#h.ui_shown].text }, "Not on the Scribe yet —")
                h.contains({ h.ui_shown[#h.ui_shown].text }, "Fix the thing")
            end,
        },
        {
            name = "group headers count toward content height and tap lines",
            run = function()
                local render = require("render")
                local listview = require("listview")
                local snapshot = {
                    tasks = {
                        tasks = {
                            { id = "a1", title = "Alpha one", status = "open", project = "Alpha" },
                            { id = "b1", title = "Beta one", status = "open", project = "Beta" },
                            { id = "d1", title = "Done one", status = "done", project = "Alpha" },
                        },
                    },
                }
                local model = render.task_rows(snapshot, 60)
                local tapped = {}
                local dirty = {}
                local container = listview.new_container {
                    rows = model.rows,
                    row_height = 30,
                    line_height = 30,
                    viewport_height = 60,
                    page_height = 60,
                    width = 300,
                    refresh_dirty = function(mode, region)
                        dirty[#dirty + 1] = { mode = mode, region = region }
                    end,
                    on_row_tap = function(row)
                        tapped[#tapped + 1] = row.title
                    end,
                }
                h.eq(#container.display, 6)
                h.eq(container.max_offset, 120)
                h.eq(container.dimen.w, 300)
                h.eq(container.dimen.h, 60)
                container:paintTo({}, 0, 0)
                h.eq(container.dimen.x, 0)
                local open_line = container.tree[2]
                local beta_line = container.tree[4]
                local done_line = container.tree[6]
                h.eq(open_line[1].text, "Open    ")
                h.eq(open_line[2].text, "  ")
                h.eq(open_line[3].x, open_line[1]:getSize().w + open_line[2]:getSize().w)
                h.eq(beta_line[3].x, open_line[3].x)
                h.eq(done_line[3].x, open_line[3].x)
                container:onScrollableTouch(nil, { pos = { x = 1, y = 92 } })
                h.eq(#tapped, 0)
                h.truthy(container:onTap(nil, { pos = { x = 1, y = 92 } }))
                h.eq(tapped[1], "Beta one")
                container:onScrollableTouch(nil, { pos = { x = 1, y = 62 } })
                h.truthy(container:onTap(nil, { pos = { x = 1, y = 62 } }))
                h.eq(#tapped, 1)
                h.truthy(container:_scrollBy(0, 200))
                h.eq(container.offset, 120)
                h.eq(#dirty, 1)
                container:onScrollableTouch(nil, { pos = { x = 1, y = 32 } })
                h.truthy(container:onTap(nil, { pos = { x = 1, y = 32 } }))
                h.eq(tapped[2], "Done one")
            end,
        },
        {
            name = "an empty ledger paints its no tasks line",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                snapshot.tasks.tasks = {}
                server:route("GET", "/api/state", { data = snapshot })
                local plugin = new_plugin()
                plugin:openClient("tasks")
                local client = plugin.client
                h.contains(client.lines, "no tasks")
                h.eq(client.list_container, nil)
                h.truthy(client.text_widget)
                h.eq(client.text_widget.text, "no tasks")
            end,
        },
    },
}
