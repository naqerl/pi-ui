local api = {}

api.CONNECT_TIMEOUT = 5
api.REQUEST_TIMEOUT = 15
api.DEADLINE_SECONDS = 8
api.MAX_RESPONSE_BYTES = 4 * 1024 * 1024

local function current_ms()
    local loaded, socket = pcall(require, "socket")
    if loaded and type(socket) == "table" and type(socket.gettime) == "function" then
        local called, value = pcall(socket.gettime)
        if called and tonumber(value) ~= nil then
            return value * 1000
        end
    end
    return os.time() * 1000
end

local function sorted_keys(value)
    local keys = {}
    for key in pairs(value) do
        keys[#keys + 1] = key
    end
    table.sort(keys, function(left, right)
        return tostring(left) < tostring(right)
    end)
    return keys
end

local function digest_value(value, seen)
    local kind = type(value)
    if kind == "nil" then
        return "n"
    end
    if kind == "boolean" then
        return value and "t" or "f"
    end
    if kind == "number" then
        return "d" .. string.format("%.14g", value)
    end
    if kind == "string" then
        return "s" .. tostring(#value) .. ":" .. value
    end
    if kind ~= "table" then
        return "?"
    end
    if seen[value] then
        return "cycle"
    end
    seen[value] = true
    local parts = { "{" }
    for _, key in ipairs(sorted_keys(value)) do
        parts[#parts + 1] = digest_value(key, seen)
        parts[#parts + 1] = "="
        parts[#parts + 1] = digest_value(value[key], seen)
        parts[#parts + 1] = ";"
    end
    parts[#parts + 1] = "}"
    seen[value] = nil
    return table.concat(parts)
end

function api.digest(value)
    return digest_value(value, {})
end

local MAX_DENULL_DEPTH = 40

local function denull(value, depth, seen)
    local kind = type(value)
    if kind == "function" or kind == "userdata" or kind == "thread" then
        return nil
    end
    if kind ~= "table" then
        return value
    end
    if depth > MAX_DENULL_DEPTH then
        return nil
    end
    if seen[value] then
        return nil
    end
    seen[value] = true
    for key, item in pairs(value) do
        value[key] = denull(item, depth + 1, seen)
    end
    seen[value] = nil
    return value
end

function api.denull(value, depth)
    return denull(value, depth or 0, {})
end

local function escape_component(value)
    return (tostring(value or ""):gsub("[^%w%-%._~]", function(character)
        return string.format("%%%02X", string.byte(character))
    end))
end

local function short_error(body, status)
    local text = tostring(body or ""):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", "")
    if text == "" then
        return "HTTP " .. tostring(status or 0)
    end
    if #text > 96 then
        text = text:sub(1, 93) .. "..."
    end
    return text
end

function api.new(options)
    local settings = options or {}
    local self = {
        base_url = settings.base_url or "http://127.0.0.1:8787",
        closed = false,
        log = settings.log,
        now = settings.now or current_ms,
        deadline_seconds = tonumber(settings.deadline_seconds) or api.DEADLINE_SECONDS,
        request_seq = 0,
    }
    return setmetatable(self, { __index = api })
end

function api:set_log(log)
    self.log = log
    return self
end

function api:set_base_url(base_url)
    self.base_url = base_url
end

function api:close()
    self.closed = true
end

function api._transport(_, url)
    local module_name = url:match("^https://") and "ssl.https" or "socket.http"
    local loaded, transport = pcall(require, module_name)
    if not loaded or type(transport) ~= "table" then
        return nil, "No HTTP transport for " .. module_name
    end
    return transport
end

local function connect_create(deadline)
    local loaded, socket = pcall(require, "socket")
    if not loaded or type(socket) ~= "table" or type(socket.tcp) ~= "function" then
        return nil
    end
    return function()
        local connection = socket.tcp()
        if connection == nil then
            return nil
        end
        local methods = {}
        local function remaining()
            if deadline == nil then
                return nil
            end
            return (deadline.finish - deadline.now()) / 1000
        end
        local function expire()
            if deadline ~= nil then
                deadline.crossed = true
            end
            if type(connection.close) == "function" then
                pcall(connection.close, connection)
            end
            error("deadline", 0)
        end
        local function before()
            local left = remaining()
            if left == nil then
                return nil
            end
            if left <= 0 then
                expire()
            end
            if type(connection.settimeout) == "function" then
                connection:settimeout(left)
            end
            return left
        end
        local function finished(called, ...)
            if deadline ~= nil and deadline.boundary ~= nil then
                deadline.boundary()
            end
            if not called then
                error((...), 0)
            end
            return ...
        end
        local proxy = setmetatable({}, {
            __index = function(_, key)
                local value = connection[key]
                if type(value) ~= "function" then
                    return value
                end
                local wrapped = methods[key]
                if wrapped ~= nil then
                    return wrapped
                end
                wrapped = function(_, ...)
                    local left = before()
                    if deadline ~= nil and deadline.boundary ~= nil then
                        deadline.boundary()
                    end
                    local arguments = { ... }
                    if key == "settimeout" and left ~= nil and arguments[1] ~= nil then
                        arguments[1] = math.min(tonumber(arguments[1]) or left, left)
                    end
                    return finished(pcall(value, connection, unpack(arguments)))
                end
                methods[key] = wrapped
                return wrapped
            end,
        })
        if deadline == nil then
            if type(connection.settimeout) == "function" then
                connection:settimeout(api.CONNECT_TIMEOUT)
            end
        else
            local left = remaining()
            if left ~= nil and left <= 0 then
                expire()
            end
            if type(connection.settimeout) == "function" then
                connection:settimeout(math.min(api.CONNECT_TIMEOUT, left))
            end
        end
        return proxy
    end
end

local function is_timeout(message)
    return tostring(message or ""):lower():find("timeout", 1, true) ~= nil
end

local function error_kind(result)
    local status = tonumber(result and result.status)
    if status ~= nil and status >= 400 then
        return "http_" .. tostring(math.floor(status))
    end
    local message = tostring(result and result.error or ""):lower()
    if message == "" then
        return "request_failed"
    end
    if message:find("timeout", 1, true) then
        return "timeout"
    end
    if message:find("refused", 1, true) then
        return "connection_refused"
    end
    if message:find("response too large", 1, true) then
        return "response_too_large"
    end
    if message:find("no http transport", 1, true) then
        return "no_transport"
    end
    if message:find("no json module", 1, true) then
        return "no_json"
    end
    if message:find("no ltn12 module", 1, true) then
        return "no_ltn12"
    end
    if message:find("could not encode", 1, true) then
        return "encode_failed"
    end
    if message:find("invalid json", 1, true) then
        return "invalid_json"
    end
    return "request_failed"
end

function api:request_raw(method, path, payload)
    if self.closed then
        return { ok = false, error = "client closed" }
    end
    local url = self.base_url .. path
    local transport, transport_error = self:_transport(url)
    if transport == nil then
        return { ok = false, error = transport_error }
    end
    local headers = { ["Accept"] = "application/json" }
    local body
    if payload ~= nil then
        local have_json, json = pcall(require, "json")
        if not have_json or type(json) ~= "table" then
            return { ok = false, error = "No JSON module available" }
        end
        local encoded, encoded_body = pcall(json.encode, payload)
        if not encoded then
            return { ok = false, error = "Could not encode request: " .. tostring(encoded_body) }
        end
        body = encoded_body
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = tostring(#body)
    end
    local have_ltn12, ltn12 = pcall(require, "ltn12")
    if not have_ltn12 or type(ltn12) ~= "table" then
        return { ok = false, error = "No ltn12 module available" }
    end
    local chunks = {}
    local total = 0
    local overflow = false
    local table_sink = ltn12.sink.table(chunks)
    local function sink(chunk, err)
        if chunk ~= nil then
            total = total + #chunk
            if total > api.MAX_RESPONSE_BYTES then
                overflow = true
                return nil, "response too large"
            end
        end
        return table_sink(chunk, err)
    end
    local started_at = self.now()
    local deadline = {
        started = started_at,
        finish = started_at + (tonumber(self.deadline_seconds) or api.DEADLINE_SECONDS) * 1000,
        now = self.now,
        crossed = false,
    }
    local finish = function(result)
        return result
    end
    if self.log ~= nil then
        self.request_seq = (self.request_seq or 0) + 1
        local id = "r" .. tostring(self.request_seq)
        local log = self.log
        local started = log:now()
        local next_beat = log.HEARTBEAT_MS or 10000
        local function elapsed_ms()
            return math.max(0, log:now() - started)
        end
        local function boundary()
            local elapsed = elapsed_ms()
            while elapsed >= next_beat do
                pcall(log.req_line, log, {
                    id = id,
                    phase = "beat",
                    method = method,
                    path = path,
                    elapsed_ms = next_beat,
                })
                next_beat = next_beat + (log.HEARTBEAT_MS or 10000)
            end
        end
        pcall(log.req_line, log, {
            id = id,
            phase = "start",
            method = method,
            path = path,
        })
        deadline.boundary = boundary
        finish = function(result)
            boundary()
            pcall(log.req_line, log, {
                id = id,
                phase = result.ok and "done" or "fail",
                method = method,
                path = path,
                status = result.status,
                elapsed_ms = elapsed_ms(),
                error = error_kind(result),
            })
            return result
        end
    end
    local options = {
        url = url,
        method = method,
        headers = headers,
        sink = sink,
        timeout = api.REQUEST_TIMEOUT,
        create = connect_create(deadline),
    }
    if body ~= nil then
        options.source = ltn12.source.string(body)
    end
    local called, result, code, response_headers, status_text = pcall(transport.request, options)
    local function deadline_result()
        if deadline.crossed or self.now() >= deadline.finish then
            deadline.crossed = true
            return true
        end
        return false
    end
    if not called then
        if deadline_result() or is_timeout(result) then
            return finish({ ok = false, error = "timeout", deadline = deadline.crossed or nil })
        end
        return finish({ ok = false, error = tostring(result) })
    end
    if deadline_result() then
        return finish({ ok = false, error = "timeout", deadline = true })
    end
    if overflow then
        return finish({ ok = false, error = "response too large" })
    end
    local response_body = table.concat(chunks)
    if result == nil then
        if deadline_result() then
            return finish({ ok = false, error = "timeout", deadline = true })
        end
        if is_timeout(code) then
            return finish({ ok = false, error = "timeout" })
        end
        return finish({ ok = false, error = tostring(code or "Request failed") })
    end
    local status = tonumber(code) or 0
    if tonumber(result) ~= 1 then
        return finish({
            ok = false,
            status = status,
            error = short_error(response_body, status),
        })
    end
    if status < 200 or status >= 300 then
        return finish({
            ok = false,
            status = status,
            error = short_error(response_body ~= "" and response_body or status_text, status),
        })
    end
    return finish({
        ok = true,
        status = status,
        body = response_body,
        headers = type(response_headers) == "table" and response_headers or {},
    })
end

function api:request(method, path, payload)
    local result = self:request_raw(method, path, payload)
    if not result.ok then
        return result
    end
    if result.body == nil or result.body == "" then
        return { ok = true, status = result.status, data = nil }
    end
    local have_json, json = pcall(require, "json")
    if not have_json or type(json) ~= "table" then
        return { ok = false, status = result.status, error = "No JSON module available" }
    end
    local decoded, data = pcall(json.decode, result.body)
    if not decoded then
        return { ok = false, status = result.status, error = "Invalid JSON response" }
    end
    data = api.denull(data)
    if type(data) == "table" and data.ok == false then
        return {
            ok = false,
            status = result.status,
            error = tostring(data.error or "Request failed"),
        }
    end
    return { ok = true, status = result.status, data = data }
end

function api:get(path)
    return self:request("GET", path)
end

function api:post(path, payload)
    return self:request("POST", path, payload or {})
end

function api:patch(path, payload)
    return self:request("PATCH", path, payload or {})
end

function api:state()
    return self:get("/api/state")
end

function api:history(before)
    return self:get("/api/history?before=" .. escape_component(before))
end

function api:tasks()
    return self:get("/api/tasks")
end

function api:task_chat(task_id)
    return self:get("/api/tasks/" .. escape_component(task_id) .. "/chat")
end

function api:dashboard()
    return self:get("/api/dashboard")
end

function api:diagram(diagram_id)
    return self:get("/api/diagrams/" .. escape_component(diagram_id))
end

local IMAGE_EXTENSIONS = {
    ["image/png"] = "png",
    ["image/jpeg"] = "jpg",
    ["image/jpg"] = "jpg",
    ["image/gif"] = "gif",
    ["image/webp"] = "webp",
    ["image/svg+xml"] = "svg",
    ["image/tiff"] = "tiff",
}

local function image_extension(bytes, mime)
    if IMAGE_EXTENSIONS[mime] ~= nil then
        return IMAGE_EXTENSIONS[mime]
    end
    local head = tostring(bytes or ""):sub(1, 16)
    if head:sub(1, 8) == "\137PNG\r\n\26\n" then
        return "png"
    end
    if head:sub(1, 2) == "\255\216" then
        return "jpg"
    end
    if head:sub(1, 3) == "GIF" then
        return "gif"
    end
    if head:sub(1, 4) == "RIFF" and head:sub(9, 12) == "WEBP" then
        return "webp"
    end
    if head:sub(1, 4) == "II*\0" or head:sub(1, 4) == "MM\0*" then
        return "tiff"
    end
    local text = tostring(bytes or ""):gsub("^%s+", ""):lower()
    if text:sub(1, 4) == "<svg" or text:sub(1, 5) == "<?xml" or text:sub(1, 9) == "<!doctype" then
        return "svg"
    end
    return nil
end

function api:media(media_id)
    local result = self:request_raw("GET", "/api/media/" .. escape_component(media_id))
    if not result.ok then
        return result
    end
    local headers = result.headers or {}
    local raw_mime = headers["content-type"] or headers["Content-Type"] or ""
    local mime = tostring(raw_mime):match("^%s*([^;]+)") or ""
    mime = mime:lower()
    return {
        ok = true,
        status = result.status,
        data = result.body,
        mime = mime,
        ext = image_extension(result.body, mime),
    }
end

function api:send_message(text, mode)
    return self:post("/api/message", { text = text, mode = mode or "queue" })
end

function api:steer_unsend(steer_id)
    return self:post("/api/steer/" .. escape_component(steer_id), { action = "unsend" })
end

function api:stop()
    return self:post("/api/stop", {})
end

function api:create_task(payload)
    return self:post("/api/tasks", payload or {})
end

function api:patch_task(task_id, payload)
    return self:patch("/api/tasks/" .. escape_component(task_id), payload or {})
end

function api:send_task_chat(task_id, text, mode)
    return self:post("/api/tasks/" .. escape_component(task_id) .. "/chat", {
        text = text,
        mode = mode or "queue",
    })
end

function api:answer_questions(task_id, set_id, answers)
    return self:post("/api/tasks/" .. escape_component(task_id) .. "/questions/answer", {
        setId = set_id,
        answers = answers or {},
    })
end

return api
