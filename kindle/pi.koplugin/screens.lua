local api_module = require("api")
local chart_module = require("chart")
local render = require("render")

local screens = {}

screens.STATE_POLL_SECONDS = 15

local function deep_copy(value, seen)
    if type(value) ~= "table" then
        return value
    end
    seen = seen or {}
    if seen[value] then
        return seen[value]
    end
    local copy = {}
    seen[value] = copy
    for key, item in pairs(value) do
        copy[deep_copy(key, seen)] = deep_copy(item, seen)
    end
    return copy
end

local function state_tasks(snapshot)
    if snapshot ~= nil and type(snapshot.tasks) == "table"
        and type(snapshot.tasks.tasks) == "table" then
        return snapshot.tasks.tasks
    end
    return {}
end

local function find_task(snapshot, reference)
    local wanted = tostring(reference or "")
    if wanted == "" then
        return nil
    end
    for _, task in ipairs(state_tasks(snapshot)) do
        if task.id == wanted or render.short_id(task.id) == wanted then
            return task
        end
    end
    return nil
end

local function task_fields(task)
    if task == nil then
        return nil
    end
    local questions
    if task.questions ~= nil then
        questions = {
            id = task.questions.id,
            questions = {},
        }
        for _, question in ipairs(task.questions.questions or {}) do
            local options = {}
            for _, option in ipairs(question.options or {}) do
                options[#options + 1] = { value = option.value, label = option.label }
            end
            questions.questions[#questions.questions + 1] = {
                id = question.id,
                prompt = question.prompt,
                kind = question.kind,
                options = options,
            }
        end
    end
    return {
        id = task.id,
        title = task.title,
        status = task.status,
        project = task.project,
        planning = task.planning,
        blockedBy = task.blockedBy,
        createdAt = task.createdAt,
        body = task.body,
        attachments = task.attachments,
        questions = questions,
    }
end

local function ledger_fields(snapshot)
    local tasks = {}
    for _, task in ipairs(state_tasks(snapshot)) do
        if task.status ~= "done" then
            tasks[#tasks + 1] = {
                id = task.id,
                title = task.title,
                status = task.status,
                project = task.project,
                planning = task.planning,
                hasQuestion = task.questions ~= nil,
            }
        end
    end
    return tasks
end

local function message_fields(snapshot)
    local messages = {}
    for _, message in ipairs((snapshot and snapshot.messages) or {}) do
        local attachments = {}
        for _, attachment in ipairs(message.attachments or {}) do
            attachments[#attachments + 1] = attachment.id
        end
        local diagrams = {}
        for _, part in ipairs(message.parts or {}) do
            if part.kind == "diagram" and part.diagram ~= nil then
                diagrams[#diagrams + 1] = part.diagram.id
            end
        end
        messages[#messages + 1] = {
            id = message.id,
            role = message.role,
            text = message.text,
            order = message.order,
            steer = message.steer,
            isError = message.isError,
            pendingSend = message.pendingSend,
            attachments = attachments,
            diagrams = diagrams,
        }
    end
    return messages
end

local function activity_fields(snapshot)
    local items = {}
    for _, item in ipairs((snapshot and snapshot.activity) or {}) do
        items[#items + 1] = {
            kind = item.kind,
            name = item.name,
            text = item.text,
            isError = item.isError,
            pending = item.pending,
            jobLabel = item.kind == "job" and item.notice and item.notice.label or nil,
        }
    end
    return items
end

local function chat_fields(snapshot)
    return {
        run = snapshot and snapshot.run,
        runError = type(snapshot) == "table" and type(snapshot.runError) == "table"
            and snapshot.runError.message or nil,
        messages = message_fields(snapshot),
        activity = activity_fields(snapshot),
        taskIds = (function()
            local ids = {}
            for _, task in ipairs(state_tasks(snapshot)) do
                ids[#ids + 1] = task.id
            end
            return ids
        end)(),
    }
end

local function widget_fields(data)
    local widgets = {}
    for _, widget in ipairs((data and data.widgets) or {}) do
        local view = render.dashboard_view(widget, data)
        widgets[#widgets + 1] = {
            id = widget.id,
            title = widget.title,
            kind = widget.kind,
            height = widget.chart and widget.chart.height or nil,
            view = view,
        }
    end
    local sections = {}
    for _, section in ipairs((data and data.layout and data.layout.sections) or {}) do
        local slots = {}
        for _, slot in ipairs(section.widgets or {}) do
            slots[#slots + 1] = { id = slot.id }
        end
        sections[#sections + 1] = { title = section.title, widgets = slots }
    end
    return { widgets = widgets, sections = sections }
end

local function diagram_fields(diagram)
    if diagram == nil then
        return nil
    end
    return {
        id = diagram.id,
        title = diagram.title,
        format = diagram.format,
        revision = diagram.revision,
        source = diagram.source,
    }
end

local function open_diagram_action(_api, snapshot, arg)
    local diagram_id = type(arg) == "table" and arg.id or arg
    if diagram_id == nil then
        for _, message in ipairs((snapshot and snapshot.messages) or {}) do
            for _, part in ipairs(message.parts or {}) do
                if part.kind == "diagram" and part.diagram ~= nil then
                    diagram_id = part.diagram.id
                    break
                end
            end
            if diagram_id ~= nil then
                break
            end
        end
    end
    if diagram_id == nil then
        return { ok = false, error = "No diagram in the transcript" }
    end
    return { ok = true, next_screen = "diagram", params = { id = diagram_id } }
end

local function earlier_action(client, data)
    local before = data and data.from
    if before == nil then
        return { ok = false, error = "No earlier messages" }
    end
    local result = client:history(before)
    if not result.ok then
        return result
    end
    local history = result.data or {}
    local merged = deep_copy(data)
    local messages = {}
    for _, message in ipairs(history.messages or {}) do
        messages[#messages + 1] = message
    end
    for _, message in ipairs(merged.messages or {}) do
        messages[#messages + 1] = message
    end
    local activity = {}
    for _, item in ipairs(history.activity or {}) do
        activity[#activity + 1] = item
    end
    for _, item in ipairs(merged.activity or {}) do
        activity[#activity + 1] = item
    end
    merged.messages = messages
    merged.activity = activity
    merged.from = history.from
    merged.hasEarlier = history.hasEarlier
    return { ok = true, data = merged, replace = true }
end

local home_screen = {
    title = "pi",
    fetch = function(client)
        return client:state()
    end,
    fields = function(snapshot)
        return {
            run = snapshot.run,
            runError = type(snapshot) == "table" and type(snapshot.runError) == "table"
                and snapshot.runError.message or nil,
            tasks = ledger_fields(snapshot),
        }
    end,
    render = function(snapshot, _width)
        return render.home(snapshot)
    end,
    live = function(snapshot)
        return snapshot ~= nil and snapshot.run == "running"
    end,
    actions = function(_data)
        return {
            {
                id = "open_task",
                label = "Open task",
                run = function(_api, snapshot, arg)
                    local task = find_task(snapshot, arg)
                    if task == nil then
                        return { ok = false, error = "Task not found" }
                    end
                    return { ok = true, next_screen = "task", params = { id = task.id } }
                end,
            },
            {
                id = "create_task",
                label = "New task",
                run = function(client, _snapshot, arg)
                    return client:create_task(arg or {})
                end,
            },
            {
                id = "open_chat",
                label = "Chat",
                run = function()
                    return { ok = true, next_screen = "chat" }
                end,
            },
            {
                id = "open_stats",
                label = "Stats",
                run = function()
                    return { ok = true, next_screen = "stats" }
                end,
            },
            {
                id = "open_dashboard",
                label = "Dashboard",
                run = function()
                    return { ok = true, next_screen = "dashboard" }
                end,
            },
            {
                id = "open_events",
                label = "Events",
                run = function()
                    return { ok = true, next_screen = "events" }
                end,
            },
            {
                id = "open_activity",
                label = "Activity",
                run = function()
                    return { ok = true, next_screen = "activity" }
                end,
            },
        }
    end,
}

local chat_screen = {
    title = "chat",
    fetch = function(client)
        return client:state()
    end,
    fields = chat_fields,
    render = function(snapshot, width)
        return render.transcript(snapshot, width)
    end,
    live = function(snapshot)
        return snapshot ~= nil and snapshot.run == "running"
    end,
    actions = function(data)
        local actions = {
            {
                id = "send",
                label = "Send",
                run = function(client, snapshot, arg)
                    local text = type(arg) == "table" and arg.text or arg
                    local mode = type(arg) == "table" and arg.mode or nil
                    if mode == nil then
                        mode = snapshot ~= nil and snapshot.run == "running" and "steer" or "queue"
                    end
                    return client:send_message(text, mode)
                end,
            },
            {
                id = "earlier",
                label = "Earlier",
                run = earlier_action,
            },
            {
                id = "open_task",
                label = "Open task",
                run = function(_api, snapshot, arg)
                    local task = find_task(snapshot, arg)
                    if task == nil then
                        return { ok = false, error = "Task not found" }
                    end
                    return { ok = true, next_screen = "task", params = { id = task.id } }
                end,
            },
            {
                id = "open_diagram",
                label = "Diagram",
                run = open_diagram_action,
            },
        }
        if data ~= nil and data.run == "running" then
            actions[#actions + 1] = {
                id = "stop",
                label = "Stop",
                run = function(client)
                    return client:stop()
                end,
            }
        end
        return actions
    end,
}

local task_screen = {
    title = "task",
    fetch = function(client, params)
        local result = client:state()
        if not result.ok then
            return result
        end
        if find_task(result.data, params and params.id) == nil then
            return { ok = false, error = "Task not found" }
        end
        return result
    end,
    fields = function(snapshot, params)
        return task_fields(find_task(snapshot, params and params.id))
    end,
    render = function(snapshot, width, params)
        return render.task_card(find_task(snapshot, params and params.id), width)
    end,
    live = function(snapshot, params)
        local task = find_task(snapshot, params and params.id)
        if snapshot ~= nil and snapshot.run == "running" then
            return true
        end
        return task ~= nil and task.planning == true
    end,
    actions = function(data, params)
        local task = find_task(data, params and params.id)
        local actions = {}
        if task == nil then
            return actions
        end
        if task.status == "proposed" then
            actions[#actions + 1] = {
                id = "approve",
                label = "Approve",
                run = function(client)
                    return client:patch_task(task.id, { status = "open" })
                end,
            }
        end
        actions[#actions + 1] = {
            id = "toggle_status",
            label = "Toggle status",
            run = function(client, _snapshot, arg)
                local status = arg
                if status == nil then
                    status = task.status == "done" and "open" or "done"
                end
                return client:patch_task(task.id, { status = status })
            end,
        }
        actions[#actions + 1] = {
            id = "answer_question",
            label = "Answer",
            run = function(client, _snapshot, arg)
                if type(arg) ~= "table" or arg.setId == nil or arg.answers == nil then
                    return { ok = false, error = "An answer needs a question set and answers" }
                end
                return client:answer_questions(task.id, arg.setId, arg.answers)
            end,
        }
        actions[#actions + 1] = {
            id = "start_plan",
            label = "Plan",
            run = function(client, _snapshot, arg)
                local text = type(arg) == "table" and arg.text or arg
                return client:send_task_chat(task.id, text or "Plan this task.", "queue")
            end,
        }
        actions[#actions + 1] = {
            id = "open_plan_chat",
            label = "Plan chat",
            run = function()
                return { ok = true, next_screen = "plan_chat", params = { id = task.id } }
            end,
        }
        actions[#actions + 1] = {
            id = "view_attachment",
            label = "Image",
            ["local"] = function(controller, _snapshot, arg)
                local media_id = type(arg) == "table" and arg.id or arg
                if media_id == nil and task.attachments ~= nil and task.attachments[1] ~= nil then
                    media_id = task.attachments[1]
                end
                if media_id == nil then
                    return { ok = false, error = "No image on this task" }
                end
                local opened, open_error = screens.open_media(controller, media_id)
                if not opened then
                    return { ok = false, error = open_error or "Could not open the image" }
                end
                return { ok = true, no_refresh = true }
            end,
        }
        actions[#actions + 1] = {
            id = "open_document",
            label = "Open as document",
            ["local"] = function(controller)
                if controller.open_document == nil then
                    return { ok = false, error = "No document opener" }
                end
                return controller.open_document(task)
            end,
        }
        return actions
    end,
}

local plan_chat_screen = {
    title = "plan chat",
    fetch = function(client, params)
        return client:task_chat(params.id)
    end,
    fields = chat_fields,
    render = function(snapshot, width, params)
        return render.plan_chat(snapshot, width, params and params.id and { params.id } or nil)
    end,
    live = function(snapshot)
        return snapshot ~= nil and snapshot.run == "running"
    end,
    actions = function(_data, params)
        return {
            {
                id = "send",
                label = "Send",
                run = function(client, snapshot, arg)
                    local text = type(arg) == "table" and arg.text or arg
                    local mode = type(arg) == "table" and arg.mode or nil
                    if mode == nil then
                        mode = snapshot ~= nil and snapshot.run == "running" and "steer" or "queue"
                    end
                    return client:send_task_chat(params.id, text, mode)
                end,
            },
            {
                id = "open_task",
                label = "Task",
                run = function()
                    return { ok = true, next_screen = "task", params = { id = params.id } }
                end,
            },
            {
                id = "earlier",
                label = "Earlier",
                run = earlier_action,
            },
            {
                id = "open_diagram",
                label = "Diagram",
                run = open_diagram_action,
            },
        }
    end,
}

local dashboard_screen = {
    title = "dashboard",
    fetch = function(client)
        return client:dashboard()
    end,
    fields = widget_fields,
    render = function(data, width)
        return render.dashboard(data, width)
    end,
    live = function()
        return false
    end,
    actions = function()
        return {}
    end,
}

local stats_screen = {
    title = "stats",
    fetch = function(client)
        return client:dashboard()
    end,
    fields = widget_fields,
    render = function(data, width)
        return render.stats(data, width)
    end,
    live = function()
        return false
    end,
    actions = function()
        return {}
    end,
}

local events_screen = {
    title = "events",
    fetch = function(client)
        return client:state()
    end,
    fields = function(snapshot)
        local state = snapshot and snapshot.mcpEvents
        if state == nil then
            return nil
        end
        local events = {}
        for _, event in ipairs(state.events or {}) do
            events[#events + 1] = {
                timestamp = event.timestamp,
                server = event.server,
                name = event.name,
                summary = event.summary,
                replayed = event.replayed,
            }
        end
        local subscriptions = {}
        for _, subscription in ipairs(state.subscriptions or {}) do
            subscriptions[#subscriptions + 1] = {
                label = subscription.label or subscription.stableId,
                state = subscription.state,
            }
        end
        return {
            notice = state.notice,
            events = events,
            subscriptions = subscriptions,
            dropped = state.gap and state.gap.dropped or nil,
        }
    end,
    render = function(snapshot)
        return render.events(snapshot and snapshot.mcpEvents)
    end,
    live = function(snapshot)
        return snapshot ~= nil and snapshot.run == "running"
    end,
    actions = function()
        return {}
    end,
}

local activity_screen = {
    title = "activity",
    fetch = function(client)
        return client:state()
    end,
    fields = function(snapshot)
        local traces = {}
        local source = snapshot and snapshot.tasks and snapshot.tasks.activity
            and snapshot.tasks.activity.traces
        for task_id, trace in pairs(source or {}) do
            local measured = trace.measured or {}
            traces[task_id] = {
                runs = measured.runs,
                calls = measured.calls,
                tokens = measured.tokens,
            }
        end
        return {
            run = snapshot and snapshot.run,
            activity = activity_fields(snapshot),
            traces = traces,
        }
    end,
    render = function(snapshot, _width)
        return render.activity(snapshot)
    end,
    live = function(snapshot)
        return snapshot ~= nil and snapshot.run == "running"
    end,
    actions = function()
        return {}
    end,
}

local diagram_screen = {
    title = "diagram",
    fetch = function(client, params)
        return client:diagram(params.id)
    end,
    fields = function(diagram)
        return diagram_fields(diagram)
    end,
    render = function(diagram)
        return render.diagram(diagram)
    end,
    live = function()
        return false
    end,
    actions = function()
        return {}
    end,
}

screens.registry = {
    home = home_screen,
    chat = chat_screen,
    task = task_screen,
    plan_chat = plan_chat_screen,
    stats = stats_screen,
    dashboard = dashboard_screen,
    events = events_screen,
    activity = activity_screen,
    diagram = diagram_screen,
}

function screens.lines_digest(lines)
    local copy = {}
    for index = 1, #(lines or {}) do
        copy[index] = lines[index]
    end
    return api_module.digest(copy)
end

function screens.screen_digest(rendered, chart_height)
    local plots = {}
    for _, plot in ipairs(rendered.plots or {}) do
        plots[#plots + 1] = {
            id = plot.id,
            digest = screens.plot_digest(plot.view, chart_height),
        }
    end
    local lines = {}
    for index = 1, #(rendered.lines or {}) do
        lines[index] = rendered.lines[index]
    end
    return api_module.digest({ lines = lines, plots = plots })
end

function screens.plot_digest(view, chart_height)
    if type(view) ~= "table" then
        return api_module.digest({ height = chart_height })
    end
    if type(view.series) == "table" and #view.series > 0 then
        local series = {}
        for _, item in ipairs(view.series) do
            if type(item) == "table" then
                series[#series + 1] = {
                    key = item.key,
                    label = item.label,
                    points = item.points,
                }
            end
        end
        return api_module.digest({ series = series, height = chart_height })
    end
    return api_module.digest({ points = view.points, height = chart_height })
end

function screens.build_answers(question_set, selections)
    local answers = {}
    for _, question in ipairs((question_set and question_set.questions) or {}) do
        local selection = (selections or {})[question.id] or {}
        local values = selection.values or {}
        local text = selection.text or ""
        if question.kind == "text" then
            values = {}
            if tostring(text):match("^%s*$") ~= nil then
                return nil, "Answer every question before sending"
            end
        elseif #values == 0 then
            return nil, "Answer every question before sending"
        end
        answers[#answers + 1] = { id = question.id, values = values, text = text }
    end
    if #answers == 0 then
        return nil, "There is no question to answer"
    end
    return answers
end

local function normalize(rendered)
    if type(rendered) == "table" and rendered.lines ~= nil then
        return { lines = rendered.lines, plots = rendered.plots or {} }
    end
    return { lines = rendered or {}, plots = {} }
end

local function append_error(lines, message)
    local updated = {}
    for _, line in ipairs(lines or {}) do
        updated[#updated + 1] = line
    end
    updated[#updated + 1] = ""
    updated[#updated + 1] = "error: " .. tostring(message)
    updated.refs = lines and lines.refs or nil
    return updated
end

function screens.diff_region(previous, current, line_height, width)
    local height = line_height or 20
    local first
    local limit = math.max(#(previous or {}), #(current or {}))
    for index = 1, limit do
        if (previous or {})[index] ~= (current or {})[index] then
            first = index
            break
        end
    end
    if first == nil then
        return nil
    end
    return {
        x = 0,
        y = (first - 1) * height,
        w = tonumber(width) or 0,
        h = (limit - first + 1) * height,
    }
end

local controller = {}
screens.controller = controller

function screens.create(options)
    local settings = options or {}
    local self = {
        api = settings.api,
        paint = settings.paint or function() end,
        paint_chart = settings.paint_chart or function() end,
        set_dirty = settings.set_dirty or function() end,
        view_media = settings.view_media,
        open_document = settings.open_document,
        retain_charts = settings.retain_charts or function() end,
        schedule = settings.schedule or function() end,
        unschedule = settings.unschedule or function() end,
        timers = settings.timers or {},
        log = settings.log,
        now = settings.now or function()
            return os.time()
        end,
        on_fatal = settings.on_fatal or function() end,
        interval = tonumber(settings.interval) or screens.STATE_POLL_SECONDS,
        width = settings.width,
        wrap_width = tonumber(settings.wrap_width) or settings.width,
        viewport_height = tonumber(settings.viewport_height),
        chart_height = tonumber(settings.chart_height) or 120,
        line_height = tonumber(settings.line_height) or 20,
        registry = settings.registry or screens.registry,
        stack = {},
        frame_count = 0,
        chart_payload = {},
        aborted = false,
    }
    self.paint_count = 0
    self.chart_paint_count = 0
    self.plot_digests = settings.plot_digests or {}
    if self.api ~= nil and type(self.api.set_log) == "function" then
        self.api:set_log(self.log)
    end
    return setmetatable(self, { __index = controller })
end

function controller:log_screen(phase, screen, reason)
    if self.log ~= nil then
        pcall(self.log.screen_line, self.log, phase, screen, reason)
    end
end

function controller:stop_timer()
    if self.timers == nil then
        return
    end
    for index = #self.timers, 1, -1 do
        local callback = self.timers[index]
        self.timers[index] = nil
        self.unschedule(callback)
    end
end

function controller:arm()
    local live = false
    if self.screen ~= nil and self.screen.live ~= nil and self.data ~= nil then
        live = self.screen.live(self.data, self.params) == true
    end
    if not live then
        self:stop_timer()
        return
    end
    if #self.timers > 0 then
        return
    end
    local callback
    callback = function()
        for index = #self.timers, 1, -1 do
            if self.timers[index] == callback then
                table.remove(self.timers, index)
            end
        end
        self.unschedule(callback)
        if self.closed then
            return
        end
        self:refresh()
    end
    self.timers[1] = callback
    self.schedule(self.interval, callback)
end

function controller:paint_result(rendered, mode, region)
    self.paint_count = self.paint_count + 1
    self.frame_count = self.frame_count + 1
    local started = self.now()
    local painted, paint_error = pcall(self.paint, rendered.lines, {
        mode = mode,
        region = region,
        title = self.screen and self.screen.title or "",
    })
    if not painted then
        return self:abort(paint_error)
    end
    local next_digests = {}
    local plot_keys = {}
    local chart_painted = false
    local total_chart_height = 0
    for _, plot in ipairs(rendered.plots or {}) do
        total_chart_height = total_chart_height + self.chart_height
        local key = tostring(self.name or "") .. ":" .. tostring(plot.id or (#next_digests + 1))
        plot_keys[#plot_keys + 1] = key
        local digest = screens.plot_digest(plot.view, self.chart_height)
        next_digests[key] = digest
        if self.plot_digests[key] ~= digest then
            self.chart_paint_count = self.chart_paint_count + 1
            chart_painted = true
            plot.screen_key = key
            local chart_called, buffer = pcall(self.paint_chart, plot, {
                mode = mode,
                width = self.width,
                height = self.chart_height,
            })
            if not chart_called then
                return self:abort(buffer)
            end
            local measured = chart_module.payload_bytes(buffer)
            if measured == 0 then
                measured = chart_module.payload_bytes({
                    width = self.width,
                    height = self.chart_height,
                })
            end
            self.chart_payload[key] = measured
        elseif self.chart_payload[key] == nil then
            self.chart_payload[key] = chart_module.payload_bytes({
                width = self.width,
                height = self.chart_height,
            })
        end
    end
    local live_keys = {}
    for _, key in ipairs(plot_keys) do
        live_keys[key] = true
    end
    for key in pairs(self.chart_payload) do
        if not live_keys[key] then
            self.chart_payload[key] = nil
        end
    end
    for key, digest in pairs(next_digests) do
        self.plot_digests[key] = digest
    end
    self.retain_charts(plot_keys)
    local line_height = self.line_height or 20
    local current_band
    if total_chart_height > 0 then
        local band_y = (self.viewport_height
            or ((#(rendered.lines or {})) * line_height + total_chart_height))
            - total_chart_height - line_height
        if band_y < 0 then
            band_y = 0
        end
        current_band = { top = band_y, bottom = band_y + total_chart_height + line_height }
    end
    local previous_band = self.chart_band
    local removed = previous_band ~= nil
        and (#(rendered.plots or {}) < (self.chart_plot_count or 0)
            or total_chart_height < (self.chart_total_height or 0))
    if mode == "partial" then
        if region == nil then
            region = { x = 0, y = 0, w = self.width, h = self.line_height }
        end
        region.x = region.x or 0
        region.y = region.y or 0
        region.w = region.w or self.width
        region.h = region.h or self.line_height
        local bands = {}
        if chart_painted and current_band ~= nil then
            bands[#bands + 1] = current_band
        end
        if removed then
            bands[#bands + 1] = previous_band
            if current_band ~= nil then
                bands[#bands + 1] = current_band
            end
        end
        for _, band in ipairs(bands) do
            local top = math.min(band.top, region.y)
            local bottom = math.max(band.bottom, region.y + region.h)
            region = {
                x = 0,
                y = top,
                w = self.width,
                h = bottom - top,
            }
        end
    end
    self.chart_band = current_band
    self.chart_plot_count = #(rendered.plots or {})
    self.chart_total_height = total_chart_height
    local dirtied, dirty_error = pcall(self.set_dirty, mode, region)
    if not dirtied then
        return self:abort(dirty_error)
    end
    local payload_bytes = #table.concat(rendered.lines or {}, "\n")
    for _, key in ipairs(plot_keys) do
        payload_bytes = payload_bytes + (self.chart_payload[key] or 0)
    end
    if self.log ~= nil then
        pcall(self.log.frame, self.log, self.name, self.frame_count, started, payload_bytes)
    end
    return true
end

function controller:open(name, params)
    return self:open_screen(name, params, true, "open")
end

function controller:open_screen(name, params, push, reason)
    local screen = self.registry[name]
    if screen == nil then
        return false, "Unknown screen"
    end
    self:stop_timer()
    local transition = reason or "open"
    if self.name ~= nil then
        self:log_screen("leave", self.name, transition)
    end
    if push and self.name ~= nil then
        self.stack[#self.stack + 1] = { name = self.name, params = self.params }
    end
    self.closed = false
    self.name = name
    self.params = params or {}
    self.screen = screen
    self:log_screen("enter", name, transition)
    self.error = nil
    self.data = nil
    self.lines = {}
    self.plots = {}
    self.digest = nil
    local fetched, result = pcall(screen.fetch, self.api, self.params)
    if not fetched then
        return self:abort(result)
    end
    if type(result) ~= "table" then
        return self:abort("Screen fetch returned no result")
    end
    if not result.ok then
        self.error = result.error or "Request failed"
        self.lines = { screen.title or name, "", "error: " .. tostring(self.error) }
        if not self:paint_result({ lines = self.lines, plots = {} }, "full", nil) then
            return false, "client closed"
        end
        self:arm()
        return false, self.error
    end
    self.data = result.data
    local rendered_ok, rendered = pcall(screen.render, self.data, self.wrap_width, self.params)
    if not rendered_ok then
        return self:abort(rendered)
    end
    rendered = normalize(rendered)
    self.lines = rendered.lines
    self.plots = rendered.plots
    self.digest = screens.screen_digest(rendered, self.chart_height)
    if not self:paint_result(rendered, "full", nil) then
        return false, "client closed"
    end
    self:arm()
    return true
end

function controller:refresh()
    if self.screen == nil then
        return false
    end
    local fetched, result = pcall(self.screen.fetch, self.api, self.params)
    if not fetched then
        return self:abort(result)
    end
    if type(result) ~= "table" then
        return self:abort("Screen fetch returned no result")
    end
    if not result.ok then
        local message = result.error or "Request failed"
        if self.error ~= message then
            local previous = self.lines
            self.error = message
            self.lines = append_error(previous, message)
            if not self:paint_result({ lines = self.lines, plots = self.plots }, "partial",
                screens.diff_region(previous, self.lines, self.line_height, self.width)) then
                return false, "client closed"
            end
        end
        self:stop_timer()
        return false
    end
    local previous_lines = self.lines
    local previous_error = self.error
    self.error = nil
    self.data = result.data
    local rendered_ok, rendered = pcall(self.screen.render, self.data, self.wrap_width, self.params)
    if not rendered_ok then
        return self:abort(rendered)
    end
    rendered = normalize(rendered)
    local digest = screens.screen_digest(rendered, self.chart_height)
    if digest ~= self.digest or previous_error ~= nil then
        self.lines = rendered.lines
        self.plots = rendered.plots
        self.digest = digest
        if not self:paint_result(rendered, "partial",
            screens.diff_region(previous_lines, self.lines, self.line_height, self.width)) then
            return false, "client closed"
        end
    end
    self:arm()
    return true
end

function controller:actions()
    if self.screen == nil or self.screen.actions == nil then
        return {}
    end
    return self.screen.actions(self.data, self.params)
end

local function run_action(self, action_id, arg)
    if self.screen == nil then
        return false, "No screen"
    end
    local action
    for _, candidate in ipairs(self:actions()) do
        if candidate.id == action_id then
            action = candidate
            break
        end
    end
    if action == nil then
        return false, "Unknown action"
    end
    local result
    if action["local"] ~= nil then
        result = action["local"](self, self.data, arg)
    else
        result = action.run(self.api, self.data, arg)
    end
    result = result or { ok = false, error = "Action failed" }
    if not result.ok then
        local message = result.error or "Action failed"
        if self.error ~= message then
            local previous = self.lines
            self.error = message
            self.lines = append_error(previous, message)
            if not self:paint_result({ lines = self.lines, plots = self.plots }, "partial",
                screens.diff_region(previous, self.lines, self.line_height, self.width)) then
                return false, "client closed"
            end
        end
        return false, message
    end
    if result.no_refresh then
        return true
    end
    if result.replace and result.data ~= nil then
        local previous = self.lines
        self.data = result.data
        local rendered_ok, rendered = pcall(self.screen.render, self.data, self.wrap_width, self.params)
        if not rendered_ok then
            return self:abort(rendered)
        end
        rendered = normalize(rendered)
        self.lines = rendered.lines
        self.plots = rendered.plots
        self.digest = screens.screen_digest(rendered, self.chart_height)
        if not self:paint_result(rendered, "partial",
            screens.diff_region(previous, self.lines, self.line_height, self.width)) then
            return false, "client closed"
        end
        self:arm()
        return true
    end
    if result.next_screen ~= nil then
        return self:open_screen(result.next_screen, result.params, true, "action")
    end
    return self:refresh()
end

function controller:act(action_id, arg)
    local called, ok, problem = pcall(run_action, self, action_id, arg)
    if not called then
        return self:abort(ok)
    end
    return ok, problem
end

function controller:back()
    local previous = table.remove(self.stack, #self.stack)
    if previous == nil then
        return false
    end
    return self:open_screen(previous.name, previous.params, false, "back")
end

function controller:abort(message)
    if self.aborted then
        return false, "client closed"
    end
    self.aborted = true
    local screen = self.name or "unknown"
    if self.log ~= nil then
        pcall(self.log.abort_line, self.log, screen)
    end
    self:close()
    pcall(self.on_fatal, screen, message)
    return false, "client closed"
end

function controller:close()
    if self.name ~= nil then
        self:log_screen("leave", self.name, "close")
    end
    self.closed = true
    self:stop_timer()
    for index = #self.stack, 1, -1 do
        self.stack[index] = nil
    end
    self.chart_payload = {}
    self.name = nil
    self.params = nil
    self.screen = nil
    self.data = nil
    self.lines = {}
    self.plots = {}
    self.digest = nil
    self.error = nil
end

function screens.open_media(controller_instance, media_id)
    local result = controller_instance.api:media(media_id)
    if not result.ok then
        return false, result.error or "Request failed"
    end
    if controller_instance.view_media ~= nil then
        local shown = controller_instance.view_media(result.data, media_id, result.ext)
        if shown == false then
            return false, "This attachment is not an image KOReader can open"
        end
    end
    return true
end

return screens
