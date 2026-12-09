local h = require("harness")

local function route_all(server, snapshot, dashboard, diagram)
    server:route("GET", "/api/state", { data = snapshot })
    server:route("GET", "/api/tasks/abcd234567/chat", {
        data = { taskId = "abcd234567", run = "idle", messages = {}, activity = {} },
    })
    server:route("GET", "/api/dashboard", { data = dashboard })
    server:route("GET", "/api/diagrams/abcde23456", { data = diagram })
end

return {
    cases = {
        {
            name = "screen entry makes one request and paints once in full mode",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                h.truthy(controller:open("tasks"))
                h.eq(#server.requests, 1)
                h.eq(server.requests[1].path, "/api/state")
                h.eq(#controller.dirty, 1)
                h.eq(controller.dirty[1].mode, "full")
            end,
        },
        {
            name = "each screen open makes exactly one request",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                local screens = {
                    { "tasks" },
                    { "chat" },
                    { "task", { id = "abcd234567" } },
                    { "plan_chat", { id = "abcd234567" } },
                    { "stats" },
                    { "dashboard" },
                    { "events" },
                    { "activity" },
                    { "diagram", { id = "abcde23456" } },
                }
                for _, entry in ipairs(screens) do
                    local before = #server.requests
                    h.truthy(controller:open(entry[1], entry[2]), "open failed: " .. entry[1])
                    h.eq(#server.requests - before, 1, "request count for " .. entry[1])
                end
            end,
        },
        {
            name = "an unchanged state paints nothing and a changed state paints once",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("tasks")
                controller:refresh()
                h.eq(#controller.dirty, 1)
                snapshot.tasks.tasks[1].title = "A renamed task"
                controller:refresh()
                h.eq(#controller.dirty, 2)
                h.eq(controller.dirty[2].mode, "partial")
                local region = controller.dirty[2].region
                for _, key in ipairs({ "x", "y", "w", "h" }) do
                    h.eq(type(region[key]), "number", "region " .. key)
                end
                h.contains(controller.lines, "A renamed task")
            end,
        },
        {
            name = "removing a sparkline dirties its previous band on a partial refresh",
            run = function()
                local server = h.active_server
                local dashboard = h.dashboard()
                route_all(server, h.snapshot(), dashboard, h.diagram())
                local controller = h.controller(server)
                controller:open("stats")
                h.eq(#controller.plots, 1)
                local band_top = controller.viewport_height - controller.chart_height
                    - controller.line_height
                local band_bottom = controller.viewport_height
                local widgets = {}
                for _, widget in ipairs(dashboard.widgets) do
                    if widget.id ~= "trend" then
                        widgets[#widgets + 1] = widget
                    end
                end
                dashboard.widgets = widgets
                local before = #controller.dirty
                controller:refresh()
                h.eq(#controller.dirty, before + 1)
                local dirty = controller.dirty[#controller.dirty]
                h.eq(dirty.mode, "partial")
                h.eq(#controller.plots, 0)
                h.truthy(dirty.region.y <= band_top, "the old chart band is outside the dirty region")
                h.truthy(dirty.region.y + dirty.region.h >= band_bottom,
                    "the removed chart band bottom is outside the dirty region")
            end,
        },
        {
            name = "the task list exposes no actions and the registry has no home",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local screens = require("screens")
                h.eq(screens.registry.home, nil)
                h.truthy(screens.registry.tasks)
                local controller = h.controller(server)
                controller:open("tasks")
                h.eq(#controller:actions(), 0)
            end,
        },
        {
            name = "fields the screen does not draw are not in the repaint digest",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("tasks")
                snapshot.tasks.tasks[2].createdAt = "A different created time"
                controller:refresh()
                h.eq(#controller.dirty, 1)
                controller:open("events")
                local before = #controller.dirty
                snapshot.mcpEvents.revision = 99
                controller:refresh()
                h.eq(#controller.dirty, before)
                controller:open("activity")
                local activity_before = #controller.dirty
                snapshot.activity[1].id = "a different id"
                snapshot.activity[1].output = "hidden output"
                controller:refresh()
                h.eq(#controller.dirty, activity_before)
            end,
        },
        {
            name = "an unrelated planning task does not arm the home poll while idle",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                snapshot.run = "idle"
                snapshot.tasks.tasks[1].planning = true
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("tasks")
                h.eq(#controller.timers, 0)
            end,
        },
        {
            name = "the open task polls while the main run is live",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                snapshot.run = "running"
                snapshot.tasks.tasks[1].planning = false
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                h.eq(#controller.timers, 1)
                h.eq(controller.scheduled[1].seconds, 15)
            end,
        },
        {
            name = "a changed row is in the digest and repaints once",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("tasks")
                h.eq(#controller.dirty, 1)
                h.not_contains(controller.lines, "server exploded")
                snapshot.tasks.tasks[1].title = "server exploded"
                controller:refresh()
                h.eq(#controller.dirty, 2)
                h.eq(controller.dirty[2].mode, "partial")
                h.contains(controller.lines, "server exploded")
                snapshot.tasks.tasks[1].title = "Fix the **thing**"
                controller:refresh()
                h.eq(#controller.dirty, 3)
                h.not_contains(controller.lines, "error: server exploded")
            end,
        },
        {
            name = "a failed poll does not re-arm the timer",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("chat")
                h.eq(#controller.timers, 1)
                h.eq(#controller.scheduled, 1)
                local callback = controller.scheduled[1].callback
                server:route("GET", "/api/state", { status = 500, body = "down" })
                callback()
                h.eq(#controller.timers, 0)
                h.eq(#controller.scheduled, 0)
                h.eq(server:count("GET", "/api/state"), 2)
                h.contains(controller.lines, "error: down")
            end,
        },
        {
            name = "the poll is armed only while a run is live and cleared on close",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("tasks")
                h.eq(#controller.timers, 1)
                h.eq(#controller.scheduled, 1)
                h.eq(controller.scheduled[1].seconds, 15)
                controller:close()
                h.eq(#controller.timers, 0)
                h.eq(#controller.scheduled, 0)
                local idle = h.snapshot()
                idle.run = "idle"
                idle.tasks.tasks[1].questions = nil
                server:route("GET", "/api/state", { data = idle })
                controller:open("tasks")
                h.eq(#controller.timers, 0)
            end,
        },
        {
            name = "answering a question re-reads state once and repaints partially",
            run = function()
                local server = h.active_server
                local answered = false
                server:route("GET", "/api/state", function()
                    local snapshot = h.snapshot()
                    if answered then
                        snapshot.tasks.tasks[1].questions = nil
                    end
                    return h.json.encode(snapshot), 200
                end)
                server:route("POST", "/api/tasks/abcd234567/questions/answer", function()
                    answered = true
                    return h.json.encode({ ledger = { tasks = {} } }), 200
                end)
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                h.contains(controller.lines, "questions s1")
                local dirty_before = #controller.dirty
                local ok = controller:act("answer_question", {
                    setId = "s1",
                    answers = { { id = "q1", values = { "a" } } },
                })
                h.truthy(ok, "answer failed")
                h.eq(server:count("POST", "/api/tasks/abcd234567/questions/answer"), 1)
                h.eq(server:count("GET", "/api/state"), 2)
                h.eq(#controller.dirty, dirty_before + 1)
                h.eq(controller.dirty[#controller.dirty].mode, "partial")
                h.not_contains(controller.lines, "questions s1")
                local body = h.json.decode(server.requests[#server.requests - 1].body)
                h.eq(body.setId, "s1")
                h.eq(body.answers[1].id, "q1")
            end,
        },
        {
            name = "approving a proposed task patches once and re-reads state once",
            run = function()
                local server = h.active_server
                local approved = false
                server:route("GET", "/api/state", function()
                    local snapshot = h.snapshot()
                    snapshot.tasks.tasks[1].status = approved and "open" or "proposed"
                    snapshot.tasks.tasks[1].questions = nil
                    return h.json.encode(snapshot), 200
                end)
                server:route("PATCH", "/api/tasks/abcd234567", function()
                    approved = true
                    return h.json.encode({ ok = true }), 200
                end)
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                h.truthy(controller:act("approve"))
                h.eq(server:count("PATCH", "/api/tasks/abcd234567"), 1)
                h.eq(server:count("GET", "/api/state"), 2)
                h.eq(h.json.decode(server.requests[#server.requests - 1].body).status, "open")
                h.contains(controller.lines, "status: open")
            end,
        },
        {
            name = "multi and text questions post one complete answer list",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                snapshot.tasks.tasks[1].questions = {
                    id = "s2",
                    questions = {
                        {
                            id = "q1",
                            prompt = "Pick one",
                            kind = "single",
                            options = { { value = "a", label = "Alpha" }, { value = "b", label = "Beta" } },
                        },
                        {
                            id = "q2",
                            prompt = "Pick many",
                            kind = "multi",
                            options = {
                                { value = "x", label = "X" },
                                { value = "y", label = "Y" },
                            },
                        },
                        { id = "q3", prompt = "Say more", kind = "text" },
                    },
                }
                server:route("GET", "/api/state", { data = snapshot })
                server:route("POST", "/api/tasks/abcd234567/questions/answer", { data = { ok = true } })
                local screens = require("screens")
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                local answers, problem = screens.build_answers(snapshot.tasks.tasks[1].questions, {
                    q1 = { values = { "a" } },
                    q2 = { values = { "x", "y" } },
                    q3 = { text = "a note", values = {} },
                })
                h.truthy(answers, problem)
                h.eq(#answers, 3)
                h.eq(answers[2].values[2], "y")
                h.eq(answers[3].text, "a note")
                h.truthy(controller:act("answer_question", {
                    setId = "s2",
                    answers = answers,
                }))
                local body = h.json.decode(server.requests[#server.requests - 1].body)
                h.eq(#body.answers, 3)
                h.eq(body.answers[1].id, "q1")
                h.eq(body.answers[3].text, "a note")
                local partial, missing = screens.build_answers(snapshot.tasks.tasks[1].questions, {
                    q1 = { values = { "a" } },
                })
                h.eq(partial, nil)
                h.truthy(missing)
            end,
        },
        {
            name = "a send in a live run posts a steer and re-reads state once",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                route_all(server, snapshot, h.dashboard(), h.diagram())
                server:route("POST", "/api/message", { data = { ok = true } })
                local controller = h.controller(server)
                controller:open("chat")
                h.truthy(controller:act("send", { text = "hello" }))
                h.eq(server:count("POST", "/api/message"), 1)
                h.eq(server:count("GET", "/api/state"), 2)
                local sent = h.json.decode(server.requests[2].body)
                h.eq(sent.mode, "steer")
                h.eq(sent.text, "hello")
                h.not_contains(controller.lines, "hello")
            end,
        },
        {
            name = "a failed send keeps the content and adds one error line",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                server:route("POST", "/api/message", { status = 500, body = "boom" })
                local controller = h.controller(server)
                controller:open("chat")
                h.contains(controller.lines, "Heading")
                local before = #server.requests
                controller:act("send", { text = "hello" })
                h.eq(#server.requests, before + 1)
                h.contains(controller.lines, "Heading")
                h.contains(controller.lines, "error: boom")
                local errors = 0
                for _, line in ipairs(controller.lines) do
                    if line:find("^error: ") ~= nil then
                        errors = errors + 1
                    end
                end
                h.eq(errors, 1)
                h.eq(server:count("GET", "/api/state"), 1)
                controller:act("send", { text = "hello" })
                h.eq(#server.requests, before + 2)
                h.eq(server:count("GET", "/api/state"), 1)
            end,
        },
        {
            name = "a good list then a failed refresh drops its rows and names the host",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("tasks")
                h.truthy(#controller.rows > 0)
                h.contains(controller.lines, "pi-ui")
                server:route("GET", "/api/state", { status = 500, body = "down" })
                controller:refresh()
                h.eq(#controller.dirty, 2)
                h.eq(controller.dirty[2].mode, "full")
                h.eq(controller.rows, nil)
                h.eq(controller.data, nil)
                h.eq(#controller.lines, 1)
                h.contains(controller.lines, "can't reach pi at pi.test:8787")
                h.not_contains(controller.lines, "pi-ui")
                local requests = #server.requests
                controller:refresh()
                h.eq(#controller.dirty, 2)
                h.eq(#server.requests, requests + 1)
            end,
        },
        {
            name = "a refused connection is named on entry without waiting",
            run = function()
                h.transport = function()
                    return nil, "connection refused"
                end
                local server = h.active_server
                local controller = h.controller(server)
                h.eq(controller:open("tasks"), false)
                h.eq(#controller.lines, 1)
                h.contains(controller.lines, "can't reach pi at pi.test:8787")
                h.not_contains(controller.lines, "no answer within")
                h.eq(controller.dirty[1].mode, "full")
            end,
        },
        {
            name = "a crossed deadline names the eight second wait",
            run = function()
                h.clock_ms = 1000
                local base = h.default_transport
                h.transport = function(options)
                    h.clock_ms = h.clock_ms + 9000
                    return base(options)
                end
                local server = h.active_server
                server:route("GET", "/api/state", { data = h.snapshot() })
                local controller = h.controller(server)
                h.eq(controller:open("tasks"), false)
                h.contains(controller.lines, "can't reach pi at pi.test:8787")
                h.contains(controller.lines, "no answer within 8s")
            end,
        },
        {
            name = "a diagram opens from the transcript with one diagram request",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("chat")
                h.truthy(controller:act("open_diagram"))
                h.eq(server:count("GET", "/api/diagrams/abcde23456"), 1)
                h.eq(#server.requests, 2)
                h.contains(controller.lines, "diagram abcde23456")
                h.contains(controller.lines, "graph TD")
            end,
        },
        {
            name = "earlier history is the only follow-up request",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                server:route("GET", "/api/history?before=1", {
                    data = {
                        messages = {
                            {
                                id = "m0",
                                role = "user",
                                text = "history line",
                                order = 0,
                                timestamp = "2025-01-01T00:00:00Z",
                            },
                        },
                        activity = {},
                        from = 0,
                        hasEarlier = false,
                    },
                })
                local controller = h.controller(server)
                controller:open("chat")
                h.truthy(controller:act("earlier"))
                h.eq(server:count("GET", "/api/history?before=1"), 1)
                h.eq(server:count("GET", "/api/state"), 1)
                h.contains(controller.lines, "history line")
                h.eq(#controller.dirty, 2)
            end,
        },
        {
            name = "a failed media fetch adds one error line and covers it in the region",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                server:route("GET", "/api/media/m1", { status = 500, body = "boom" })
                local before = #controller.dirty
                h.eq(controller:act("view_attachment", "m1"), false)
                h.eq(#controller.dirty, before + 1)
                local region = controller.dirty[#controller.dirty].region
                h.truthy(region.y > 0)
                for _, key in ipairs({ "x", "y", "w", "h" }) do
                    h.eq(type(region[key]), "number", "region " .. key)
                end
                local errors = 0
                for _, line in ipairs(controller.lines) do
                    if line:find("^error: ") ~= nil then
                        errors = errors + 1
                    end
                end
                h.eq(errors, 1)
                controller:act("view_attachment", "m1")
                errors = 0
                for _, line in ipairs(controller.lines) do
                    if line:find("^error: ") ~= nil then
                        errors = errors + 1
                    end
                end
                h.eq(errors, 1)
            end,
        },
        {
            name = "opening a media attachment makes one request",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                server:route("GET", "/api/media/m1", { body = "image" })
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                local before = #server.requests
                local viewed
                controller.view_media = function(bytes, media_id)
                    viewed = { bytes = bytes, id = media_id }
                end
                h.truthy(controller:act("view_attachment", "m1"))
                h.eq(#server.requests - before, 1)
                h.eq(server:last().path, "/api/media/m1")
                h.eq(viewed.bytes, "image")
            end,
        },
        {
            name = "an open document writes and opens without a request",
            run = function()
                local server = h.active_server
                route_all(server, h.snapshot(), h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                local before = #server.requests
                local opened
                controller.open_document = function(task)
                    opened = task.id
                    return { ok = true, no_refresh = true }
                end
                h.truthy(controller:act("open_document"))
                h.eq(#server.requests, before)
                h.eq(opened, "abcd234567")
            end,
        },
        {
            name = "one paint result writes exactly one frame line with its payload",
            run = function()
                local framelog = require("framelog")
                local lines = {}
                local path = h.data_dir .. "/frame-one.log"
                os.remove(path)
                local log = framelog.new {
                    path = path,
                    logger = {
                        info = function(line)
                            lines[#lines + 1] = line
                        end,
                    },
                }
                log.now = function()
                    return 1700000000123
                end
                local server = h.active_server
                local snapshot = h.snapshot()
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server, {
                    log = log,
                    now = function()
                        return 1700000000000
                    end,
                })
                controller:open("chat")
                h.eq(#lines, 4)
                h.truthy(lines[1]:match("^pi screen phase=enter screen=chat reason=open at=1700000000$"))
                h.truthy(lines[4]:match("^pi frame screen=chat n=1 paint_ms=123 payload_bytes=%d+ at=1700000000$"))
                local bytes = tonumber(lines[4]:match("payload_bytes=(%d+)"))
                h.truthy(bytes > 0, "the frame line carries no payload")
                controller:refresh()
                h.eq(#lines, 6)
                snapshot.messages[1].text = "a changed frame"
                controller:refresh()
                h.eq(#lines, 9, "one changed frame must write one line")
                h.truthy(lines[9]:match("^pi frame screen=chat n=2 "))
                log:close()
                local file = io.open(path, "r")
                h.truthy(file, "the frame log file was not written")
                local contents = file:read("*a")
                file:close()
                h.eq(contents, table.concat(lines, "\n") .. "\n")
                os.remove(path)
            end,
        },
        {
            name = "a title changed past the truncation point refreshes the row model",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                local prefix = string.rep("a", 100)
                snapshot.tasks.tasks[1].title = prefix .. "one"
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("tasks")
                local before = #controller.dirty
                snapshot.tasks.tasks[1].title = prefix .. "two"
                controller:refresh()
                h.eq(#controller.dirty, before + 1)
                h.eq(controller.rows[1].title, prefix .. "two")
            end,
        },
        {
            name = "a failed poll keeps task data so the task actions stay reachable",
            run = function()
                local server = h.active_server
                local snapshot = h.snapshot()
                snapshot.tasks.tasks[1].status = "proposed"
                snapshot.tasks.tasks[1].questions = nil
                route_all(server, snapshot, h.dashboard(), h.diagram())
                local controller = h.controller(server)
                controller:open("task", { id = "abcd234567" })
                local ids = {}
                for _, action in ipairs(controller:actions()) do
                    ids[action.id] = true
                end
                h.truthy(ids.approve)
                server:route("GET", "/api/state", { status = 500, body = "down" })
                controller:refresh()
                h.truthy(controller.data)
                ids = {}
                for _, action in ipairs(controller:actions()) do
                    ids[action.id] = true
                end
                h.truthy(ids.approve)
                h.truthy(ids.toggle_status)
                h.contains(controller.lines, "error: down")
            end,
        },
    },
}
