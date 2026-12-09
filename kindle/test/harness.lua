local harness = {}

local function script_root(path)
    local root = tostring(path or ""):match("^(.*)kindle/test/harness%.lua$") or ""
    root = root:gsub("/$", "")
    if root == "" then
        return "."
    end
    return root
end

harness.root = script_root(arg and arg[0])
package.path = harness.root .. "/kindle/pi.koplugin/?.lua;"
    .. harness.root .. "/kindle/test/?.lua;" .. package.path

local json_null = function() end

local function json_encode(value)
    local kind = type(value)
    if value == nil then
        return "null"
    end
    if kind == "boolean" then
        return value and "true" or "false"
    end
    if kind == "number" then
        if value ~= value or value == math.huge or value == -math.huge then
            return "null"
        end
        return string.format("%.14g", value)
    end
    if kind == "string" then
        local escapes = {
            ['"'] = '\\"',
            ["\\"] = "\\\\",
            ["\n"] = "\\n",
            ["\r"] = "\\r",
            ["\t"] = "\\t",
        }
        return '"' .. value:gsub('[%z\1-\31\\"]', function(character)
            return escapes[character] or string.format("\\u%04x", string.byte(character))
        end) .. '"'
    end
    if kind ~= "table" then
        return "null"
    end
    local keys = {}
    local count = 0
    local array = true
    for key in pairs(value) do
        keys[#keys + 1] = key
        count = count + 1
        if type(key) ~= "number" then
            array = false
        end
    end
    if array then
        for index = 1, count do
            if value[index] == nil then
                array = false
                break
            end
        end
    end
    if array then
        local parts = {}
        for index = 1, count do
            parts[#parts + 1] = json_encode(value[index])
        end
        return "[" .. table.concat(parts, ",") .. "]"
    end
    table.sort(keys, function(left, right)
        return tostring(left) < tostring(right)
    end)
    local parts = {}
    for _, key in ipairs(keys) do
        parts[#parts + 1] = json_encode(tostring(key)) .. ":" .. json_encode(value[key])
    end
    return "{" .. table.concat(parts, ",") .. "}"
end

local function json_decode(text)
    local position = 1
    local length = #text

    local function skip_space()
        while position <= length and text:sub(position, position):match("%s") do
            position = position + 1
        end
    end

    local parse_value

    local function parse_string()
        position = position + 1
        local parts = {}
        while position <= length do
            local character = text:sub(position, position)
            if character == '"' then
                position = position + 1
                return table.concat(parts)
            end
            if character == "\\" then
                local next_character = text:sub(position + 1, position + 1)
                local simple = {
                    ['"'] = '"',
                    ["\\"] = "\\",
                    ["/"] = "/",
                    b = "\b",
                    f = "\f",
                    n = "\n",
                    r = "\r",
                    t = "\t",
                }
                if simple[next_character] ~= nil then
                    parts[#parts + 1] = simple[next_character]
                    position = position + 2
                elseif next_character == "u" then
                    local code = tonumber(text:sub(position + 2, position + 5), 16) or 63
                    parts[#parts + 1] = string.char(code)
                    position = position + 6
                else
                    parts[#parts + 1] = next_character
                    position = position + 2
                end
            else
                parts[#parts + 1] = character
                position = position + 1
            end
        end
        error("unterminated string")
    end

    local function parse_number()
        local start = position
        while position <= length and text:sub(position, position):match("[-+%.eE0-9]") do
            position = position + 1
        end
        local value = tonumber(text:sub(start, position - 1))
        if value == nil then
            error("bad number")
        end
        return value
    end

    local function parse_array()
        position = position + 1
        local result = {}
        skip_space()
        if text:sub(position, position) == "]" then
            position = position + 1
            return result
        end
        while true do
            result[#result + 1] = parse_value()
            skip_space()
            local character = text:sub(position, position)
            position = position + 1
            if character == "]" then
                return result
            end
            if character ~= "," then
                error("bad array")
            end
        end
    end

    local function parse_object()
        position = position + 1
        local result = {}
        skip_space()
        if text:sub(position, position) == "}" then
            position = position + 1
            return result
        end
        while true do
            skip_space()
            local key = parse_string()
            skip_space()
            if text:sub(position, position) ~= ":" then
                error("bad object")
            end
            position = position + 1
            result[key] = parse_value()
            skip_space()
            local character = text:sub(position, position)
            position = position + 1
            if character == "}" then
                return result
            end
            if character ~= "," then
                error("bad object")
            end
        end
    end

    parse_value = function()
        skip_space()
        local character = text:sub(position, position)
        if character == '"' then
            return parse_string()
        end
        if character == "{" then
            return parse_object()
        end
        if character == "[" then
            return parse_array()
        end
        if character == "t" and text:sub(position, position + 3) == "true" then
            position = position + 4
            return true
        end
        if character == "f" and text:sub(position, position + 4) == "false" then
            position = position + 5
            return false
        end
        if character == "n" and text:sub(position, position + 3) == "null" then
            position = position + 4
            return json_null
        end
        return parse_number()
    end

    local value = parse_value()
    skip_space()
    return value
end

harness.json = { encode = json_encode, decode = json_decode, null = json_null }

local json_module = harness.json

local function new_buffer(width, height, bb_type)
    local buffer = {
        width = width,
        height = height,
        bb_type = bb_type,
        rects = {},
    }
    function buffer:paintRect(x, y, rect_width, rect_height, color)
        self.rects[#self.rects + 1] = {
            x = x,
            y = y,
            w = rect_width,
            h = rect_height,
            color = color,
        }
    end
    return buffer
end

package.preload["ffi/blitbuffer"] = function()
    return {
        TYPE_BB1 = 1,
        TYPE_BB8 = 8,
        new = new_buffer,
    }
end

package.preload["json"] = function()
    return json_module
end

package.preload["ltn12"] = function()
    return {
        source = {
            string = function(value)
                local done = false
                return function()
                    if done then
                        return nil
                    end
                    done = true
                    return value
                end
            end,
        },
        sink = {
            table = function(target)
                return function(chunk, err)
                    if chunk ~= nil then
                        target[#target + 1] = chunk
                    end
                    if err ~= nil then
                        return nil, err
                    end
                    return 1
                end
            end,
        },
    }
end

package.preload["lfs"] = function()
    return {
        mkdir = function(path)
            os.execute("mkdir -p '" .. tostring(path) .. "'")
        end,
    }
end

local function make_class()
    local class = {}
    function class.extend(parent, extra)
        local child = {}
        for key, value in pairs(extra or {}) do
            child[key] = value
        end
        child.__index = child
        child.new = function(_, options)
            local object = options or {}
            setmetatable(object, child)
            if object.init ~= nil then
                object:init()
            end
            return object
        end
        if parent ~= nil then
            for key, value in pairs(parent) do
                if child[key] == nil and type(value) == "function" then
                    child[key] = value
                end
            end
            setmetatable(child, { __index = parent })
        end
        return child
    end
    return class
end

harness.make_class = make_class
harness.ui_shown = {}
harness.ui_dirty = {}
harness.ui_closed = {}
harness.log_lines = {}
harness.scheduled = {}
harness.transport_options = nil
harness.data_dir = os.tmpname() .. "-data"
os.execute("mkdir -p '" .. harness.data_dir .. "'")

G_reader_settings = {
    values = {},
    readSetting = function(self, key, fallback)
        local value = self.values[key]
        if value == nil then
            return fallback
        end
        return value
    end,
    saveSetting = function(self, key, value)
        self.values[key] = value
    end,
}
local Screen = {
    getWidth = function()
        return 600
    end,
    getHeight = function()
        return 800
    end,
}
local Geom = {
    new = function(_, options)
        return options or {}
    end,
}
local Font = {
    getFace = function()
        return "font"
    end,
}
local Size = { padding = { large = 8, default = 8 } }
local InfoMessage = {
    new = function(_, options)
        options = options or {}
        options.kind = "info"
        options.show = function(widget)
            harness.ui_shown[#harness.ui_shown + 1] = widget
        end
        return options
    end,
}
local DataStorage = {
    getDataDir = function()
        return harness.data_dir
    end,
}
local UIManager = {
    show = function(_, widget)
        harness.ui_shown[#harness.ui_shown + 1] = widget
    end,
    close = function(_, widget)
        harness.ui_closed[#harness.ui_closed + 1] = widget
    end,
    setDirty = function(_, widget, mode, region)
        harness.ui_dirty[#harness.ui_dirty + 1] = { widget = widget, mode = mode, region = region }
    end,
    scheduleIn = function(_, seconds, callback)
        harness.scheduled[#harness.scheduled + 1] = { seconds = seconds, callback = callback }
    end,
    unschedule = function(_, callback)
        for index = #harness.scheduled, 1, -1 do
            if harness.scheduled[index].callback == callback then
                table.remove(harness.scheduled, index)
            end
        end
    end,
}

package.preload["logger"] = function()
    return {
        info = function(message)
            harness.log_lines[#harness.log_lines + 1] = tostring(message)
        end,
    }
end

package.preload["socket"] = function()
    return {
        gettime = function()
            if harness.clock_ms ~= nil then
                return harness.clock_ms / 1000
            end
            harness.default_clock_ms = (harness.default_clock_ms or os.time() * 1000) + 7
            return harness.default_clock_ms / 1000
        end,
        tcp = function()
            local connection = { timeouts = {} }
            function connection:settimeout(value)
                self.timeout = value
                self.timeouts[#self.timeouts + 1] = value
            end
            function connection.receive()
                if harness.socket_receive ~= nil then
                    return harness.socket_receive()
                end
                return nil, "timeout"
            end
            function connection.send(_self)
                return 1
            end
            function connection:close()
                self.closed = true
            end
            harness.last_connection = connection
            return connection
        end,
    }
end

package.preload["ui/widget/container/widgetcontainer"] = function()
    return make_class()
end
package.preload["ui/widget/container/inputcontainer"] = function()
    return make_class()
end
package.preload["ui/uimanager"] = function()
    return UIManager
end
package.preload["device"] = function()
    return { screen = Screen }
end
package.preload["ui/geometry"] = function()
    return Geom
end
package.preload["ui/font"] = function()
    return Font
end
package.preload["ui/size"] = function()
    return Size
end
package.preload["datastorage"] = function()
    return DataStorage
end
package.preload["ui/widget/infomessage"] = function()
    return InfoMessage
end

package.preload["ui/widget/textboxwidget"] = function()
    return {
        new = function(_, options)
            options = options or {}
            options.free = function() end
            options.scrollDown = function() end
            options.scrollUp = function() end
            return options
        end,
    }
end

package.preload["ui/widget/textwidget"] = function()
    return {
        new = function(_, options)
            options = options or {}
            options.free = function() end
            options.kind = "text"
            options.char_width = options.char_width or 10
            options.getSize = function(self)
                local width = #tostring(self.text or "") * (self.char_width or 10)
                if self.max_width ~= nil and self.max_width < width then
                    width = self.max_width
                end
                return { w = width, h = self.line_height or 20 }
            end
            return options
        end,
    }
end

package.preload["ui/widget/horizontalgroup"] = function()
    return {
        new = function(_, options)
            local group = options or {}
            local x = 0
            local height = 0
            for _, child in ipairs(group) do
                child.x = x
                local size = child.getSize and child:getSize() or { w = 0, h = 0 }
                x = x + (size.w or 0)
                if (size.h or 0) > height then
                    height = size.h or 0
                end
            end
            group.width = x
            group.height = height
            group.getSize = function(self)
                return { w = self.width or 0, h = self.height or 0 }
            end
            group.paintTo = function(self, bb, paint_x, paint_y)
                for _, child in ipairs(self) do
                    if child.paintTo ~= nil then
                        child:paintTo(bb, paint_x + (child.x or 0), paint_y)
                    end
                end
            end
            return group
        end,
    }
end

package.preload["ui/widget/verticalgroup"] = function()
    return {
        new = function(_, options)
            local group = options or {}
            local y = 0
            local width = 0
            for _, child in ipairs(group) do
                child.y = y
                local size = child.getSize and child:getSize() or { w = 0, h = 0 }
                y = y + (size.h or 0)
                if (size.w or 0) > width then
                    width = size.w or 0
                end
            end
            group.width = width
            group.height = y
            group.getSize = function(self)
                return { w = self.width or 0, h = self.height or 0 }
            end
            group.paintTo = function(self, bb, paint_x, paint_y)
                for _, child in ipairs(self) do
                    if child.paintTo ~= nil then
                        child:paintTo(bb, paint_x, paint_y + (child.y or 0))
                    end
                end
            end
            return group
        end,
    }
end

package.preload["ui/widget/container/scrollablecontainer"] = function()
    local class = make_class()
    function class:initState()
        local size = self[1]:getSize()
        self._max_scroll_offset_y = math.max(0, size.h - self.dimen.h)
        self._is_scrollable = self._max_scroll_offset_y > 0
    end
    function class:paintTo(bb, x, y)
        self.dimen.x = x
        self.dimen.y = y
        if self._is_scrollable == nil then
            self:initState()
        end
        self[1]:paintTo(bb, x, y - (self._scroll_offset_y or 0))
    end
    return class
end

package.preload["ui/rendertext"] = function()
    return {
        getFace = function()
            return "font"
        end,
    }
end

package.preload["ui/widget/imagewidget"] = function()
    return {
        new = function(_, options)
            options = options or {}
            options.kind = "image"
            return options
        end,
    }
end

package.preload["ui/widget/buttondialog"] = function()
    return {
        new = function(_, options)
            return options or {}
        end,
    }
end

package.preload["ui/widget/inputdialog"] = function()
    return {
        new = function(_, options)
            options = options or {}
            options.getInputText = function(self)
                return self.input or ""
            end
            options.onShowKeyboard = function() end
            return options
        end,
    }
end

harness.server = function()
    local server = { routes = {}, requests = {} }
    function server:route(method, path, response)
        self.routes[tostring(method) .. " " .. tostring(path)] = response
    end
    function server:handle(options)
        local method = options.method or "GET"
        local path = tostring(options.url or ""):gsub("^https?://[^/]+", "")
        if path == "" then
            path = "/"
        end
        local body = options.source
        if type(body) == "function" then
            local chunks = {}
            while true do
                local chunk = body()
                if chunk == nil then
                    break
                end
                chunks[#chunks + 1] = chunk
            end
            body = table.concat(chunks)
        end
        self.requests[#self.requests + 1] = {
            method = method,
            path = path,
            body = body,
            url = options.url,
        }
        local response = self.routes[method .. " " .. path]
        if response == nil then
            return "not found", 404
        end
        if type(response) == "function" then
            return response(self, path, body)
        end
        if response.status ~= nil and response.status >= 400 then
            return response.body or "error", response.status, response.headers
        end
        if response.body ~= nil then
            return response.body, response.status or 200, response.headers
        end
        return json_encode(response.data), response.status or 200, response.headers
    end
    function server:count(method, path)
        local total = 0
        for _, request in ipairs(self.requests) do
            if request.method == method and request.path == path then
                total = total + 1
            end
        end
        return total
    end
    function server:last()
        return self.requests[#self.requests]
    end
    return server
end

harness.active_server = harness.server()

local function transport_request(options)
    harness.transport_options = options
    local body, status, headers = harness.active_server:handle(options)
    if options.sink ~= nil then
        options.sink(body)
        options.sink(nil)
    end
    return 1, status, headers or {}, "HTTP " .. tostring(status)
end

harness.transport = transport_request
harness.default_transport = transport_request

package.preload["socket.http"] = function()
    return {
        request = function(options)
            return harness.transport(options)
        end,
        TIMEOUT = 10,
    }
end

package.preload["ssl.https"] = function()
    return {
        request = function(options)
            return harness.transport(options)
        end,
        TIMEOUT = 10,
    }
end

function harness.eq(actual, expected, message)
    if actual ~= expected then
        error((message or "values differ") .. ": expected " .. tostring(expected)
            .. ", got " .. tostring(actual), 2)
    end
end

function harness.truthy(value, message)
    if not value then
        error(message or "expected a truthy value", 2)
    end
end

function harness.contains(lines, needle, message)
    for _, line in ipairs(lines or {}) do
        if tostring(line):find(needle, 1, true) ~= nil then
            return line
        end
    end
    error((message or "missing line containing") .. ": " .. tostring(needle), 2)
end

function harness.not_contains(lines, needle, message)
    for _, line in ipairs(lines or {}) do
        if tostring(line):find(needle, 1, true) ~= nil then
            error((message or "unexpected line containing") .. ": " .. tostring(needle), 2)
        end
    end
end

function harness.no_markdown_markers(lines)
    harness.not_contains(lines, "**", "raw bold marker")
    harness.not_contains(lines, "#", "raw heading marker")
    harness.not_contains(lines, "`", "raw code marker")
    harness.not_contains(lines, "|", "raw table marker")
end

function harness.snapshot()
    return {
        conversationId = "c1",
        run = "running",
        from = 1,
        hasEarlier = true,
        messages = {
            {
                id = "m1",
                role = "assistant",
                text = "# Heading\n\nA **bold** line with `code` and a [link](http://example.test).",
                order = 1,
                timestamp = "2025-01-01T00:00:01Z",
            },
            {
                id = "m2",
                role = "user",
                text = "Please look at task abcd234567 today",
                order = 2,
                timestamp = "2025-01-01T00:00:02Z",
            },
            {
                id = "m3",
                role = "assistant",
                text = "Here is a diagram",
                order = 4,
                timestamp = "2025-01-01T00:00:04Z",
                parts = { { kind = "diagram", diagram = { id = "abcde23456", revision = 2 } } },
            },
        },
        activity = {
            {
                kind = "tool",
                id = "t1",
                name = "bash",
                arguments = "{}",
                isError = false,
                timestamp = "2025-01-01T00:00:03Z",
                order = 3,
                taskId = "abcd234567",
            },
        },
        tasks = {
            revision = 1,
            tasks = {
                {
                    id = "abcd234567",
                    title = "Fix the **thing**",
                    status = "open",
                    project = "pi-ui",
                    body = "# Body\n\nA **bold** line with a [link](http://example.test).",
                    createdAt = "2025-01-01T00:00:00Z",
                    questions = {
                        id = "s1",
                        taskId = "abcd234567",
                        createdAt = "2025-01-01T00:00:00Z",
                        questions = {
                            {
                                id = "q1",
                                prompt = "Pick one",
                                kind = "single",
                                options = {
                                    { value = "a", label = "Alpha" },
                                    { value = "b", label = "Beta" },
                                },
                            },
                        },
                    },
                },
                {
                    id = "wxyz234567",
                    title = "Other task",
                    status = "done",
                    project = "other",
                    createdAt = "2025-01-01T00:00:00Z",
                },
            },
        },
        mcpEvents = {
            revision = 1,
            notice = "new event from demos",
            subscriptions = {
                { stableId = "sub1", label = "demos/tick", state = "live" },
            },
            events = {
                {
                    id = "e1",
                    server = "demos",
                    name = "tick",
                    timestamp = "2025-01-01T00:00:04Z",
                    summary = "one tick",
                },
            },
        },
    }
end

function harness.dashboard()
    return {
        widgets = {
            { id = "count", title = "Open tasks", kind = "stat" },
            { id = "trend", title = "Throughput", kind = "sparkline", chart = { height = 40 } },
            { id = "broken", title = "Broken list", kind = "list" },
            {
                id = "host-usage",
                title = "Host usage",
                kind = "stat",
                source = { type = "builtin", name = "jobs" },
                mapping = { value = "running", label = "=host usage" },
            },
            {
                id = "session",
                title = "Session",
                kind = "list",
                source = { type = "builtin", name = "session" },
                mapping = { items = "rows", key = "key", label = "label", value = "value" },
            },
            {
                id = "bots",
                title = "Bots",
                kind = "list",
                source = { type = "builtin", name = "bots" },
                mapping = { items = "bots", key = "id", label = "label", value = "value" },
            },
            {
                id = "missing-source",
                title = "Missing source",
                kind = "stat",
                source = { type = "builtin", name = "tokens" },
                mapping = { value = "totalTokens" },
            },
        },
        layout = {
            sections = {
                {
                    title = "Overview",
                    widgets = {
                        { id = "count" },
                        { id = "trend" },
                        { id = "broken" },
                        { id = "host-usage" },
                        { id = "session" },
                        { id = "bots" },
                        { id = "missing-source" },
                    },
                },
            },
        },
        values = {
            count = {
                view = { kind = "stat", value = "3", label = "open", delta = "+1", progress = 40 },
            },
            trend = {
                view = {
                    kind = "sparkline",
                    value = "5",
                    series = { { key = "throughput", label = "Throughput", points = { 1, 3, 2, 5 } } },
                },
            },
            broken = { error = "missing items" },
            ["host-usage"] = {
                view = { kind = "stat", value = "1", label = "host usage" },
            },
            session = {
                view = {
                    kind = "list",
                    items = {
                        { key = "session-model", label = "model", value = "test-model" },
                        { key = "session-run", label = "run", value = "running" },
                        { key = "session-id", label = "conversation", value = "c1" },
                    },
                },
            },
            bots = {
                view = {
                    kind = "list",
                    items = { { key = "b1", label = "hunter · working", value = "looking" } },
                },
            },
            ["missing-source"] = { error = "source tokens is not in the dashboard payload" },
        },
    }
end

function harness.diagram()
    return {
        id = "abcde23456",
        format = "mermaid",
        revision = 2,
        source = "graph TD\n  A --> B\n  B --> C",
    }
end

function harness.controller(_server, options)
    local screens = require("screens")
    local api = require("api")
    local settings = options or {}
    local paints = {}
    local charts = {}
    local dirty = {}
    local scheduled = {}
    local controller
    controller = screens.create {
        api = api.new { base_url = "http://pi.test:8787" },
        paint = function(lines, paint_options)
            paints[#paints + 1] = { lines = lines, mode = paint_options.mode,
                region = paint_options.region, rows = paint_options.rows }
        end,
        paint_chart = function(plot, chart_options)
            charts[#charts + 1] = { plot = plot, options = chart_options }
        end,
        set_dirty = function(mode, region)
            dirty[#dirty + 1] = { mode = mode, region = region }
        end,
        schedule = function(seconds, callback)
            scheduled[#scheduled + 1] = { seconds = seconds, callback = callback }
        end,
        unschedule = function(callback)
            for index, item in ipairs(scheduled) do
                if item.callback == callback then
                    table.remove(scheduled, index)
                    break
                end
            end
        end,
        log = settings.log,
        now = settings.now,
        on_fatal = settings.on_fatal,
        interval = settings.interval or 15,
        width = settings.width or 80,
        wrap_width = settings.wrap_width or settings.width or 80,
        viewport_height = settings.viewport_height or 800,
        chart_height = settings.chart_height or 40,
    }
    controller.paints = paints
    controller.charts = charts
    controller.dirty = dirty
    controller.scheduled = scheduled
    return controller
end

local failed = 0
local total = 0

function harness.run(specs)
    for _, spec_name in ipairs(specs) do
        package.loaded[spec_name] = nil
        local loaded, spec = pcall(require, spec_name)
        if not loaded then
            failed = failed + 1
            total = total + 1
            print("FAIL " .. spec_name .. " (load) " .. tostring(spec))
        else
            for _, case in ipairs(spec.cases or {}) do
                total = total + 1
                harness.active_server = harness.server()
                harness.log_lines = {}
                harness.ui_closed = {}
                harness.scheduled = {}
                harness.transport_options = nil
                harness.transport = harness.default_transport
                harness.socket_receive = nil
                harness.clock_ms = nil
                harness.default_clock_ms = nil
                local ok, problem = pcall(case.run)
                if ok then
                    print("ok   " .. spec_name .. ": " .. case.name)
                else
                    failed = failed + 1
                    print("FAIL " .. spec_name .. ": " .. case.name .. " " .. tostring(problem))
                end
            end
        end
    end
    print(string.format("%d/%d specs passed", total - failed, total))
    if failed > 0 then
        os.exit(1)
    end
end

package.loaded["harness"] = harness

if arg ~= nil and arg[0] ~= nil and tostring(arg[0]):match("harness%.lua$") ~= nil then
    harness.run {
        "render_spec",
        "chart_spec",
        "api_spec",
        "screens_spec",
        "document_spec",
        "client_spec",
    }
end

return harness
