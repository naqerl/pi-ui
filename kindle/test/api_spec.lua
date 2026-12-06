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
    },
}
