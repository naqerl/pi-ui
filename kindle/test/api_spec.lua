local h = require("harness")
local api = require("api")

local function client()
    return api.new({ base_url = "http://pi.test:8787" })
end

return {
    cases = {
        {
            name = "digest ignores key order and follows rendered values",
            run = function()
                local left = api.digest({ run = "running", tasks = { { id = "a" } } })
                local right = api.digest({ tasks = { { id = "a" } }, run = "running" })
                h.eq(left, right)
                local changed = api.digest({ run = "idle", tasks = { { id = "a" } } })
                h.truthy(left ~= changed, "digest did not change")
            end,
        },
        {
            name = "each read endpoint calls its documented path",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = { run = "idle" } })
                server:route("GET", "/api/history?before=4", { data = { messages = {}, activity = {} } })
                server:route("GET", "/api/tasks", { data = { tasks = {} } })
                server:route("GET", "/api/tasks/t1/chat", { data = { run = "idle" } })
                server:route("GET", "/api/dashboard", { data = { widgets = {} } })
                server:route("GET", "/api/diagrams/d1", { data = { id = "d1" } })
                server:route("GET", "/api/media/m1", { body = "bytes" })
                local subject = client()
                local reads = {
                    { function()
                        return subject:state()
                    end, "/api/state" },
                    { function()
                        return subject:history(4)
                    end, "/api/history?before=4" },
                    { function()
                        return subject:tasks()
                    end, "/api/tasks" },
                    { function()
                        return subject:task_chat("t1")
                    end, "/api/tasks/t1/chat" },
                    { function()
                        return subject:dashboard()
                    end, "/api/dashboard" },
                    { function()
                        return subject:diagram("d1")
                    end, "/api/diagrams/d1" },
                }
                for _, read in ipairs(reads) do
                    local result = read[1]()
                    h.truthy(result.ok, "read failed: " .. tostring(result.error))
                    h.eq(server:last().path, read[2])
                end
                local media = subject:media("m1")
                h.truthy(media.ok)
                h.eq(media.data, "bytes")
                h.eq(server:last().path, "/api/media/m1")
            end,
        },
        {
            name = "each write endpoint calls its documented path and body",
            run = function()
                local server = h.active_server
                server:route("POST", "/api/message", { data = { ok = true } })
                server:route("POST", "/api/steer/s1", { data = { ok = true } })
                server:route("POST", "/api/stop", { data = { ok = true } })
                server:route("POST", "/api/tasks", { data = { ok = true } })
                server:route("PATCH", "/api/tasks/t1", { data = { ok = true } })
                server:route("POST", "/api/tasks/t1/chat", { data = { ok = true } })
                server:route("POST", "/api/tasks/t1/questions/answer", { data = { ok = true } })
                local subject = client()
                h.truthy(subject:send_message("hello", "steer").ok)
                h.eq(server:last().path, "/api/message")
                local body = h.json.decode(server:last().body)
                h.eq(body.mode, "steer")
                h.truthy(subject:steer_unsend("s1").ok)
                h.eq(server:last().path, "/api/steer/s1")
                h.truthy(subject:stop().ok)
                h.eq(server:last().path, "/api/stop")
                h.truthy(subject:create_task({ title = "One" }).ok)
                h.eq(server:last().path, "/api/tasks")
                h.truthy(subject:patch_task("t1", { status = "done" }).ok)
                h.eq(server:last().path, "/api/tasks/t1")
                h.truthy(subject:send_task_chat("t1", "plan", "queue").ok)
                h.eq(server:last().path, "/api/tasks/t1/chat")
                h.truthy(subject:answer_questions("t1", "s1", {
                    { id = "q1", values = { "a" } },
                }).ok)
                h.eq(server:last().path, "/api/tasks/t1/questions/answer")
                local answer = h.json.decode(server:last().body)
                h.eq(answer.setId, "s1")
                h.eq(answer.answers[1].id, "q1")
            end,
        },
        {
            name = "the socket sink collects the response and the source carries the body",
            run = function()
                local server = h.active_server
                local seen = {}
                server:route("GET", "/api/state", function(_, _, body)
                    seen.get = body
                    return '{"run":"running"}', 200
                end)
                server:route("POST", "/api/message", function(_, _, body)
                    seen.post = body
                    return '{"ok":true}', 200
                end)
                server:route("GET", "/api/media/m1", { body = "raw-bytes" })
                local subject = client()
                local read = subject:state()
                h.truthy(read.ok, tostring(read.error))
                h.eq(read.data.run, "running")
                h.eq(seen.get, nil)
                local write = subject:send_message("hello", "steer")
                h.truthy(write.ok, tostring(write.error))
                h.eq(type(seen.post), "string")
                h.contains({ seen.post }, "hello")
                local media = subject:media("m1")
                h.truthy(media.ok, tostring(media.error))
                h.eq(media.data, "raw-bytes")
            end,
        },
        {
            name = "a failed request returns one error and is not retried",
            run = function()
                local server = h.active_server
                server:route("POST", "/api/message", { status = 500, body = "boom" })
                local subject = client()
                local result = subject:send_message("hello", "steer")
                h.eq(result.ok, false)
                h.contains({ result.error }, "boom")
                h.eq(#server.requests, 1)
            end,
        },
        {
            name = "null values are removed at ingestion and their siblings survive",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", function()
                    return '{"run":"idle","runError":null,"values":null,'
                        .. '"nested":{"gone":null,"kept":"yes"},"tasks":{"tasks":[{"id":"a"}]}}', 200
                end)
                local subject = client()
                local result = subject:state()
                h.truthy(result.ok, tostring(result.error))
                local data = result.data
                h.eq(data.run, "idle")
                h.eq(data.runError, nil)
                h.eq(data.values, nil)
                h.eq(data.nested.gone, nil)
                h.eq(data.nested.kept, "yes")
                h.eq(data.tasks.tasks[1].id, "a")
                h.eq(type(data.runError), "nil")
                h.eq(type(data.values), "nil")
            end,
        },
        {
            name = "an ok false envelope keeps its reason or falls back to Request failed",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", function()
                    return '{"ok":false,"error":null}', 200
                end)
                server:route("GET", "/api/tasks", function()
                    return '{"ok":false,"error":"boom"}', 200
                end)
                local subject = client()
                local missing = subject:state()
                h.eq(missing.ok, false)
                h.eq(missing.error, "Request failed")
                local kept = subject:tasks()
                h.eq(kept.ok, false)
                h.eq(kept.error, "boom")
            end,
        },
        {
            name = "a self referential table is normalised without raising",
            run = function()
                local value = { name = "root" }
                value.self = value
                value.list = { value, "kept" }
                local cleaned = api.denull(value)
                h.eq(cleaned.name, "root")
                h.eq(cleaned.self, nil)
                h.eq(cleaned.list[2], "kept")
                local deep = { level = 0 }
                local cursor = deep
                for index = 1, 60 do
                    cursor.child = { level = index }
                    cursor = cursor.child
                end
                local shallow = api.denull(deep)
                h.eq(shallow.level, 0)
            end,
        },
        {
            name = "a request is bounded in time and keeps the transport timeout untouched",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/state", { data = { run = "idle" } })
                local transport = require("socket.http")
                local transport_timeout = transport.TIMEOUT
                h.eq(api.CONNECT_TIMEOUT, 5)
                h.eq(api.REQUEST_TIMEOUT, 15)
                h.eq(api.MAX_RESPONSE_BYTES, 4 * 1024 * 1024)
                local result = client():state()
                h.truthy(result.ok, tostring(result.error))
                local options = h.transport_options
                h.eq(options.timeout, api.REQUEST_TIMEOUT)
                h.eq(type(options.create), "function")
                local connection = options.create()
                h.truthy(connection, "the connect factory returned no socket")
                h.eq(connection.timeout, api.CONNECT_TIMEOUT)
                h.eq(transport.TIMEOUT, transport_timeout)
            end,
        },
        {
            name = "a transport timeout becomes timeout and an oversized body is refused",
            run = function()
                h.transport = function(options)
                    h.transport_options = options
                    return nil, "timeout"
                end
                local stalled = client():state()
                h.eq(stalled.ok, false)
                h.eq(stalled.error, "timeout")
                h.eq(h.transport_options.timeout, api.REQUEST_TIMEOUT)
                h.transport = h.default_transport
                local server = h.active_server
                server:route("GET", "/api/state", {
                    body = string.rep("x", api.MAX_RESPONSE_BYTES + 1),
                })
                local oversized = client():state()
                h.eq(oversized.ok, false)
                h.eq(oversized.error, "response too large")
                h.eq(#server.requests, 1)
            end,
        },
    },
}
