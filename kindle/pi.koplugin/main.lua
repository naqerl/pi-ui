local api = require("api")
local document = require("document")
local framelog = require("framelog")
local listview = require("listview")
local render = require("render")
local screens = require("screens")
local Device = require("device")
local UIManager = require("ui/uimanager")
local Geom = require("ui/geometry")
local Font = require("ui/font")
local Size = require("ui/size")
local DataStorage = require("datastorage")
local InfoMessage = require("ui/widget/infomessage")
local WidgetContainer = require("ui/widget/container/widgetcontainer")
local InputContainer = require("ui/widget/container/inputcontainer")

local Screen = Device.screen

local Plugin = WidgetContainer:extend { name = "pi" }
local Client

local SETTING_KEYS = {
    base_url = "pi_base_url",
    poll_interval = "pi_poll_interval",
    font_size = "pi_font_size",
    chart_height = "pi_chart_height",
}

local DEFAULTS = {
    base_url = "http://127.0.0.1:8787",
    poll_interval = 15,
    font_size = 22,
    chart_height = 120,
}

local function read_number(key, fallback)
    local value = tonumber(G_reader_settings:readSetting(key, fallback))
    if value == nil then
        return fallback
    end
    return value
end

local function number_between(minimum, maximum)
    return function(value)
        local number = tonumber(value)
        if number == nil or number < minimum or number > maximum then
            return nil, "Use a number from " .. tostring(minimum) .. " to " .. tostring(maximum)
        end
        return math.floor(number)
    end
end

local function valid_url(value)
    local text = tostring(value or "")
    if text:match("^https?://[^%s]+$") == nil then
        return nil, "Use an http:// or https:// URL"
    end
    return (text:gsub("/+$", ""))
end

function Plugin:init()
    self.client = nil
    self.chart_buffers = {}
    self.chart_order = {}
    self.chart_digests = {}
    self.settings = {
        base_url = G_reader_settings:readSetting(SETTING_KEYS.base_url, DEFAULTS.base_url),
        poll_interval = read_number(SETTING_KEYS.poll_interval, DEFAULTS.poll_interval),
        font_size = read_number(SETTING_KEYS.font_size, DEFAULTS.font_size),
        chart_height = read_number(SETTING_KEYS.chart_height, DEFAULTS.chart_height),
    }
    if self.ui ~= nil and self.ui.menu ~= nil
        and self.ui.menu.registerToMainMenu ~= nil then
        self.ui.menu:registerToMainMenu(self)
    end
end

function Plugin:saveSetting(name, value)
    self.settings[name] = value
    G_reader_settings:saveSetting(SETTING_KEYS[name], value)
    if self.client ~= nil then
        self.client:applySettings(self.settings)
    end
end

function Plugin:addToMainMenu(menu_items)
    menu_items.pi = {
        text = "pi",
        sub_item_table = {
            {
                text = "Tasks",
                callback = function()
                    self:openClient("tasks")
                end,
            },
            {
                text = "Chat",
                callback = function()
                    self:openClient("chat")
                end,
            },
            {
                text = "Stats",
                callback = function()
                    self:openClient("stats")
                end,
            },
            {
                text = "Dashboard",
                callback = function()
                    self:openClient("dashboard")
                end,
            },
            {
                text = "Events",
                callback = function()
                    self:openClient("events")
                end,
            },
            {
                text = "Activity",
                callback = function()
                    self:openClient("activity")
                end,
            },
            {
                text = "Settings",
                callback = function()
                    self:openSettings()
                end,
            },
        },
    }
end

function Plugin:openClient(name)
    local target = name or "tasks"
    if self.client ~= nil then
        UIManager:show(self.client)
        self.client:open(target)
        return
    end
    self.client = Client:new { plugin = self }
    UIManager:show(self.client)
    self.client:open(target)
end

