local chart = require("chart")

local render = {}

local function trim(text)
    if text == nil then
        return ""
    end
    return (tostring(text):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function split_lines(text)
    local lines = {}
    local value = tostring(text or "")
    if value == "" then
        return lines
    end
    for line in (value .. "\n"):gmatch("(.-)\n") do
        lines[#lines + 1] = line
    end
    return lines
end

local function strip_inline(text)
    local value = tostring(text or "")
    value = value:gsub("!%[([^%]]*)%]%([^%)]*%)", "%1")
    value = value:gsub("%[([^%]]*)%]%([^%)]*%)", "%1")
    value = value:gsub("<([^>]+)>", "%1")
    value = value:gsub("`([^`]*)`", "%1")
    value = value:gsub("%*%*(.-)%*%*", "%1")
    value = value:gsub("__(.-)__", "%1")
    value = value:gsub("~~(.-)~~", "%1")
    value = value:gsub("%*(.-)%*", "%1")
    value = value:gsub("_(.-)_", "%1")
    value = value:gsub("`", "")
    value = value:gsub("|", " ")
    value = value:gsub("#", "")
    return trim(value)
end

local function wrap_line(text, width)
    local result = {}
    local value = text
    if width == nil or width <= 0 then
        result[#result + 1] = value
        return result
    end
    while #value > width do
        local cut = width
        while cut > 1 and value:sub(cut, cut) ~= " " do
            cut = cut - 1
        end
        if cut <= 1 then
            cut = width
        end
        result[#result + 1] = trim(value:sub(1, cut))
        value = trim(value:sub(cut + 1))
    end
    if value ~= "" or #result == 0 then
        result[#result + 1] = value
    end
    return result
end

local function append_wrapped(lines, text, width)
    for _, line in ipairs(wrap_line(text, width)) do
        lines[#lines + 1] = line
    end
end

function render.wrap(text, width)
    return wrap_line(tostring(text or ""), width)
end

function render.markdown(text, width)
    local lines = {}
    local fenced = false
    local raw_lines = split_lines(text)
    for _, raw in ipairs(raw_lines) do
        if raw:match("^%s*```") then
            fenced = not fenced
        elseif fenced then
            local code = raw:gsub("`", ""):gsub("%*%*", ""):gsub("#", ""):gsub("|", "")
            code = code:gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", "")
            append_wrapped(lines, "  " .. code, width)
        else
            local table_separator = raw:match("^%s*|?%s*:?%-+:?%s*|") or raw:match("^%s*%-%-%-+%s*$")
            local lines_with_pipes = raw:find("|", 1, true) ~= nil
            local heading = raw:match("^%s*#+%s*(.*)$")
            local bullet = raw:match("^%s*[%-%+%*]%s+(.*)$")
            local ordered, ordered_text = raw:match("^%s*(%d+)[%.%)]%s+(.*)$")
            local quote = raw:match("^%s*>%s?(.*)$")
            if table_separator then
                lines[#lines + 1] = nil
            elseif lines_with_pipes then
                local cells = {}
                for cell in (raw .. "|"):gmatch("(.-)|") do
                    local cleaned = strip_inline(cell)
                    if cleaned ~= "" then
                        cells[#cells + 1] = cleaned
                    end
                end
                append_wrapped(lines, table.concat(cells, "  "), width)
            elseif heading ~= nil then
                append_wrapped(lines, strip_inline(heading), width)
            elseif ordered ~= nil then
                append_wrapped(lines, ordered .. ". " .. strip_inline(ordered_text), width)
            elseif bullet ~= nil then
                append_wrapped(lines, "  " .. strip_inline(bullet), width)
            elseif quote ~= nil then
                append_wrapped(lines, strip_inline(quote), width)
            else
                append_wrapped(lines, strip_inline(raw), width)
            end
        end
    end
    return lines
end

function render.status_word(run)
    local word = tostring(run or "idle")
    if word == "running" then
        return "running"
    end
    if word == "interrupted" then
        return "interrupted"
    end
    return "idle"
end

function render.short_id(id)
    local value = tostring(id or "")
    return value:sub(1, 4)
end

local function task_list(snapshot)
    if snapshot ~= nil and type(snapshot.tasks) == "table"
        and type(snapshot.tasks.tasks) == "table" then
        return snapshot.tasks.tasks
    end
    return {}
end

local function task_map(tasks)
    local map = {}
    for _, task in ipairs(tasks) do
        if task.id ~= nil then
            map[task.id] = render.short_id(task.id)
        end
    end
    return map
end

local function utf8_length(text)
    local count = 0
    for _ in tostring(text or ""):gmatch("[%z\1-\127\194-\244][\128-\191]*") do
        count = count + 1
    end
    return count
end

local function utf8_prefix(text, columns)
    if columns <= 0 then
        return ""
    end
    local parts = {}
    local count = 0
    for character in tostring(text or ""):gmatch("[%z\1-\127\194-\244][\128-\191]*") do
        if count >= columns then
            break
        end
        parts[#parts + 1] = character
        count = count + 1
    end
    return table.concat(parts)
end

local function fit_title(text, columns)
    local value = tostring(text or "")
    if columns == nil or columns <= 0 then
        return "…"
    end
    if utf8_length(value) <= columns then
        return value
    end
    return utf8_prefix(value, columns - 1) .. "…"
end

local function live_blocker(task, by_id)
    for _, id in ipairs(task.blockedBy or {}) do
        local target = by_id[id]
        if target ~= nil and target.status ~= "done" and target.status ~= "backlog"
            and target.status ~= "proposed" then
            return true
        end
    end
    return false
end

local function task_status_word(task, by_id)
    if task.status == "done" then
        return "Done"
    end
    if task.planning or task.status == "planning" then
        return "Draft"
    end
    if task.status == "proposed" then
        return "Proposed"
    end
    if task.status == "backlog" then
        return "Backlog"
    end
    if task.status == "working" then
        return "Working"
    end
    if live_blocker(task, by_id) then
        return "Blocked"
    end
    if task.lastWorkedAt ~= nil and task.releasedAt == nil then
        return "Working"
    end
    return "Open"
end

function render.task_rows(snapshot, columns)
    local tasks = task_list(snapshot)
    local by_id = {}
    for _, task in ipairs(tasks) do
        if task.id ~= nil then
            by_id[task.id] = task
        end
    end
    local named = {}
    local groups = {}
    local loose = {}
    local done = {}
    for _, task in ipairs(tasks) do
        if task.status == "done" then
            done[#done + 1] = task
        else
            local project = task.project
            if project == nil or project == "" then
                loose[#loose + 1] = task
            else
                local key = tostring(project):lower()
                local group = groups[key]
                if group == nil then
                    group = { name = tostring(project), key = key, tasks = {} }
                    groups[key] = group
                    named[#named + 1] = group
                end
                group.tasks[#group.tasks + 1] = task
            end
        end
    end
    table.sort(named, function(left, right)
        if left.key == right.key then
            return left.name < right.name
        end
        return left.key < right.key
    end)
    local ordered = {}
    for _, group in ipairs(named) do
        ordered[#ordered + 1] = group
    end
    if #loose > 0 then
        ordered[#ordered + 1] = { name = "no project", tasks = loose }
    end
    if #done > 0 then
        ordered[#ordered + 1] = { name = "Done", tasks = done }
    end
    local budget = (tonumber(columns) or 80) - 8
    if budget < 1 then
        budget = 1
    end
    local lines = {}
    local rows = {}
    for _, group in ipairs(ordered) do
        lines[#lines + 1] = group.name
        for index, task in ipairs(group.tasks) do
            local title = strip_inline(task.title or "")
            local status = task_status_word(task, by_id)
            local fitted = fit_title(title, budget)
            local row = {
                status = status,
                title = title,
                text = fitted,
                line = status .. "  " .. fitted,
                group = group.name,
                group_start = index == 1,
                done = task.status == "done",
            }
            rows[#rows + 1] = row
            lines[#lines + 1] = row.line
        end
    end
    if #lines == 0 then
        lines[1] = "no tasks"
    end
    return { lines = lines, rows = rows }
end

local function activity_label(item)
    if item.kind == "tool" then
        local suffix = item.pending and " ..." or " done"
        if item.isError then
            suffix = " failed"
        end
        return "tool " .. tostring(item.name or "") .. suffix
    end
    if item.kind == "thinking" then
        return "thinking " .. trim(item.text or "")
    end
    if item.kind == "job" then
        local label = "job"
        if item.notice ~= nil and item.notice.label ~= nil then
            label = "job " .. tostring(item.notice.label)
        end
        return label
    end
    return "activity"
end

local function has_token(text, token)
    local start = 1
    while true do
        local found = text:find(token, start, true)
        if found == nil then
            return false
        end
        local before = found == 1 and "" or text:sub(found - 1, found - 1)
        local after = text:sub(found + #token, found + #token)
        if before:match("%w") == nil and after:match("%w") == nil then
            return true
        end
        start = found + #token
    end
end

function render.transcript(snapshot, width, known_ids)
    local lines = {}
    local refs = {}
    lines.refs = refs
    local tasks = task_list(snapshot)
    local short = task_map(tasks)
    for _, task_id in ipairs(known_ids or {}) do
        if task_id ~= nil then
            short[task_id] = render.short_id(task_id)
        end
    end
    local items = {}
    for _, message in ipairs((snapshot and snapshot.messages) or {}) do
        items[#items + 1] = { order = message.order or 0, message = message }
    end
    for _, item in ipairs((snapshot and snapshot.activity) or {}) do
        items[#items + 1] = { order = item.order or 0, activity = item }
    end
    table.sort(items, function(left, right)
        return left.order < right.order
    end)
    for _, entry in ipairs(items) do
        local message = entry.message
        if message ~= nil then
            local speaker = message.role or "notice"
            if speaker == "user" then
                speaker = "you"
            elseif speaker == "assistant" then
                speaker = "pi"
            elseif speaker == "system" then
                speaker = "notice"
            end
            if message.steer then
                speaker = "steer"
            end
            if message.isError then
                speaker = "error"
            end
            local body = tostring(message.text or "")
            for full, short_id in pairs(short) do
                if body:find(full, 1, true) ~= nil then
                    body = body:gsub(full, short_id)
                    refs[#refs + 1] = full
                elseif has_token(body, short_id) then
                    refs[#refs + 1] = full
                end
            end
            local body_lines = render.markdown(body, width)
            if #body_lines == 0 then
                body_lines = { "" }
            end
            lines[#lines + 1] = speaker .. ": " .. body_lines[1]
            for index = 2, #body_lines do
                lines[#lines + 1] = "  " .. body_lines[index]
            end
            if message.pendingSend then
                lines[#lines + 1] = "  (sending)"
            end
            for _, attachment in ipairs(message.attachments or {}) do
                lines[#lines + 1] = "  [image " .. tostring(attachment.id) .. "]"
            end
            for _, part in ipairs(message.parts or {}) do
                if part.kind == "diagram" and part.diagram ~= nil then
                    lines[#lines + 1] = "  [diagram " .. tostring(part.diagram.id) .. "]"
                end
            end
        else
            local item = entry.activity
            local label = activity_label(item)
            local line = label
            if item.taskId ~= nil then
                local full_id = item.taskId
                if short[full_id] == nil then
                    for candidate, short_id in pairs(short) do
                        if short_id == full_id then
                            full_id = candidate
                            break
                        end
                    end
                end
                line = line .. " [" .. render.short_id(full_id) .. "]"
                refs[#refs + 1] = full_id
            end
            if item.isError and item.output ~= nil and trim(item.output) ~= "" then
                line = line .. ": " .. trim(item.output)
            end
            append_wrapped(lines, line, width)
        end
    end
    if #lines == 0 then
        lines[1] = "no messages"
    end
    if snapshot ~= nil and type(snapshot.runError) == "table"
        and snapshot.runError.message ~= nil then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "error: " .. tostring(snapshot.runError.message)
    end
    return lines
end

function render.plan_chat(snapshot, width, known_ids)
    local lines = { "plan chat", "run: " .. render.status_word(snapshot and snapshot.run), "" }
    local transcript = render.transcript(snapshot, width, known_ids)
    lines.refs = transcript.refs
    for _, line in ipairs(transcript) do
        lines[#lines + 1] = line
    end
    return lines
end

local function render_question_set(question_set, lines, width)
    if question_set == nil then
        return
    end
    lines[#lines + 1] = ""
    lines[#lines + 1] = "questions " .. tostring(question_set.id or "")
    for index, question in ipairs(question_set.questions or {}) do
        append_wrapped(lines, tostring(index) .. ". " .. tostring(question.prompt or ""), width)
        for option_index, option in ipairs(question.options or {}) do
            append_wrapped(
                lines,
                "   " .. tostring(option_index) .. ") " .. tostring(option.label or "")
                    .. " [" .. tostring(option.value or "") .. "]",
                width
            )
        end
    end
end

function render.task_card(task, width)
    if task == nil then
        return { "task", "", "error: task not found" }
    end
    local lines = {
        strip_inline(task.title or "task"),
        "id: " .. render.short_id(task.id),
        "status: " .. tostring(task.status or "open"),
    }
    if task.project ~= nil and task.project ~= "" then
        lines[#lines + 1] = "project: " .. tostring(task.project)
    end
    if task.planning then
        lines[#lines + 1] = "planning: yes"
    end
    if task.blockedBy ~= nil and #task.blockedBy > 0 then
        local ids = {}
        for _, id in ipairs(task.blockedBy) do
            ids[#ids + 1] = render.short_id(id)
        end
        lines[#lines + 1] = "blocked by: " .. table.concat(ids, ", ")
    end
    if task.createdAt ~= nil then
        lines[#lines + 1] = "created: " .. tostring(task.createdAt)
    end
    if task.body ~= nil and trim(task.body) ~= "" then
        lines[#lines + 1] = ""
        for _, line in ipairs(render.markdown(task.body, width)) do
            lines[#lines + 1] = line
        end
    end
    for _, media_id in ipairs(task.attachments or {}) do
        lines[#lines + 1] = "image " .. tostring(media_id)
    end
    render_question_set(task.questions, lines, width)
    return lines
end

function render.task_document(task, width)
    if task == nil then
        return { "task", "", "error: task not found" }
    end
    local lines = { strip_inline(task.title or "task"), "" }
    if task.body ~= nil and trim(task.body) ~= "" then
        for _, line in ipairs(render.markdown(task.body, width)) do
            lines[#lines + 1] = line
        end
    else
        lines[#lines + 1] = "No body."
    end
    return lines
end

function render.widget(view)
    if type(view) ~= "table" then
        return { "error: no value" }
    end
    if view.error ~= nil then
        return { "error: " .. tostring(view.error) }
    end
    local lines = {}
    local kind = view.kind
    if kind == "stat" then
        local value = tostring(view.value or "")
        if view.unit ~= nil and view.unit ~= "" then
            value = value .. " " .. tostring(view.unit)
        end
        lines[#lines + 1] = value
        if view.label ~= nil then
            lines[#lines + 1] = tostring(view.label)
        end
        if view.delta ~= nil then
            lines[#lines + 1] = "delta " .. tostring(view.delta)
        end
        if view.progress ~= nil then
            lines[#lines + 1] = "progress " .. tostring(math.floor(view.progress + 0.5)) .. "%"
        end
    elseif kind == "list" then
        for _, item in ipairs(view.items or {}) do
            local line = tostring(item.label or "")
            if item.value ~= nil and item.value ~= "" then
                line = line .. ": " .. tostring(item.value)
            end
            lines[#lines + 1] = line
        end
        if #lines == 0 then
            lines[1] = tostring(view.empty or "empty")
        end
    elseif kind == "table" then
        if view.columns ~= nil and #view.columns > 0 then
            lines[#lines + 1] = table.concat(view.columns, "  ")
        end
        for _, row in ipairs(view.rows or {}) do
            lines[#lines + 1] = table.concat(row, "  ")
        end
        if #lines == 0 then
            lines[1] = tostring(view.empty or "empty")
        end
    elseif kind == "status" then
        for _, item in ipairs(view.items or {}) do
            local line = tostring(item.label or "") .. ": " .. tostring(item.state or "")
            if item.detail ~= nil and item.detail ~= "" then
                line = line .. " " .. tostring(item.detail)
            end
            lines[#lines + 1] = line
        end
        if #lines == 0 then
            lines[1] = tostring(view.empty or "empty")
        end
    elseif kind == "markdown" then
        lines = render.markdown(view.text or "")
        if #lines == 0 then
            lines[1] = "empty"
        end
    elseif kind == "sparkline" then
        if view.label ~= nil then
            lines[#lines + 1] = tostring(view.label)
        end
        if view.value ~= nil then
            lines[#lines + 1] = tostring(view.value)
        end
        local series = type(view.series) == "table" and view.series or {}
        if #series == 0 and type(view.points) == "table" then
            series = { { key = "value", points = view.points } }
        end
        for _, item in ipairs(series) do
            if type(item) == "table" then
                local points = type(item.points) == "table" and item.points or {}
                local last
                local count = 0
                for key in pairs(points) do
                    if type(key) == "number" and key > count and key == math.floor(key) then
                        count = key
                    end
                end
                for index = 1, count do
                    local point = points[index]
                    local point_kind = type(point)
                    if point_kind == "string" or point_kind == "number"
                        or point_kind == "boolean" then
                        last = point
                    end
                end
                local line = tostring(item.label or item.key or "series")
                if last ~= nil then
                    line = line .. ": " .. tostring(last)
                end
                lines[#lines + 1] = line
            end
        end
        if #lines == 0 then
            lines[1] = "no data"
        end
    else
        lines[1] = "error: unknown widget " .. tostring(kind)
    end
    return lines
end

function render.dashboard_view(widget, data)
    local values = data and data.values
    if type(values) ~= "table" or type(widget) ~= "table" then
        return { error = "no value in the dashboard payload" }
    end
    local value = values[widget.id]
    if type(value) ~= "table" then
        return { error = "no value in the dashboard payload" }
    end
    if type(value.error) == "string" then
        return { error = tostring(value.error) }
    end
    if type(value.view) == "table" then
        return value.view
    end
    return { error = "no resolved view in the dashboard payload" }
end

local function widget_index(data)
    local by_id = {}
    for _, widget in ipairs((data and data.widgets) or {}) do
        if widget.id ~= nil then
            by_id[widget.id] = widget
        end
    end
    return by_id
end

function render.dashboard(data, _width)
    local lines = { "dashboard" }
    local plots = {}
    local by_id = widget_index(data)
    local sections = (data and data.layout and data.layout.sections) or {}
    local seen = {}
    for _, section in ipairs(sections) do
        if section.title ~= nil and section.title ~= "" then
            lines[#lines + 1] = ""
            lines[#lines + 1] = tostring(section.title)
        end
        for _, slot in ipairs(section.widgets or {}) do
            local widget = by_id[slot.id]
            if widget ~= nil then
                seen[slot.id] = true
                lines[#lines + 1] = ""
                lines[#lines + 1] = tostring(widget.title or widget.id)
                local view = render.dashboard_view(widget, data)
                for _, line in ipairs(render.widget(view)) do
                    lines[#lines + 1] = "  " .. line
                end
                if type(view) == "table" and view.kind == "sparkline" and view.error == nil then
                    local height = widget.chart and widget.chart.height or 80
                    local ticks = chart.ticks(view, height)
                    local labels = {}
                    for _, tick in ipairs(ticks.y) do
                        labels[#labels + 1] = tick.text
                    end
                    if #labels > 0 then
                        lines[#lines + 1] = "  axis " .. table.concat(labels, " .. ")
                    end
                    plots[#plots + 1] = {
                        id = widget.id,
                        title = widget.title or widget.id,
                        view = view,
                        height = widget.chart and widget.chart.height or nil,
                    }
                end
            end
        end
    end
    for _, widget in ipairs((data and data.widgets) or {}) do
        if not seen[widget.id] then
            lines[#lines + 1] = ""
            lines[#lines + 1] = tostring(widget.title or widget.id)
            local view = render.dashboard_view(widget, data)
            for _, line in ipairs(render.widget(view)) do
                lines[#lines + 1] = "  " .. line
            end
            if type(view) == "table" and view.kind == "sparkline" and view.error == nil then
                local height = widget.chart and widget.chart.height or 80
                local ticks = chart.ticks(view, height)
                local labels = {}
                for _, tick in ipairs(ticks.y) do
                    labels[#labels + 1] = tick.text
                end
                if #labels > 0 then
                    lines[#lines + 1] = "  axis " .. table.concat(labels, " .. ")
                end
                plots[#plots + 1] = {
                    id = widget.id,
                    title = widget.title or widget.id,
                    view = view,
                    height = widget.chart and widget.chart.height or nil,
                }
            end
        end
    end
    if #lines == 1 then
        lines[#lines + 1] = "no widgets"
    end
    return { lines = lines, plots = plots }
end

function render.stats(data, width)
    local rendered = render.dashboard(data, width)
    local lines = { "stats" }
    for index = 2, #rendered.lines do
        lines[#lines + 1] = rendered.lines[index]
    end
    return { lines = lines, plots = rendered.plots }
end

function render.events(state)
    local lines = { "events" }
    if state == nil then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "no events"
        return lines
    end
    if state.notice ~= nil then
        lines[#lines + 1] = tostring(state.notice)
    end
    for _, event in ipairs(state.events or {}) do
        local line = tostring(event.timestamp or "") .. " " .. tostring(event.server or "")
            .. "/" .. tostring(event.name or "")
        if event.summary ~= nil and event.summary ~= "" then
            line = line .. " " .. tostring(event.summary)
        end
        if event.replayed then
            line = line .. " (replayed)"
        end
        lines[#lines + 1] = line
    end
    for _, subscription in ipairs(state.subscriptions or {}) do
        lines[#lines + 1] = "subscription " .. tostring(subscription.label or subscription.stableId or "")
            .. ": " .. tostring(subscription.state or "")
    end
    if state.gap ~= nil then
        lines[#lines + 1] = "gap: " .. tostring(state.gap.dropped or 0) .. " dropped"
    end
    if #lines == 1 then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "no events"
    end
    return lines
end

function render.activity(snapshot)
    local lines = { "activity", "run: " .. render.status_word(snapshot and snapshot.run) }
    for _, item in ipairs((snapshot and snapshot.activity) or {}) do
        lines[#lines + 1] = activity_label(item)
    end
    local activity = snapshot and snapshot.tasks and snapshot.tasks.activity
    if activity ~= nil then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "task runs"
        for task_id, trace in pairs(activity.traces or {}) do
            local measured = trace.measured or {}
            lines[#lines + 1] = render.short_id(task_id) .. " runs " .. tostring(measured.runs or 0)
                .. " calls " .. tostring(measured.calls or 0)
                .. " tokens " .. tostring(measured.tokens or 0)
        end
    end
    if #lines == 2 then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "no activity"
    end
    return lines
end

function render.diagram(diagram)
    if diagram == nil then
        return { "diagram", "", "error: diagram not found" }
    end
    local lines = {
        "diagram " .. tostring(diagram.id or ""),
        "format: " .. tostring(diagram.format or "unknown"),
        "revision: " .. tostring(diagram.revision or 0),
        "",
    }
    if diagram.title ~= nil and diagram.title ~= "" then
        lines[#lines + 1] = tostring(diagram.title)
        lines[#lines + 1] = ""
    end
    for _, line in ipairs(split_lines(diagram.source or "")) do
        lines[#lines + 1] = line
    end
    return lines
end

return render
