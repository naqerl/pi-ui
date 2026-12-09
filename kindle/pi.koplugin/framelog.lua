local framelog = {}

framelog.MAX_LOG_BYTES = 256 * 1024
framelog.HEARTBEAT_MS = 10000
framelog.MAX_PATH_CHARS = 120

local function file_size(path)
    local file = io.open(path, "rb")
    if file == nil then
        return 0
    end
    local size = file:seek("end") or 0
    file:close()
    return size
end

local function open_log(path)
    local size = file_size(path)
    if size > framelog.MAX_LOG_BYTES then
        os.remove(path .. ".1")
        local renamed = os.rename(path, path .. ".1")
        if renamed then
            size = 0
        end
    end
    return io.open(path, "a"), size
end

local function token_text(value)
    return tostring(value or ""):gsub("[%c%s]", "_")
end

local function path_text(value)
    local text = tostring(value or ""):match("^[^?]*") or ""
    text = text:gsub("[%c%s]", "_")
    if #text > framelog.MAX_PATH_CHARS then
        text = text:sub(1, framelog.MAX_PATH_CHARS - 3) .. "..."
    end
    return text
end

function framelog.new(options)
    local settings = options or {}
    local self = {
        path = settings.path,
        logger = settings.logger,
        file = nil,
        bytes = 0,
    }
    setmetatable(self, { __index = framelog })
    if self.path ~= nil then
        pcall(function()
            local opened, size = open_log(self.path)
            self.file = opened
            self.bytes = size or 0
        end)
    end
    return self
end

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

function framelog.now(_)
    return current_ms()
end

function framelog:rotate()
    if self.path == nil then
        return false
    end
    if self.file ~= nil then
        pcall(self.file.close, self.file)
        self.file = nil
    end
    os.remove(self.path .. ".1")
    local renamed = os.rename(self.path, self.path .. ".1")
    if not renamed then
        self.file = io.open(self.path, "a")
        return false
    end
    self.file = io.open(self.path, "a")
    self.bytes = 0
    return self.file ~= nil
end

function framelog:write(line)
    if self.logger ~= nil and type(self.logger.info) == "function" then
        pcall(self.logger.info, line)
    end
    if self.file ~= nil then
        pcall(function()
            local text = tostring(line) .. "\n"
            if self.bytes + #text > framelog.MAX_LOG_BYTES then
                self:rotate()
            end
            if self.file ~= nil then
                self.file:write(text)
                self.file:flush()
                self.bytes = self.bytes + #text
            end
        end)
    end
end

function framelog:req_line(fields)
    local info = fields or {}
    local id = token_text(info.id or "r0")
    local phase = token_text(info.phase or "start")
    local method = token_text(info.method or "GET")
    local path = path_text(info.path)
    local at = math.floor((tonumber(info.at) or self:now()) / 1000)
    local elapsed = math.floor(tonumber(info.elapsed_ms) or 0)
    local status = math.floor(tonumber(info.status) or 0)
    local line
    if phase == "start" then
        line = string.format(
            "pi req id=%s phase=start method=%s path=%s at=%d",
            id,
            method,
            path,
            at
        )
    elseif phase == "beat" then
        line = string.format(
            "pi req id=%s phase=beat method=%s path=%s elapsed_ms=%d at=%d",
            id,
            method,
            path,
            elapsed,
            at
        )
    elseif phase == "done" then
        line = string.format(
            "pi req id=%s phase=done method=%s path=%s status=%d elapsed_ms=%d at=%d",
            id,
            method,
            path,
            status,
            elapsed,
            at
        )
    else
        line = string.format(
            "pi req id=%s phase=fail method=%s path=%s error=%s status=%d elapsed_ms=%d at=%d",
            id,
            method,
            path,
            token_text(info.error or "request_failed"),
            status,
            elapsed,
            at
        )
    end
    self:write(line)
    return line
end

function framelog:screen_line(phase, screen, reason)
    local at = math.floor(self:now() / 1000)
    local line = string.format(
        "pi screen phase=%s screen=%s reason=%s at=%d",
        token_text(phase or "enter"),
        token_text(screen or "unknown"),
        token_text(reason or "open"),
        at
    )
    self:write(line)
    return line
end

function framelog:frame(screen, number, started, bytes)
    local finished = self:now()
    local elapsed = finished - (tonumber(started) or finished)
    if elapsed < 0 then
        elapsed = 0
    end
    local at = math.floor(finished / 1000)
    local line = string.format(
        "pi frame screen=%s n=%d paint_ms=%d payload_bytes=%d at=%d",
        tostring(screen or "unknown"),
        math.floor(tonumber(number) or 0),
        math.floor(elapsed),
        math.floor(tonumber(bytes) or 0),
        at
    )
    self:write(line)
    return line
end

function framelog:abort_line(screen)
    local at = math.floor(self:now() / 1000)
    local line = string.format("pi abort screen=%s at=%d", tostring(screen or "unknown"), at)
    self:write(line)
    return line
end

function framelog:close()
    if self.file ~= nil then
        pcall(function()
            self.file:close()
        end)
        self.file = nil
    end
end

return framelog
