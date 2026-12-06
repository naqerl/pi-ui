local framelog = {}

framelog.MAX_LOG_BYTES = 256 * 1024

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
    if file_size(path) > framelog.MAX_LOG_BYTES then
        local truncated = io.open(path, "wb")
        if truncated ~= nil then
            truncated:close()
        end
    end
    return io.open(path, "a")
end

function framelog.new(options)
    local settings = options or {}
    local self = {
        path = settings.path,
        logger = settings.logger,
        file = nil,
    }
    setmetatable(self, { __index = framelog })
    if self.path ~= nil then
        pcall(function()
            self.file = open_log(self.path)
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

function framelog:write(line)
    if self.logger ~= nil and type(self.logger.info) == "function" then
        pcall(self.logger.info, line)
    end
    if self.file ~= nil then
        pcall(function()
            self.file:write(line .. "\n")
            self.file:flush()
        end)
    end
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