function Plugin.showInput(_, title, current, validate, on_save)
    local InputDialog = require("ui/widget/inputdialog")
    local dialog
    dialog = InputDialog:new {
        title = title,
        input = tostring(current or ""),
        buttons = {
            {
                {
                    text = "Cancel",
                    callback = function()
                        UIManager:close(dialog)
                    end,
                },
                {
                    text = "Save",
                    callback = function()
                        local value, problem = validate(dialog:getInputText())
                        UIManager:close(dialog)
                        if value == nil then
                            InfoMessage:new { text = problem }:show()
                            return
                        end
                        on_save(value)
                    end,
                },
            },
        },
    }
    UIManager:show(dialog)
    dialog:onShowKeyboard()
end

function Plugin:openSettings()
    local ButtonDialog = require("ui/widget/buttondialog")
    local dialog
    local buttons = {
        {
            {
                text = "Base URL",
                callback = function()
                    UIManager:close(dialog)
                    self:showInput("pi base URL", self.settings.base_url, valid_url, function(value)
                        self:saveSetting("base_url", value)
                    end)
                end,
            },
        },
        {
            {
                text = "Poll interval (s)",
                callback = function()
                    UIManager:close(dialog)
                    self:showInput(
                        "Poll interval in seconds",
                        self.settings.poll_interval,
                        number_between(5, 3600),
                        function(value)
                            self:saveSetting("poll_interval", value)
                        end
                    )
                end,
            },
        },
        {
            {
                text = "Font size",
                callback = function()
                    UIManager:close(dialog)
                    self:showInput(
                        "Font size",
                        self.settings.font_size,
                        number_between(10, 48),
                        function(value)
                            self:saveSetting("font_size", value)
                        end
                    )
                end,
            },
        },
        {
            {
                text = "Chart height",
                callback = function()
                    UIManager:close(dialog)
                    self:showInput(
                        "Chart height in pixels",
                        self.settings.chart_height,
                        number_between(24, 400),
                        function(value)
                            self:saveSetting("chart_height", value)
                        end
                    )
                end,
            },
        },
        {
            {
                text = "Close",
                callback = function()
                    UIManager:close(dialog)
                end,
            },
        },
    }
    dialog = ButtonDialog:new { title = "pi settings", buttons = buttons }
    UIManager:show(dialog)
end

Client = InputContainer:extend {}

function Client:init()
    self.ui = self.plugin.ui
    self.timers = {}
    self.lines = {}
    self.plots = {}
    self.rows = nil
    self.row_digest = nil
    self.list_container = nil
    self.aborted = false
    self.chart_buffers = self.plugin.chart_buffers
    self.chart_order = self.plugin.chart_order
    self.api = api.new { base_url = self.plugin.settings.base_url }
    self.font_size = self.plugin.settings.font_size
    self.chart_height = self.plugin.settings.chart_height
    local logger_loaded, logger = pcall(require, "logger")
    self.framelog = framelog.new {
        path = DataStorage:getDataDir() .. "/pi-plugin.log",
        logger = logger_loaded and logger or nil,
    }
    self.controller = screens.create {
        api = self.api,
        paint = function(lines, paint_options)
            self:renderLines(lines, paint_options)
        end,
        paint_chart = function(plot, paint_options)
            self:paintChart(plot, paint_options)
        end,
        set_dirty = function(mode, region)
            self:refreshDirty(mode, region)
        end,
        view_media = function(bytes, media_id, extension)
            return self:view_media(bytes, media_id, extension)
        end,
        open_document = function(task)
            return self:open_document(task)
        end,
        retain_charts = function(keys)
            self:retainCharts(keys)
        end,
        plot_digests = self.plugin.chart_digests,
        schedule = function(seconds, callback)
            UIManager:scheduleIn(seconds, callback)
        end,
        unschedule = function(callback)
            UIManager:unschedule(callback)
        end,
        timers = self.timers,
        log = self.framelog,
        now = function()
            return self.framelog:now()
        end,
        on_fatal = function()
            self:abort()
        end,
        interval = self.plugin.settings.poll_interval,
        width = Screen:getWidth(),
        wrap_width = math.floor(Screen:getWidth() / math.max(self.font_size, 1)),
        viewport_height = Screen:getHeight(),
        chart_height = self.chart_height,
        line_height = math.floor(self.font_size * 1.4),
    }
    self:update()
end

function Client:applySettings(settings)
    self.font_size = settings.font_size
    self.chart_height = settings.chart_height
    self.api:set_base_url(settings.base_url)
    self.controller.interval = settings.poll_interval
    self.controller.chart_height = settings.chart_height
    self.controller.line_height = math.floor(self.font_size * 1.4)
    self.controller.wrap_width = math.floor(Screen:getWidth() / math.max(self.font_size, 1))
    if self.controller.screen ~= nil then
        self.controller:refresh()
    else
        self:update()
    end
end

function Client:update()
    self.dimen = Geom:new { x = 0, y = 0, w = Screen:getWidth(), h = Screen:getHeight() }
    local prefix = tostring(self.controller and self.controller.name or "") .. ":"
    local chart_total = 0
    for _, key in ipairs(self.chart_order) do
        local entry = self.chart_buffers[key]
        if entry ~= nil and key:sub(1, #prefix) == prefix then
            chart_total = chart_total + (tonumber(entry.height) or self.chart_height)
        end
    end
    local TextBoxWidget = require("ui/widget/textboxwidget")
    if self.text_widget ~= nil then
        self.text_widget:free()
        self.text_widget = nil
    end
    if self.header_widget ~= nil then
        self.header_widget:free()
        self.header_widget = nil
    end
    local header_height = math.floor(self.font_size * 1.4)
    self.header_height = header_height
    local screen_name = self.controller and self.controller.name or "pi"
    self.header_text = "back · pi · " .. tostring(screen_name)
    self.header_widget = TextBoxWidget:new {
        text = self.header_text,
        face = Font:getFace("cfont", self.font_size),
        width = self.dimen.w - 2 * Size.padding.large,
        height = header_height,
    }
    local text_height = math.max(
        self.dimen.h - 2 * Size.padding.large - chart_total - header_height,
        self.font_size * 3
    )
    local content
    if self.rows ~= nil and #self.rows > 0 then
        local digest = api.digest(self.rows)
        if self.list_container == nil or self.row_digest ~= digest then
            if self.list_container ~= nil and self.list_container.free ~= nil then
                pcall(self.list_container.free, self.list_container)
            end
            self.row_digest = digest
            local line_height = math.floor(self.font_size * 1.4)
            local status_width = math.floor(self.font_size * 6.2)
            local title_width = math.max(
                self.dimen.w - 2 * Size.padding.large - status_width,
                self.font_size
            )
            local faces = Font:getFace("cfont", self.font_size)
            local tree = listview.build(self.rows, {
                face = faces,
                font_size = self.font_size,
                width = self.dimen.w - 2 * Size.padding.large,
                status_width = status_width,
                status_columns = 8,
                title_width = title_width,
                line_height = line_height,
            })
            self.list_container = listview.new_container {
                rows = self.rows,
                tree = tree,
                row_height = line_height,
                line_height = line_height,
                viewport_height = text_height,
                page_height = text_height,
                width = self.dimen.w,
                list_top = header_height,
                refresh_dirty = function(mode, region)
                    self:refreshDirty(mode, region)
                end,
                on_row_tap = function(row)
                    self:showRowNotice(row)
                end,
            }
        end
        content = self.list_container
    else
        if self.list_container ~= nil and self.list_container.free ~= nil then
            pcall(self.list_container.free, self.list_container)
        end
        self.list_container = nil
        self.row_digest = nil
        self.text_widget = TextBoxWidget:new {
            text = table.concat(self.lines, "\n"),
            face = Font:getFace("cfont", self.font_size),
            width = self.dimen.w - 2 * Size.padding.large,
            height = text_height,
        }
        content = self.text_widget
    end
    local VerticalGroup = require("ui/widget/verticalgroup")
    local group = VerticalGroup:new { align = "left" }
    group[#group + 1] = self.header_widget
    group[#group + 1] = content
    for _, key in ipairs(self.chart_order) do
        if key:sub(1, #prefix) == prefix then
            local entry = self.chart_buffers[key]
            if entry ~= nil then
                local ImageWidget = require("ui/widget/imagewidget")
                group[#group + 1] = ImageWidget:new {
                    image = entry.buffer,
                    width = self.dimen.w,
                    height = entry.height,
                }
            end
        end
    end
    self[1] = group
end

function Client:retainCharts(keys)
    local active = {}
    for _, key in ipairs(keys or {}) do
        active[key] = true
    end
    local prefix = tostring(self.controller and self.controller.name or "") .. ":"
    local kept = {}
    for _, key in ipairs(self.chart_order) do
        if key:sub(1, #prefix) == prefix then
            if active[key] then
                kept[#kept + 1] = key
            else
                self.chart_buffers[key] = nil
                self.controller.plot_digests[key] = nil
            end
        else
            kept[#kept + 1] = key
        end
    end
    self.chart_order = kept
    self:update()
end

function Client:open(name, params)
    return self.controller:open(name, params)
end

function Client:renderLines(lines, options)
    self.lines = lines or {}
    self.rows = options and options.rows or nil
    self.paint_options = options
    self:update()
end

function Client:paintChart(plot, options)
    local chart = require("chart")
    local width = math.floor(tonumber(options.width) or self.dimen.w)
    local height = math.floor(tonumber(options.height) or self.chart_height)
    local buffer = chart.new_blitbuffer(width, height)
    chart.paint(plot.view, { blitbuffer = buffer, width = width, height = height })
    local key = plot.screen_key or tostring(plot.id)
    if self.chart_buffers[key] == nil then
        self.chart_order[#self.chart_order + 1] = key
    end
    self.chart_buffers[key] = { buffer = buffer, title = plot.title, height = height }
    self:update()
    return buffer
end

function Client:refreshDirty(mode, region)
    if mode == "full" then
        UIManager:setDirty(self, "full")
        return
    end
    mode = mode or "partial"
    if region ~= nil and self.list_container ~= nil then
        local top = region.y or 0
        if not region.list then
            top = top + (self.header_height or 0) - (self.list_container.offset or 0)
        end
        region = {
            x = region.x or 0,
            y = math.max(0, top),
            w = region.w or self.dimen.w,
            h = region.h or self.list_container.row_height,
        }
    end
    UIManager:setDirty(self, mode, region)
end

function Client:view_media(bytes, media_id, extension)
    if bytes == nil then
        return false
    end
    if extension == nil then
        InfoMessage:new { text = "This attachment is not an image KOReader can open" }:show()
        return false
    end
    local directory = DataStorage:getDataDir() .. "/pi"
    local lfs_loaded, lfs = pcall(require, "lfs")
    if lfs_loaded and lfs ~= nil then
        lfs.mkdir(directory)
    end
    local path = directory .. "/media-" .. document.safe_id(media_id) .. "." .. extension
    local file = io.open(path, "wb")
    if file == nil then
        return false
    end
    file:write(bytes)
    file:close()
    local ImageWidget = require("ui/widget/imagewidget")
    local image = ImageWidget:new {
        file = path,
        width = self.dimen.w,
        height = self.dimen.h,
    }
    UIManager:show(image)
    return true
end

function Client:open_document(task)
    local width = math.floor(self.dimen.w / math.max(self.font_size, 1))
    local lines = render.task_document(task, width)
    local path, write_error = document.write(lines, task.id, DataStorage:getDataDir())
    if path == nil then
        return { ok = false, error = write_error }
    end
    local opened, open_error = document.open(self.ui, path)
    if not opened then
        return { ok = false, error = open_error }
    end
    return { ok = true, no_refresh = true }
end

function Client.runActionInner(self, action)
    if action.id == "open_task" then
        self.plugin:showInput("Task id (4 characters)", "", function(value)
            if value == nil or value == "" then
                return nil, "Write the task id first"
            end
            return value
        end, function(value)
            self.controller:act("open_task", value)
        end)
        return
    end
    if action.id == "send" or action.id == "start_plan" or action.id == "create_task" then
        self.plugin:showInput(action.label, "", function(value)
            if value == nil or value == "" then
                return nil, "Write something first"
            end
            return value
        end, function(value)
            if action.id == "create_task" then
                self.controller:act(action.id, { title = value })
            else
                self.controller:act(action.id, { text = value })
            end
        end)
        return
    end
    if action.id == "answer_question" then
        self:showQuestionActions()
        return
    end
    self.controller:act(action.id)
end

function Client.showQuestionActionsInner(self)
    local task
    local data = self.controller.data
    local tasks = type(data) == "table" and data.tasks or nil
    local candidates = type(tasks) == "table" and tasks.tasks or {}
    if type(candidates) ~= "table" then
        candidates = {}
    end
    for _, candidate in ipairs(candidates) do
        if candidate.id == self.controller.params.id or render.short_id(candidate.id)
            == tostring(self.controller.params.id) then
            task = candidate
            break
        end
    end
    if task == nil or task.questions == nil then
        return
    end
    self:collectAnswers(task, 1, {})
end

function Client.collectAnswersInner(self, task, index, selections)
    local question = (task.questions.questions or {})[index]
    if question == nil then
        local answers, problem = screens.build_answers(task.questions, selections)
        if answers == nil then
            InfoMessage:new { text = problem }:show()
            return
        end
        self.controller:act("answer_question", {
            setId = task.questions.id,
            answers = answers,
        })
        return
    end
    if question.kind == "text" then
        self.plugin:showInput(question.prompt, "", function(value)
            if value == nil or tostring(value):match("^%s*$") ~= nil then
                return nil, "Write an answer first"
            end
            return value
        end, function(value)
            selections[question.id] = { values = {}, text = value }
            self:collectAnswers(task, index + 1, selections)
        end)
        return
    end
    self:showChoiceDialog(task, index, selections, selections[question.id]
        and selections[question.id].values or {})
end

function Client.showChoiceDialogInner(self, task, index, selections, selected)
    local question = (task.questions.questions or {})[index]
    local ButtonDialog = require("ui/widget/buttondialog")
    local chosen = {}
    for _, value in ipairs(selected or {}) do
        chosen[value] = true
    end
    local dialog
    local buttons = {}
    for _, option in ipairs(question.options or {}) do
        local marker = chosen[option.value] and "[x] " or "[ ] "
        buttons[#buttons + 1] = {
            {
                text = marker .. tostring(option.label),
                callback = function()
                    UIManager:close(dialog)
                    if question.kind == "multi" then
                        local next_selected = {}
                        local found = false
                        for _, value in ipairs(selected or {}) do
                            if value == option.value then
                                found = true
                            else
                                next_selected[#next_selected + 1] = value
                            end
                        end
                        if not found then
                            next_selected[#next_selected + 1] = option.value
                        end
                        self:showChoiceDialog(task, index, selections, next_selected)
                    else
                        selections[question.id] = { values = { option.value }, text = "" }
                        self:collectAnswers(task, index + 1, selections)
                    end
                end,
            },
        }
    end
    if question.kind == "multi" then
        buttons[#buttons + 1] = {
            {
                text = "Done",
                callback = function()
                    UIManager:close(dialog)
                    if #(selected or {}) == 0 then
                        InfoMessage:new { text = "Choose at least one option" }:show()
                        return
                    end
                    selections[question.id] = { values = selected, text = "" }
                    self:collectAnswers(task, index + 1, selections)
                end,
            },
        }
    end
    buttons[#buttons + 1] = {
        {
            text = "Cancel",
            callback = function()
                UIManager:close(dialog)
            end,
        },
    }
    dialog = ButtonDialog:new { title = question.prompt, buttons = buttons }
    UIManager:show(dialog)
end

function Client:taskRefActions()
    local actions = {}
    local seen = {}
    for _, full_id in ipairs((self.controller.lines and self.controller.lines.refs) or {}) do
        if not seen[full_id] then
            seen[full_id] = true
            actions[#actions + 1] = {
                id = "open_ref_" .. tostring(full_id),
                label = "Open task " .. render.short_id(full_id),
                full_id = full_id,
            }
        end
    end
    return actions
end

function Client.showActionsInner(self)
    local actions = self.controller:actions()
    local ButtonDialog = require("ui/widget/buttondialog")
    local dialog
    local buttons = {}
    for _, action in ipairs(actions) do
        buttons[#buttons + 1] = {
            {
                text = action.label,
                callback = function()
                    UIManager:close(dialog)
                    self:runAction(action)
                end,
            },
        }
    end
    for _, action in ipairs(self:taskRefActions()) do
        buttons[#buttons + 1] = {
            {
                text = action.label,
                callback = function()
                    UIManager:close(dialog)
                    self.controller:act("open_task", action.full_id)
                end,
            },
        }
    end
    buttons[#buttons + 1] = {
        {
            text = "Close",
            callback = function()
                UIManager:close(dialog)
            end,
        },
    }
    dialog = ButtonDialog:new { title = self.controller.name or "pi", buttons = buttons }
    UIManager:show(dialog)
end

function Client:onPageDown()
    if self.list_container ~= nil then
        self.list_container:_scrollBy(0, self.list_container.page_height)
        return
    end
    if self.text_widget ~= nil and self.text_widget.scrollDown ~= nil then
        self.text_widget:scrollDown()
    end
end

function Client:onPageUp()
    if self.list_container ~= nil then
        self.list_container:_scrollBy(0, -self.list_container.page_height)
        return
    end
    if self.text_widget ~= nil and self.text_widget.scrollUp ~= nil then
        self.text_widget:scrollUp()
    end
end

function Client.onTapInner(self, arg, ges)
    local position = type(ges) == "table" and ges.pos or nil
    if position ~= nil and tonumber(position.y) ~= nil
        and position.y <= (self.header_height or 0) then
        self:goBack()
        return true
    end
    if self.list_container ~= nil and position ~= nil
        and self.list_container:onTap(arg, ges) then
        return true
    end
    self:showActions()
    return true
end

function Client:showRowNotice(row)
    local title = tostring(row and row.title or "")
    self.row_notice = "Not on the Scribe yet — " .. title
    InfoMessage:new { text = self.row_notice }:show()
    return true
end

function Client.onBackInner(self)
    return self:goBack()
end

function Client.goBackInner(self)
    if self.controller:back() then
        return true
    end
    UIManager:close(self)
    return true
end

local function guarded_call(client, handler, ...)
    local called, first, second = pcall(handler, client, ...)
    if not called then
        return client.controller:abort(first)
    end
    return first, second
end

function Client:runAction(action)
    return guarded_call(self, Client.runActionInner, action)
end

function Client:showQuestionActions()
    return guarded_call(self, Client.showQuestionActionsInner)
end

function Client:collectAnswers(task, index, selections)
    return guarded_call(self, Client.collectAnswersInner, task, index, selections)
end

function Client:showChoiceDialog(task, index, selections, selected)
    return guarded_call(self, Client.showChoiceDialogInner, task, index, selections, selected)
end

function Client:showActions()
    return guarded_call(self, Client.showActionsInner)
end

function Client:onTap(arg, ges)
    return guarded_call(self, Client.onTapInner, arg, ges)
end

function Client:onBack()
    return guarded_call(self, Client.onBackInner)
end

function Client:goBack()
    return guarded_call(self, Client.goBackInner)
end

function Client:abort()
    if self.aborted then
        return
    end
    self.aborted = true
    if self.plugin ~= nil then
        self.plugin.client = nil
    end
    UIManager:close(self)
    InfoMessage:new { text = "pi closed after an error" }:show()
end

function Client:onCloseWidget()
    self.controller:close()
    self.api:close()
    if self.text_widget ~= nil then
        self.text_widget:free()
        self.text_widget = nil
    end
    if self.header_widget ~= nil then
        self.header_widget:free()
        self.header_widget = nil
    end
    if self.framelog ~= nil then
        self.framelog:close()
    end
    self.plugin.client = nil
    UIManager:setDirty(nil, "full")
end

return Plugin
